"""从已保存定义计算只读试运行。没有写入、消息、签名或执行外部调用的入口。"""

from uuid import UUID, uuid7

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .conditions import comparable, results
from .edits import fits
from .objects import ReadObjects, check_plant, resolve


def parameters(doc: Data, docs: dict[str, Data], supplied: Data, *, defaults: bool = True) -> Data:
    """仅为省略项补常量，参数类型错误在点查前返回。"""
    params = doc["parameters"]
    if supplied.keys() - params.keys():
        raise DomainError("invalid_input", "请只填写该行动定义的参数。")
    target = docs[doc["objectType"]]
    values = supplied.copy()
    for name, p in params.items():
        default = p.get("default", {})
        if defaults and name not in values and "value" in default:
            values[name] = default["value"]
        value = values.get(name)
        if value is None:
            continue
        prop = ontology.parameter_field(p, target, docs)
        if not ontology.accepted(prop["baseType"], value) or (
            "object" in p and not str(value).strip()
        ):
            raise DomainError(
                "invalid_input", fields=[field_error(["parameters", name], "请按参数的类型填写。")]
            )
        if prop["baseType"] == "integer":
            # 超过安全范围的整数按查询契约保留规范文本。
            digits = str(value)
            if len(digits.lstrip("-")) <= 16 and abs(int(digits)) < 2**53:
                values[name] = int(digits)
            else:
                values[name] = digits
    return values


def validate(
    doc: Data, docs: dict[str, Data], values: Data, rows: dict[str, Data], *, defaults: bool = True
) -> list[Data]:
    """对象属性默认值只能取自授权结果，取值仍需满足写入属性自己的约束。"""
    target = docs[doc["objectType"]]
    props = ontology.attributes(target)
    errors = []
    for name, p in doc["parameters"].items():
        if (
            defaults
            and name not in values
            and (ref := p.get("default", {}).get("fromObject"))
            and ref["parameter"] in rows
        ):
            values[name] = rows[ref["parameter"]][ref["property"]]
        value = values.get(name)
        if value is None:
            if p["required"]:
                errors.append(
                    {"parameter": name, "code": "required", "message": "请填写必填参数。"}
                )
            continue
        fields = [ontology.parameter_field(p, target, docs)]
        if "object" in p and "property" in p:
            fields.append(props[p["property"]])
        for prop in fields:
            kind = prop["baseType"]
            in_range = fits(prop, value)
            if in_range and ontology.accepted(kind, value, prop.get("constraints")):
                continue
            message = "值不符合属性约束。"
            if not in_range and kind == "decimal":
                scale = ontology.action_decimal_scale(prop)
                message = f"最多允许 {38 - scale} 位整数和 {scale} 位小数。"
            errors.append({"parameter": name, "code": "constraint", "message": message})
            break
    return errors


def proposed(
    doc: Data, target: Data, values: Data, rows: dict[str, Data], sample: bool, updates: Data
) -> list[Data]:
    """预览主键不占用真实对象。提交时刻只列字段，不伪造时间。"""
    creating = doc["template"] == "createObject"
    change: Data = {
        "objectType": doc["objectType"],
        "created": creating,
        "set": updates,
        "submitTime": doc["submitTime"],
    }
    if sample:
        change["sample"] = True
    if creating:
        change["key"] = str(uuid7())
    else:
        name = next(n for n, p in doc["parameters"].items() if p.get("target"))
        before = rows[name]
        change["key"] = values[name]
        props = ontology.attributes(target)
        changed = {}
        for key, value in updates.items():
            kind = props[key]["baseType"]
            if comparable(kind, before[key]) != comparable(kind, value):
                changed[key] = value
        change["set"] = changed
        if not change["set"] and not doc["submitTime"]:
            return []
        change["before"] = {k: before[k] for k in [*change["set"], *doc["submitTime"]]}
    return [change]


async def run_trial(
    definitions: ontology.Definitions,
    ctx: RequestContext,
    action: UUID,
    request: Data,
    read_objects: ReadObjects | None = None,
) -> Data:
    """定义与改动单修订取自同一快照，退出只读事务后才调用授权读取。"""
    change = UUID(request["change"]) if "change" in request else None
    key = str(action)
    async with definitions.view(ctx, change) as (conn, meta):
        if "changeRevision" in request and request["changeRevision"] != meta.get("changeRevision"):
            raise DomainError("precondition_failed", revision=meta.get("changeRevision"))
        graph = await ontology.workspace_graph(conn, ctx, change)
        doc = graph.documents.get(key)
        if not doc or doc["kind"] != "actionType":
            raise DomainError("not_found")
        access.require(
            ctx, access.Operation.TEST, access.ResourceRef(UUID(doc["domainId"]), action)
        )
        visible = ontology.review_view(graph, ontology.model_domains(ctx))
        if key not in visible.documents:
            raise DomainError("not_found")
        current = await ontology.definition_graph(conn, ctx.release) if change else graph
        ontology.require_action(doc, visible, ctx, current=current if change else None)
        models, _ = ontology.action_dependencies(doc, graph)
        docs = {k: graph.effective(k) for k in models if graph.documents[k]["kind"] == "objectType"}
        published = set(current.documents)
        for obj in docs.values():
            if obj.get("dataScope") not in ("plant", "domain") or (
                obj["dataScope"] == "plant" and "plantPropertyId" not in obj
            ):
                raise DomainError("invalid_input", "请先选择对象的数据范围和范围属性。")
            if obj.get("status") == "deprecated" or doc.get("status") == "deprecated":
                raise DomainError("state_conflict", "请使用仍生效的行动和对象类型。")
        versions = graph.action_versions.get(key, {})
    values = parameters(doc, docs, request["parameters"])
    samples = request.get("samples", {})
    rows, missing = await resolve(ctx, doc, docs, published, values, samples, read_objects)
    outcome, updates = evaluate(
        ctx, doc, docs, versions, values, rows, missing, sample=bool(samples)
    )
    obj = docs[doc["objectType"]]
    if doc["template"] == "createObject" and (
        obj["dataScope"] == "domain" or updates.get(obj["plantPropertyId"]) is not None
    ):
        check_plant(ctx, obj, updates)
        if change and (live := current.documents.get(doc["objectType"])):
            check_plant(ctx, live, updates)
    return {
        **meta,
        **outcome,
        "release": ctx.release,
        "sample": bool(samples),
        "submittable": False,
    }


def evaluate(
    ctx: RequestContext,
    doc: Data,
    docs: dict[str, Data],
    versions: Data,
    values: Data,
    rows: dict[str, Data],
    missing: set[str],
    *,
    sample: bool = False,
    defaults: bool = True,
) -> tuple[Data, Data]:
    """试运行、单项和批量预检共用默认值、约束、条件次序与差异算法。"""
    errors = validate(doc, docs, values, rows, defaults=defaults)
    updates = {
        p["property"]: values[n]
        for n, p in doc["parameters"].items()
        if "property" in p and n in values
    }
    obj = docs[doc["objectType"]]
    # 默认值缺少来源对象时，依赖该值的条件同样未知，不能按空值比较。
    unknown = missing | {
        name
        for name, p in doc["parameters"].items()
        if name not in values
        and p.get("default", {}).get("fromObject", {}).get("parameter") in missing
    }
    checks = results(doc, docs, versions, values, rows, unknown, ctx.clock())
    if missing:
        status = "unknown"
    elif errors or any(c["status"] == "failed" for c in checks):
        status = "failed"
    elif any(c["status"] == "unknown" for c in checks):
        status = "unknown"
    else:
        status = "met"
    return {
        **{k: versions[k] for k in ("version", "conditionVersion") if k in versions},
        "status": status,
        "parameters": values,
        "conditions": checks,
        "parameterErrors": errors,
        "changes": proposed(doc, obj, values, rows, sample, updates) if status == "met" else [],
    }, updates
