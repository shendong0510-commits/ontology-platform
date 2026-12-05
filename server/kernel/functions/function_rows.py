"""校验可信函数的取行声明，按当前授权快照筛选、排序，并生成复算证据。"""

from dataclasses import dataclass

from server.kernel.objects.query_dsl import compile_filter, sort_objects
from server.kernel.objects.query_metadata import QueryMetadata
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.read_limits import (
    MAX_FUNCTION_READ_TYPES,
    MAX_REGISTERED_SOURCE_ROWS,
    MAX_RELATION_FILTER_PAIRS,
    MAX_SORT_FIELDS,
)

from .function_expression import (
    Document,
    Evaluation,
    Node,
    Shape,
    check_deadline,
    checked,
    compile_expression,
    shape,
    wire,
)
from .function_relations import path_target

MAX_ROWS = 1000
MAX_FIELDS = 32
MAX_CONDITIONS = 16
# Registered paths are pinned in the function release and run under the shared scan/pair budget.
MAX_REGISTERED_PATH_DEPTH = 4


@dataclass(frozen=True)
class RowsPlan:
    declaration: Document
    start_type: str
    target_type: str
    properties: dict[str, Document]
    backing: dict[str, list[str]]


def _invalid() -> DomainError:
    return DomainError("FUNCTION_ROWS_INVALID", "请核对取行起点、路径、字段、筛选和排序")


def compile_rows(
    raw: Document, documents: dict[str, Document], target: Document | None, params: dict[str, Shape]
) -> Node:
    from server.kernel.binding.backed_links import expand_backings

    if (
        set(raw) - {"op", "start", "path", "fields", "filters", "sort", "maxRows"}
        or not isinstance(start := raw.get("start"), dict)
        or not isinstance(path := raw.get("path"), list)
    ):
        raise _invalid()
    if set(start) == {"objectType"} and isinstance(start["objectType"], str):
        root = start["objectType"]
    elif target and start == {"parameter": target["apiName"]}:
        root = target["dataType"]["objectType"]
    else:
        raise _invalid()
    metadata = QueryMetadata(documents, None)
    metadata.object_type(root)
    end = path_target(path, metadata, root, max_depth=MAX_REGISTERED_PATH_DEPTH)
    obj = metadata.object_type(end)
    props = {p["apiName"]: p for p in obj["properties"]}
    fields, filters, sorts = raw.get("fields"), raw.get("filters", []), raw.get("sort", [])
    if (
        not isinstance(fields, list)
        or not 1 <= len(fields) <= MAX_FIELDS
        or any(not isinstance(f, str) or f not in props for f in fields)
        or len(set(fields)) != len(fields)
        or not isinstance(filters, list)
        or len(filters) > MAX_CONDITIONS
        or not isinstance(sorts, list)
        or len(sorts) > MAX_SORT_FIELDS
    ):
        raise _invalid()
    sort_objects([], sorts, obj)  # 与对象查询共用排序类型、方向和重复字段检查。
    if type(limit := raw.get("maxRows")) is not int or not 1 <= limit <= MAX_ROWS:
        raise DomainError("FUNCTION_ROWS_INVALID", f"取行上限须为 1–{MAX_ROWS}")
    args = []
    for condition in filters:
        if not isinstance(condition, dict) or not isinstance(
            name := condition.get("property"), str
        ):
            raise _invalid()
        if name not in props:
            raise _invalid()
        op = condition.get("op")
        operands = _operands(condition)
        dtype = shape(props[name]["dataType"])
        if op not in ("eq", "ne", "isNull") and (dtype[1] or dtype[0] == "boolean"):
            raise DomainError("FUNCTION_TYPE_MISMATCH", "此属性类型不支持顺序比较")
        for key in operands:
            expr = condition[key]
            if not isinstance(expr, dict) or expr.get("op") not in ("literal", "parameter"):
                raise _invalid()
            rhs = compile_expression(expr, params, {})
            if rhs.kind != dtype:
                raise DomainError("FUNCTION_TYPE_MISMATCH", "筛选值须与属性同型")
            args.append(rhs)
    names = {root, *(hop["targetType"] for hop in path)}
    link_names = {hop["linkType"] for hop in path}
    objects = {n: metadata.object_type(n) for n in names}
    links = {metadata.by_name[n]["rid"]: metadata.by_name[n] for n in link_names}
    try:
        expand_backings(metadata.by_name, objects, links)
    except KeyError as exc:
        raise DomainError("FUNCTION_REFERENCE_INVALID", "路径的中间对象或链接缺失", 409) from exc
    if len(objects) > MAX_FUNCTION_READ_TYPES:
        raise DomainError(
            "FUNCTION_BUDGET_EXCEEDED", f"函数取行最多涉及 {MAX_FUNCTION_READ_TYPES} 类对象"
        )
    backing = {}
    if extra_links := sorted({link["apiName"] for link in links.values()} - link_names):
        backing = {"objectTypes": sorted(objects.keys() - names), "linkTypes": extra_links}
    return Node("rows", ("rows", True), RowsPlan(raw, root, end, props, backing), tuple(args))


def _operands(condition: Document) -> tuple[str, ...]:
    op = condition.get("op")
    names: tuple[str, ...]
    if op == "between":
        names = ("lower", "upper")
    elif op == "isNull":
        names = ()
    elif op in ("eq", "ne", "lt", "lte", "gt", "gte"):
        names = ("value",)
    else:
        raise _invalid()
    if set(condition) != {"property", "op", *names}:
        raise _invalid()
    return names


def read_rows(alias: str, node: Node, evaluation: Evaluation) -> Document:
    plan: RowsPlan = node.value
    raw = plan.declaration
    relations = evaluation.relations
    assert relations is not None
    read, budget = relations.reader, relations.budget
    obj = read.object_type(plan.target_type)
    pk, fields = obj["primaryKey"], raw["fields"]
    sorts, filters = raw.get("sort", []), raw.get("filters", [])
    used = {c["property"] for c in [*sorts, *filters]}
    read.selected_fields(obj, sorted({pk, *fields, *used}))
    args = iter(node.args)
    resolved, predicates = [], []
    for condition in filters:
        c = {**condition, **{k: wire(evaluation.run(next(args))) for k in _operands(condition)}}
        resolved.append(c)
        if c["op"] == "between":
            for key, op in (("lower", "gte"), ("upper", "lte")):
                predicates.append(
                    compile_filter(
                        {"property": c["property"], "op": op, "value": c[key]}, plan.properties
                    )
                )
        else:
            predicates.append(compile_filter(c, plan.properties))

    def scan(n: int) -> None:
        budget.rows += n
        check_deadline(evaluation.deadline)
        if budget.rows > MAX_REGISTERED_SOURCE_ROWS:
            raise DomainError("FUNCTION_BUDGET_EXCEEDED", "累计扫描的有效对象行数超出预算")

    name = plan.start_type
    if "parameter" in raw["start"]:
        rows = [evaluation.properties]
    else:
        rows = read.view(name).rows
    scan(len(rows))
    for hop in raw["path"]:
        source_pk = read.object_type(name)["primaryKey"]
        scan(len(read.view(hop["targetType"]).rows))
        name, rows, pairs = read.related_many(
            name,
            {r[source_pk] for r in rows},
            hop["side"],
            pair_budget=MAX_RELATION_FILTER_PAIRS - budget.pairs,
        )
        budget.pairs += pairs
    derived = read.derived.fields.get(name, {})
    if used.intersection(derived):
        read.derived.require_fields([(name, r, used) for r in rows])
    matched = []
    for row in rows:
        logical = read.derived.logical_row(name, row)
        if all(predicate(logical) for predicate in predicates):
            matched.append(logical)
            if len(matched) > raw["maxRows"]:
                raise DomainError("FUNCTION_ROW_LIMIT_EXCEEDED", "命中行数超过登记上限，请缩小范围")
    ordered = sort_objects(matched, sorts, obj)
    projected = set(fields)
    if projected.intersection(derived):
        read.derived.require_fields([(name, r, projected) for r in ordered])
    types = {f: plan.properties[f]["dataType"] for f in fields}
    items = [
        {
            "primaryKey": r[pk],
            "properties": {f: wire(checked(r[f], shape(types[f]), nullable=True)) for f in fields},
        }
        for r in ordered
    ]
    # The time used by an authorized filter may be absent from the worker's projection.
    # Keep it on the platform and attach it only if the result cites that source record.
    roles = {
        p["semanticRole"]: name
        for name, p in plan.properties.items()
        if p.get("semanticRole") and name in projected | used
    }
    if roles.get("sourceSystem") in projected and roles.get("sourceRecordId") in projected:
        for row in ordered:
            system, record_id = row[roles["sourceSystem"]], row[roles["sourceRecordId"]]
            if system and record_id:
                times = relations.source_times.setdefault(f"{system} | {record_id}", {})
                for role, key in (("occurredAt", "occurredAt"), ("knowledgeTime", "ingestedAt")):
                    if role in roles and (stamp := row[roles[role]]) is not None:
                        times[key] = wire(stamp)
    check_deadline(evaluation.deadline)
    relations.evidence.append(
        {
            "kind": "rows",
            "input": alias,
            "start": raw["start"],
            "path": raw["path"],
            "objectTypes": [plan.start_type, *(h["targetType"] for h in raw["path"])],
            **({"backing": plan.backing} if plan.backing else {}),
            "fields": fields,
            "filters": resolved,
            "sort": sorts,
            "maxRows": raw["maxRows"],
            "rowCount": len(items),
            "primaryKeyDigest": fingerprint([r["primaryKey"] for r in items]),
            "rowsDigest": fingerprint(items, metadata_aliases=False),
            "readVersion": {
                "ontologyVersion": read.context["ontologyVersion"],
                "sourceVersion": read.snapshot.version,
                "dependencyFingerprint": read.context["dependencyFingerprint"],
            },
        }
    )
    return {"fieldTypes": types, "items": items}
