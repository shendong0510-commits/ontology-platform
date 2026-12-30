"""行动定义中可由静态引用判定的约束，供保存、健康检查和试运行共同使用。"""

from collections.abc import Iterator
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...generated.models import FieldError
from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .actions import action_dependencies, action_models, action_permitted, check_models
from .effective import DefinitionGraph, definition_graph, workspace_graph
from .review import model_domains
from .review_graph import review_view
from .value_constraints import value_matches
from .view import valid_api_name


def scalar_text(kind: str, value: object) -> str | None:
    """将请求标量转为值约束使用的规范文本。布尔和整数不能互换。"""
    if kind == "boolean":
        return str(value).lower() if type(value) is bool else None
    if kind == "integer" and type(value) is int:
        return str(value)
    if type(value) is not str or "\x00" in value:
        return None
    return value


def accepted(kind: str, value: object, rules: Data | None = None) -> bool:
    """缺省和空值由参数或条件单独判定。"""
    raw = scalar_text(kind, value)
    return raw is not None and value_matches(kind, raw, rules or {})


def attributes(obj: Data) -> dict[str, Data]:
    return {p["stableId"]: p for p in obj.get("properties", [])}


def parameter_field(p: Data, target: Data, docs: dict[str, Data]) -> Data:
    """对象参数的输入是其主键。写外键时还要校验落点的约束。"""
    if "object" in p:
        obj = docs.get(p["object"]["objectType"], {})
        return attributes(obj).get(obj.get("primaryKey", ""), {})
    return attributes(target).get(p.get("property", ""), {})


def field_type(doc: Data, docs: dict[str, Data], ref: Data) -> str:
    """属性只能相对于当前行动的对象参数解析。"""
    param = doc["parameters"].get(ref.get("parameter"))
    if not param:
        return ""
    if "property" in ref:
        obj = docs.get(param.get("object", {}).get("objectType", ""), {})
        prop = attributes(obj).get(ref["property"], {})
    else:
        prop = parameter_field(param, docs[doc["objectType"]], docs)
    return str(prop.get("baseType", ""))


def comparison(kind: str, op: str, right: Data) -> bool:
    """验证与常量比较的操作。空值只用于专门的空值判断。"""
    if not kind:
        return False
    if op in {"isNull", "notNull"}:
        return not right
    if op == "in":
        return "values" in right and all(accepted(kind, v) for v in right["values"])
    if kind == "boolean" and op not in {"eq", "ne"}:
        return False
    return accepted(kind, right.get("value"))


def condition_valid(doc: Data, docs: dict[str, Data], cond: Data) -> bool:
    kind = field_type(doc, docs, cond["left"])
    right = cond.get("right", {})
    op = cond["op"]
    if not kind or not cond["message"].strip() or not cond["id"].strip():
        return False
    if op in {"in", "isNull", "notNull"}:
        return comparison(kind, op, right)
    if kind == "boolean" and op not in {"eq", "ne"}:
        return False
    if "parameter" in right:
        return field_type(doc, docs, right) == kind
    if "submitTime" in right:
        return kind == "timestamp"
    return comparison(kind, op, right)


def candidate_filter(node: object, props: dict[str, Data], depth: int = 1) -> int:
    """只接收对象集的常量筛选。返回子树节点数，零表示结构或类型不合法。"""
    if not isinstance(node, dict) or depth > 8 or not isinstance(node.get("op"), str):
        return 0
    op = node["op"]
    if op in ("and", "or", "not"):
        key = "condition" if op == "not" else "conditions"
        if node.keys() != {"op", key}:
            return 0
        children = [node[key]] if op == "not" else node[key]
        if not isinstance(children, list) or not 1 <= len(children) <= 100:
            return 0
        total = 1
        for child in children:
            count = candidate_filter(child, props, depth + 1)
            total += count
            if not count or total > 100:
                return 0
        return total
    if op not in ("eq", "in", "gt", "gte", "lt", "lte", "isNull", "startsWith", "contains"):
        return 0
    if not isinstance(node.get("property"), str):
        return 0
    prop = props.get(node["property"], {})
    if not prop.get("filterable"):
        return 0
    if op in ("startsWith", "contains") and (
        prop.get("baseType") != "string" or not prop.get("searchable")
    ):
        return 0
    keys = {"op", "property"}
    if op == "in":
        if not isinstance(node.get("values"), list) or len(node["values"]) > 500:
            return 0
        keys.add("values")
    elif op != "isNull":
        keys.add("value")
    if node.keys() != keys:
        return 0
    right = {k: v for k, v in node.items() if k not in ("op", "property")}
    return int(comparison(prop.get("baseType", ""), op, right))


@dataclass(frozen=True)
class ActionIssue:
    rule: str
    pointer: str
    reason: str

    def finding(self, key: str) -> Data:
        return {
            "stableId": key,
            "pointer": self.pointer,
            "reason": self.reason,
            "severity": "warning" if self.rule == "ACT-009" else "blocking",
        }


def _quantity_unit(prop: Data, fields: dict[str, Data]) -> Data | None:
    """按已有数量语义核对单位来源。实际非负值和逐行单位留到同一快照取证时核实。"""
    if prop.get("baseType") != "decimal" or prop.get("role") != "quantity":
        return None
    unit: Data = prop.get("unit", {})
    if (
        unit.get("fixed", "").strip()
        or fields.get(unit.get("fromProperty", ""), {}).get("baseType") == "string"
    ):
        return unit
    return None


def _measure_endpoint(query: Data, subject: Data, docs: dict[str, Data]) -> Data:
    """只用本版已登记的主体关系和基准。度量自身的条件、上级和时间顺序由原登记规则复核。"""
    spec = query.get("implementation", {}).get("measure", {})
    link = docs.get(spec.get("subjectLink", ""), {})
    detail = docs.get(query.get("objectType", ""), {})
    if (
        query.get("kind") != "query"
        or query.get("operation") != "objects"
        or query.get("implementation", {}).get("kind") != "view"
        or not spec.get("baseline")
        or spec.get("subject") != subject["stableId"]
        or link.get("kind") != "linkType"
        or link["from"] != subject["stableId"]
        or link["to"] != detail.get("stableId")
        or link["source"].get("property") != spec.get("subjectForeignKey")
        or spec.get("subjectKey") != subject.get("primaryKey")
        or spec.get("primaryKey") != detail.get("primaryKey")
    ):
        return {}
    for obj, source in ((subject, spec["baseline"]), (detail, spec)):
        props = attributes(obj)
        if _quantity_unit(props.get(source["quantity"], {}), props) != {
            "fromProperty": source["unit"]
        }:
            return {}
    return detail


def _check_signature(item: Data) -> str | None:
    """忽略业务名和合取、集合的排列次序。重复列限定没有有效签名。"""
    signature = {k: v for k, v in item.items() if k not in {"name", "where", "same"}}
    for key in ("where", "same"):
        clauses = [
            canonical.digest(c | {"values": sorted(c["values"])} if "values" in c else c)
            for c in item.get(key, [])
        ]
        if len(set(clauses)) < len(clauses):
            return None
        signature[key] = sorted(clauses)
    return canonical.digest(signature)


def _where_valid(
    clause: Data,
    prop: Data,
    detail: Data,
    doc: Data,
    docs: dict[str, Data],
    foreign: dict[str, str],
) -> bool:
    """对象参数只与其自身主键或真正指向它的外键比较。"""
    kind = prop.get("baseType")
    if "values" in clause:
        return kind == "string" and all(
            v.strip() and accepted("string", v, prop.get("constraints")) for v in clause["values"]
        )
    param = doc["parameters"].get(clause["parameter"], {})
    source = parameter_field(param, docs[doc["objectType"]], docs)
    if (
        not kind
        or kind != source.get("baseType")
        or (clause.get("ignoreMissing") and param.get("required"))
    ):
        return False
    if "object" not in param:
        return True
    field = clause["property"]
    owner = (
        detail["stableId"]
        if field == detail.get("primaryKey")
        else docs.get(foreign.get(field, ""), {}).get("from")
    )
    return bool(owner == param["object"]["objectType"])


def _preflight_issues(
    doc: Data, docs: dict[str, Data], foreign: dict[str, str]
) -> Iterator[ActionIssue]:
    """逐项在候选发布图上绑定稳定引用。参数和属性同名、基础类型相同都不能代替对象归属。"""
    params = doc["parameters"]
    starts = [key for key, param in params.items() if "preflight" in param]
    if not starts:
        return
    start = params[starts[0]]
    subject = docs.get(start.get("object", {}).get("objectType", ""), {})
    if len(starts) != 1 or not start["required"] or subject.get("kind") != "objectType":
        yield ActionIssue("ACT-001", "/parameters", "请只在一个必填对象参数上声明关联核查。")
        return
    if doc["template"] == "createObject":
        for key, param in params.items():
            if "candidates" in param and not param["required"]:
                yield ActionIssue(
                    "ACT-007", f"/parameters/{key}/required", "新建行动的候选主对象须为必填。"
                )
    target = docs[doc["objectType"]]
    outputs, subject_fields = attributes(target), attributes(subject)
    names: set[str] = set()
    seen: set[str] = set()
    for index, item in enumerate(start["preflight"]):
        path = f"/parameters/{starts[0]}/preflight/{index}"
        name = item["name"].strip()
        digest = _check_signature(item)
        if digest is None:
            yield ActionIssue("ACT-005", path, "请删除重复的列限定。")
            continue
        if not name or name in names or digest in seen:
            yield ActionIssue("ACT-005", path, "请填写核查名称，并删除重复的名称或核查项。")
        names.add(name)
        seen.add(digest)
        if "whenProvided" in item and item["whenProvided"] not in params:
            yield ActionIssue("ACT-005", path + "/whenProvided", "请选择本行动已声明的参数。")
        if "measure" in item:
            detail = _measure_endpoint(docs.get(item["measure"], {}), subject, docs)
        else:
            ref = item["link"]
            link = docs.get(ref["id"], {})
            other = "to" if ref["start"] == "from" else "from"
            detail = (
                docs.get(link[other], {})
                if link.get("kind") == "linkType" and link[ref["start"]] == subject["stableId"]
                else {}
            )
        if detail.get("kind") != "objectType":
            yield ActionIssue("ACT-005", path, "请核对起点、链接方向或带基准的主体度量。")
            continue
        props = attributes(detail)
        for i, clause in enumerate(item.get("where", [])):
            prop = props.get(clause["property"], {})
            if not _where_valid(clause, prop, detail, doc, docs, foreign):
                yield ActionIssue("ACT-005", f"{path}/where/{i}", "请核对关联属性、参数和限定值。")
        if item["mode"] != "limit":
            continue
        amount = params.get(item["parameter"], {})
        unit = _quantity_unit(outputs.get(amount.get("property", ""), {}), outputs)
        if not unit or "object" in amount:
            yield ActionIssue("ACT-005", path + "/parameter", "请选择有计量单位的数量参数。")
        if "amount" in item:
            detail_unit = _quantity_unit(props.get(item["amount"], {}), props)
            if not detail_unit or (
                unit and "fixed" in unit and "fixed" in detail_unit and unit != detail_unit
            ):
                yield ActionIssue("ACT-005", path + "/amount", "请选择单位可比的关联明细数量。")
        for i, pair in enumerate(item.get("same", [])):
            kind = props.get(pair["property"], {}).get("baseType")
            if not kind or kind != subject_fields.get(pair["subjectProperty"], {}).get("baseType"):
                yield ActionIssue("ACT-005", f"{path}/same/{i}", "请核对关联属性与起点属性的类型。")


def action_issues(
    doc: Data, docs: dict[str, Data], foreign: dict[str, str]
) -> Iterator[ActionIssue]:
    """按目标类型和所属属性定位问题，不在错误信息中带出别的定义或常量。"""
    target = docs.get(doc["objectType"], {})
    if target.get("kind") != "objectType":
        yield ActionIssue("ACT-001", "/objectType", "请重新选择目标对象类型。")
        return
    creating = doc["template"] == "createObject"
    params = doc["parameters"]
    props = attributes(target)
    pk = target.get("primaryKey", "")
    plant = target.get("plantPropertyId")
    if creating and target.get("source", {}).get("kind") != "action":
        yield ActionIssue("ACT-001", "/objectType", "新建模板只能用于由行动供数的类型。")
    if creating and (
        props.get(pk, {}).get("baseType") != "string"
        or props.get(pk, {}).get("source", {}).get("kind") != "action"
        or plant == pk
    ):
        yield ActionIssue("ACT-002", "/objectType", "请选择由平台生成的文本主键。")
    if sum(bool(p.get("target")) for p in params.values()) != int(not creating):
        yield ActionIssue("ACT-001", "/parameters", "新建不指定目标参数，修改须指定一个目标。")
    if not (doc["submitTime"] or any("property" in p for p in params.values())) and not creating:
        yield ActionIssue("ACT-003", "/parameters", "请选择至少一个要修改的属性。")
    written: set[str] = set()
    required: set[str] = set()
    candidate = None
    for name, p in params.items():
        path = "/parameters/" + name
        obj = p.get("object", {}).get("objectType")
        other = docs.get(obj, {})
        key = p.get("property")
        field = parameter_field(p, target, docs)
        if not valid_api_name(name, prop=True) or not p["name"].strip():
            yield ActionIssue("ACT-001", path, "请填写参数名称和小驼峰 API 名。")
        if obj and (
            other.get("kind") != "objectType" or field.get("baseType") not in ("string", "integer")
        ):
            yield ActionIssue("ACT-001", path + "/object", "请选择有有效主键的对象类型。")
        if p.get("target"):
            if key or obj != doc["objectType"] or not p["required"]:
                yield ActionIssue("ACT-001", path, "目标须为必填的本类型对象参数，不能写入属性。")
        else:
            prop = props.get(key, {})
            source = prop.get("source", {})
            if creating and key and key == pk:
                yield ActionIssue("ACT-002", path + "/property", "新对象的主键由平台生成。")
            elif (
                not key
                or key in written
                or key == pk
                or (not creating and key == plant)
                or source.get("kind") != "action"
                or not prop.get("baseType")
            ):
                yield ActionIssue(
                    "ACT-003", path + "/property", "请选择本类型未重复且可由行动填写的属性。"
                )
            elif source.get("required") and not p["required"]:
                yield ActionIssue("ACT-003", path + "/required", "必填属性不能由可清空的参数赋值。")
            written.add(key)
            if p["required"]:
                required.add(key)
            link = docs.get(foreign.get(key, ""), {})
            if link.get("cardinality") == "oneToOne":
                yield ActionIssue("ACT-004", path + "/property", "一对一链接的外键不能由行动写入。")
            if obj and (
                link.get("from") != obj
                or link.get("to") != doc["objectType"]
                or field.get("baseType") != prop.get("baseType")
            ):
                yield ActionIssue(
                    "ACT-004", path + "/object", "请选择与外键所指类型一致的对象参数。"
                )
        if default := p.get("default"):
            ref = default.get("fromObject", {})
            kind = field.get("baseType", "")
            valid = (
                accepted(kind, default["value"], field.get("constraints"))
                if "value" in default
                else (
                    "property" in ref
                    and ref["parameter"] != name
                    and field_type(doc, docs, ref) == kind
                )
            )
            if not creating or not valid or (obj and ref):
                yield ActionIssue(
                    "ACT-006", path + "/default", "请核对新建模板的默认值、属性类型和来源。"
                )
        if "candidates" in p:
            scope = p["candidates"]
            valid = bool(obj and not candidate)
            if start := scope.get("from"):
                link_ref = start["link"]
                route = docs.get(link_ref["id"], {})
                end = "to" if link_ref["start"] == "from" else "from"
                valid = valid and route.get("kind") == "linkType" and route.get(end) == obj
            if "where" in scope:
                valid = valid and bool(candidate_filter(scope["where"], attributes(other)))
            if not valid:
                yield ActionIssue(
                    "ACT-007", path + "/candidates", "核对候选对象、起点链接及常量筛选。"
                )
            candidate = obj
    yield from _preflight_issues(doc, docs, foreign)
    for i, key in enumerate(doc["submitTime"]):
        prop = props.get(key, {})
        if (
            key in written
            or key in (pk, plant)
            or prop.get("baseType") != "timestamp"
            or prop.get("source", {}).get("kind") != "action"
        ):
            yield ActionIssue(
                "ACT-003", f"/submitTime/{i}", "请选择未指定参数且由行动填写的时间属性。"
            )
        written.add(key)
        required.add(key)
    if creating and (
        (target.get("dataScope") == "plant" and (not plant or plant not in required))
        or any(
            k != pk and p.get("source", {}).get("required") and k not in required
            for k, p in props.items()
        )
    ):
        yield ActionIssue(
            "ACT-002", "/parameters", "请为范围属性和每个必填属性指定必填参数或提交时刻。"
        )
    ids: set[str] = set()
    for index, condition in enumerate(doc["conditions"]):
        if condition["id"] in ids or not condition_valid(doc, docs, condition):
            yield ActionIssue(
                "ACT-005", f"/conditions/{index}", "核对条件编号、比较类型和失败提示。"
            )
        ids.add(condition["id"])
    if group := doc.get("comparableGroup"):
        metric = docs.get(group, {})
        if (
            metric.get("kind") != "function"
            or metric.get("category") != "metric"
            or not metric.get("group")
            or not candidate
            or metric.get("objectType") != candidate
        ):
            yield ActionIssue(
                "ACT-008", "/comparableGroup", "请选择主体与候选对象一致且带可比组的口径。"
            )
    if not doc.get("toolDescription", "").strip():
        yield ActionIssue("ACT-009", "/toolDescription", "未填写工具说明，将使用业务说明。")
    if not doc["submitRoles"]:
        yield ActionIssue("ACT-009", "/submitRoles", "只有负责人和管理员能提交。")


def require_action(
    doc: Data,
    graph: DefinitionGraph,
    ctx: RequestContext,
    *,
    current: DefinitionGraph | None = None,
    draft: bool = False,
) -> list[ActionIssue]:
    """先核对可见定义，再核对字段和数据范围。仅一对一外键和待补必填来源可留在草稿。"""
    models = action_dependencies(doc, graph)[0] if check_models(doc) else action_models(doc)
    if not models <= graph.documents.keys():
        raise DomainError("not_found")
    docs = {
        key: graph.effective(key)
        if graph.documents[key]["kind"] == "objectType"
        else graph.documents[key]
        for key in models
    }
    docs.update((key, graph.documents[key]) for key in graph.foreign.values())
    issues = list(action_issues(doc, docs, graph.foreign))
    for issue in issues:
        incomplete = (issue.rule == "ACT-004" and issue.pointer.endswith("/property")) or (
            issue.rule == "ACT-002" and issue.pointer == "/parameters"
        )
        if issue.rule == "ACT-009" or (draft and incomplete):
            continue
        raise DomainError(
            "invalid_input",
            issue.rule + " " + issue.reason,
            fields=[FieldError(pointer=issue.pointer, reason=issue.reason)],
        )
    if not action_permitted(ctx, doc, graph, current, draft=True):
        raise DomainError("forbidden")
    return issues


def draft_findings(
    ctx: RequestContext, doc: Data, graph: DefinitionGraph, current: DefinitionGraph | None
) -> list[Data]:
    """读详情、保存和重放均按当前身份核验同一对定义图。"""
    visible = review_view(graph, model_domains(ctx))
    issues = require_action(doc, visible, ctx, current=current, draft=True)
    if not action_dependencies(doc, graph)[0] <= visible.documents.keys():
        raise DomainError("not_found")
    return [issue.finding(doc.get("stableId", "")) for issue in issues]


async def action_findings(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, doc: Data
) -> list[Data]:
    graph = await workspace_graph(conn, ctx, change)
    current = await definition_graph(conn, ctx.release) if ctx.release else None
    return draft_findings(ctx, doc, graph, current)
