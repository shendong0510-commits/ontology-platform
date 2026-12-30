"""把试运行所需的对象参数合并到一次授权点查。示例只属于尚未发布的行动类型。"""

from collections import defaultdict
from typing import Protocol
from uuid import UUID

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from ..query import api as query

type ObjectKey = tuple[UUID, str]
type Reads = tuple[tuple[UUID, str, frozenset[UUID]], ...]


class ReadObjects(Protocol):
    """查询层按同一读取清单核权。缺行和不可见行均不入结果，已读取的空值为 None。"""

    async def __call__(
        self, ctx: RequestContext, requests: Reads, /, *, source: str = "trial"
    ) -> dict[ObjectKey, dict[UUID, object]]: ...


def primary_parameter(doc: Data) -> str | None:
    """修改以目标为主对象。新建有候选时使用候选，无候选时使用签名中的新键。"""
    return next(
        (
            n
            for n, p in doc["parameters"].items()
            if p.get("target") or doc["template"] == "createObject" and "candidates" in p
        ),
        None,
    )


async def resolve_published(
    ctx: RequestContext,
    reader: query.ObjectReader,
    read: query.Read,
    doc: Data,
    docs: dict[str, Data],
    values: Data,
    *,
    source: str,
) -> tuple[dict[str, Data], set[str], query.PointBatch]:
    """预检和提交都只读调用方固定的清单，保留该批实际用到的快照和权限范围。"""
    points = query.PointBatch()

    async def fetch(
        actor: RequestContext, requests: Reads, /, *, source: str = "trial"
    ) -> query.ObjectValues:
        nonlocal points
        points = await reader.read_points(actor, read, requests, source=source)
        return points.values

    rows, missing = await resolve(ctx, doc, docs, set(docs), values, {}, fetch, source=source)
    return rows, missing, points


def required_fields(doc: Data, values: Data) -> dict[str, set[str]]:
    """省略的修改参数不写入，也无需查旧值。对象参数即使只用主键也要确认行可见。"""
    fields: dict[str, set[str]] = defaultdict(set)
    for name, p in doc["parameters"].items():
        if p.get("target"):
            fields[name].update(doc["submitTime"])
            fields[name].update(
                item["property"]
                for key, item in doc["parameters"].items()
                if "property" in item and key in values
            )
        if name not in values and (ref := p.get("default", {}).get("fromObject")):
            fields[ref["parameter"]].add(ref["property"])
    for condition in doc["conditions"]:
        for ref in (condition["left"], condition.get("right", {})):
            if "property" in ref:
                fields[ref["parameter"]].add(ref["property"])
    return fields


def check_plant(ctx: RequestContext, obj: Data, row: Data) -> None:
    """示例、新建和已授权点查共用厂范围判定。"""
    if obj.get("dataScope") not in ("domain", "plant"):
        raise DomainError("invalid_input", "请先选择对象的数据范围。")
    scope = access.scope(ctx, ontology.object_policy(obj, ctx.release))
    plant = row.get(obj.get("plantPropertyId", ""))
    if (
        scope.rows == "none"
        or scope.rows == "plants"
        and (plant is None or str(plant) not in scope.plants)
    ):
        raise DomainError("forbidden")


def sample_values(
    ctx: RequestContext, name: str, sample: Data, obj: Data, needed: set[str]
) -> Data:
    """不从缺失字段推断 null。缺少比较依据时由建模者补充。"""
    props = ontology.attributes(obj)
    if sample.keys() != needed or any(
        value is not None and not ontology.accepted(props[key]["baseType"], value)
        for key, value in sample.items()
    ):
        raise DomainError(
            "invalid_input",
            fields=[
                field_error(["samples", name], "请按对象属性补齐本次使用的示例值，空值请显式填写。")
            ],
        )
    check_plant(ctx, obj, sample)
    return sample


async def resolve(
    ctx: RequestContext,
    doc: Data,
    docs: dict[str, Data],
    published: set[str],
    values: Data,
    samples: dict[str, Data],
    reader: ReadObjects | None,
    *,
    source: str = "trial",
) -> tuple[dict[str, Data], set[str]]:
    """已发布对象只允许真实读取。查询端未就绪和列缺失都不能用请求里的值填补。"""
    objects = {
        n: p["object"]["objectType"]
        for n, p in doc["parameters"].items()
        if "object" in p and values.get(n) is not None
    }
    if samples.keys() - objects.keys():
        raise DomainError("invalid_input", "请为已填写的对象参数提供示例。")
    needed = required_fields(doc, values)
    primary = primary_parameter(doc) if source == "submit" else None
    rows: dict[str, Data] = {}
    keys: dict[str, ObjectKey] = {}
    pending: dict[ObjectKey, set[UUID]] = defaultdict(set)
    for name, typ in objects.items():
        obj = docs[typ]
        if (source == "trial" or name == primary) and obj.get("dataScope") == "plant":
            needed[name].add(obj["plantPropertyId"])
        if name in samples:
            if typ in published or obj.get("source", {}).get("kind") != "action":
                raise DomainError("invalid_input", "只能为尚未发布的纯行动供数类型填写示例。")
            rows[name] = sample_values(ctx, name, samples[name], obj, needed[name])
            continue
        if typ not in published or reader is None:
            raise DomainError("data_not_ready", "对象尚无可用的授权读取结果。")
        key = UUID(typ), str(values[name])
        keys[name] = key
        pending[key].update(UUID(k) for k in needed[name])
    missing: set[str] = set()
    if pending and reader:
        results = await reader(
            ctx,
            tuple((typ, key, frozenset(props)) for (typ, key), props in pending.items()),
            source=source,
        )
        for name, key in keys.items():
            if key not in results:
                missing.add(name)
                continue
            obj = docs[objects[name]]
            props = ontology.attributes(obj)
            row = {}
            for k in needed[name]:
                if UUID(k) not in results[key]:
                    raise DomainError("data_not_ready")
                value = results[key][UUID(k)]
                if value is not None and not ontology.accepted(props[k]["baseType"], value):
                    raise DomainError("data_not_ready")
                row[k] = value
            # 预检只需按策略筛行，提交还要把主对象当时所在的厂记入凭证。
            if source == "trial" or name == primary:
                check_plant(ctx, obj, row)
            rows[name] = row
    return rows, missing
