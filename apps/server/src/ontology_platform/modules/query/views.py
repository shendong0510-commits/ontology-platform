"""登记只取视图元数据。全量对照只返回计数，业务读取始终按对象读法执行。"""

import hashlib
from dataclasses import dataclass
from uuid import UUID, uuid7

from asyncmy.errors import Error
from pydantic import ValidationError

from ...infra.context import RequestContext
from ...infra.doris import RowLimitExceeded
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from ..access import api as access
from ..data import api as data
from ..ontology import api as ontology
from .compiler import Scan, references
from .manifest import Read, freeze
from .visibility import View

_UNAVAILABLE = (Error, OSError, EOFError, TimeoutError, ValidationError, RowLimitExceeded)
_KINDS = {
    "integer": {"tinyint", "smallint", "int", "integer", "bigint", "largeint"},
    "decimal": {"decimal", "decimalv3", "decimalv2", "float", "double"},
    "string": {"varchar", "char", "string", "text"},
    "boolean": {"boolean", "bool"},
    "timestamp": {"datetime", "datetimev2", "timestamp"},
    "date": {"date", "datev2"},
}


def registered_request(doc: Data, read: Read, args: Data) -> Data:
    """校验登记读法和附加筛选。回执始终保存外部调用，不能用内部读法替代。"""
    if "basis" in doc:
        raise DomainError("invalid_input", fields=[field_error(["function"], "not_callable")])
    if doc["kind"] != "query":
        raise DomainError("invalid_input", "函数调用需要提供主体键。")
    if args.get("arguments") or "keys" in args:
        raise DomainError("invalid_input", "登记的查询不接受参数或主体键。")
    result = ontology.query_request(doc, read.graph)
    if "pageSize" in args:
        result["pageSize"] = args["pageSize"]
    if condition := args.get("where"):
        if doc["operation"] == "aggregate" and references(condition) - set(result["groupBy"]):
            raise DomainError("invalid_input", "统计查询只能按分组列筛选。")
        target = result["objectSet"]
        if existing := target.get("where"):
            condition = {"op": "and", "conditions": [existing, condition]}
        target["where"] = condition
    return result


def _location(view: Data) -> str:
    path = [view[key] for key in ("catalog", "database", "name")]
    if any(not k.strip() or "\x00" in k for k in path):
        raise DomainError("invalid_input", "请核对视图名。")
    return ".".join(data.identifier(k) for k in path)


async def describe_view(probe: data.Probe, trace: Trace, view: Data) -> tuple[str, dict[str, str]]:
    """仅以分段引用的清单路径查询，原始建视图语句不离开本模块。"""
    path = _location(view)
    try:
        description = await probe.query(trace, f"DESC {path}")
        rows = await probe.query(trace, f"SHOW CREATE VIEW {path}")
    except _UNAVAILABLE:
        raise DomainError("data_unavailable", "无法读取视图定义，请核对名称和只读授权。") from None
    if not description or len(rows) != 1 or len(rows[0]) < 2 or not isinstance(rows[0][1], str):
        raise DomainError("data_unavailable", "未取得完整视图定义。")
    ddl = rows[0][1]
    if not ddl.strip():
        raise DomainError("data_unavailable", "未取得完整视图定义。")
    return hashlib.sha256(ddl.encode()).hexdigest(), {
        str(row[0]): str(row[1]).lower().split("(")[0].strip() for row in description
    }


def check_view_columns(doc: Data, graph: ontology.DefinitionGraph, actual: dict[str, str]) -> None:
    obj = graph.effective(doc["objectType"])
    props = {p["stableId"]: p for p in obj["properties"]}
    if actual.keys() != doc["columns"].keys():
        raise DomainError("invalid_input", "视图列与登记映射不同。")
    for name, target in doc["columns"].items():
        if isinstance(target, str):
            kind = props[target]["baseType"]
        else:
            spec = doc["request"]["metrics"][target["metric"]]
            kind = (
                "integer"
                if spec["op"] in {"count", "countDistinct"}
                else props[spec["value"]]["baseType"]
            )
        if actual[name] not in _KINDS.get(kind, set()):
            raise DomainError("invalid_input", "视图列类型与读法不同。")


def _comparison(doc: Data, scan: Scan) -> tuple[str, list[object]]:
    request = doc["request"]
    visible = scan.view
    keys = request.get("groupBy", [visible.doc["primaryKey"]])
    group = [scan.field(visible.by_id[k]) for k in keys]
    projection = []
    columns = []
    unique = []
    for i, (name, target) in enumerate(doc["columns"].items()):
        alias = f"c{i}"
        columns.append(data.identifier(name).replace("%", "%%") + " AS " + alias)
        if isinstance(target, str):
            sql = scan.field(visible.by_id[target])
            if target in keys:
                unique.append(alias)
        else:
            metric = request["metrics"][target["metric"]]
            op = metric["op"]
            if op == "count":
                sql = "COUNT(*)"
            else:
                value = scan.field(visible.by_id[metric["value"]])
                fn = {"sum": "SUM", "min": "MIN", "max": "MAX", "countDistinct": "COUNT"}[op]
                distinct = "DISTINCT " if op == "countDistinct" else ""
                sql = f"{fn}({distinct}{value})"
        projection.append(f"{sql} AS {alias}")
    if request["objectSet"].get("where"):
        condition = ontology.query_request(doc, scan.read.graph)["objectSet"]["where"]
        references(condition)
        scan.clauses.append(scan.condition(condition))
    tail = " GROUP BY " + ", ".join(group) if "groupBy" in request else ""
    sql, args = scan.select(", ".join(projection), tail=tail)
    path = _location(doc["view"]).replace("%", "%%")
    # EXCEPT 会折叠重复行，因此另计同键多行。分组保留 NULL 键，不用 COUNT(DISTINCT ...)。
    statement = f"""WITH declared_rows AS (SELECT {", ".join(columns)} FROM {path}),
                        computed_rows AS ({sql})
        SELECT
        (SELECT COUNT(*) FROM (SELECT * FROM declared_rows EXCEPT SELECT * FROM computed_rows) a),
        (SELECT COUNT(*) FROM (SELECT * FROM computed_rows EXCEPT SELECT * FROM declared_rows) b),
        (SELECT COALESCE(SUM(n-1),0) FROM
            (SELECT COUNT(*) n FROM declared_rows GROUP BY {", ".join(unique)}) d)"""
    return statement, args


@dataclass(frozen=True)
class ViewComparison:
    only_in_view: int
    only_in_request: int
    duplicate_keys: int
    snapshots: dict[str, str]


class SnapshotChanged(Exception):
    """本次读取与视图使用的当前快照不能证明相同。"""


async def compare_view(
    catalog: data.Catalog,
    ctx: RequestContext,
    doc: Data,
    graph: ontology.DefinitionGraph,
    specs: dict[UUID, Data],
    *,
    checked: dict[UUID, data.CheckedSnapshot] | None = None,
) -> ViewComparison:
    if ctx.system_operation != access.Operation.CHECK:
        raise DomainError("forbidden")
    obj = graph.effective(doc["objectType"])
    props = {p["stableId"]: p for p in obj["properties"]}
    needed = ontology.query_properties(doc["request"]) | {obj["primaryKey"]}
    ids = {UUID(props[k]["source"]["tableId"]) for k in needed}
    wanted = {k: specs[k]["digest"] for k in ids}
    if checked is not None and any(
        key not in checked or checked[key].digest != wanted[key] for key in ids
    ):
        raise DomainError("data_unavailable", "视图依赖的来源尚未通过本轮全表检查。")

    async def resolve() -> dict[UUID, data.ReadPoint]:
        async with catalog.engine.connect() as conn:
            if checked is None:
                return await data.read_points(conn, wanted)
            return await data.comparison_points(conn, wanted, checked)

    points = await resolve()
    read = Read(
        uuid7(),
        ctx.release,
        0,
        ctx.clock(),
        {str(k): freeze(p) for k, p in points.items()},
        graph,
        graph,
        {},
        {},
        None,
    )
    visible = View(
        obj,
        access.DataScope("all", include_missing_plant=True),
        props,
        {p["apiName"]: p for p in props.values()},
        set(),
        props.get(obj.get("plantPropertyId", "")),
    )

    async def verify() -> None:
        for key in ids:
            point = points.get(key)
            if point and (point.behind or point.state == "not_ready"):
                raise SnapshotChanged()
            if not point or point.state != "ok" or not point.location or point.snapshot is None:
                raise DomainError("data_unavailable", "所需来源没有可用的已验证快照。")
            if checked is not None and (
                checked[key].snapshot != point.snapshot or checked[key].schema_id != point.schema_id
            ):
                raise SnapshotChanged()
            if await point.location.main(catalog.probe, ctx.trace) != point.snapshot:
                raise SnapshotChanged()
        digest, columns = await describe_view(catalog.probe, ctx.trace, doc["view"])
        if digest != doc["view"]["createSha256"]:
            raise DomainError("state_conflict", "视图定义已变更，请重新登记。")
        check_view_columns(doc, graph, columns)

    try:
        await verify()
        scan = Scan(read, visible, [props[k] for k in sorted(needed)])
        sql, args = _comparison(doc, scan)
        rows = await catalog.probe.query(ctx.trace, sql, *args)
        if checked is not None and await resolve() != points:
            raise SnapshotChanged()
        await verify()
    except TimeoutError:
        raise
    except _UNAVAILABLE:
        raise DomainError("data_unavailable", "视图对照未完成，请检查来源后重试。") from None
    if len(rows) != 1 or len(rows[0]) != 3 or any(v is None for v in rows[0]):
        raise DomainError("data_unavailable", "视图对照未返回完整计数。")
    extra, missing, duplicates = rows[0]
    return ViewComparison(
        int(extra),
        int(missing),
        int(duplicates),
        {str(k): str(p.snapshot) for k, p in points.items()},
    )
