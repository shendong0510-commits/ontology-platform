"""按指定定义图解析行动的输入、输出、效果和版本。引用一律按稳定编号识别。"""

from collections.abc import Iterator
from copy import deepcopy
from typing import TYPE_CHECKING
from uuid import UUID

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .catalog import object_policy
from .functions import function_dependencies

if TYPE_CHECKING:
    from .effective import DefinitionGraph


def filters(node: Data) -> Iterator[Data]:
    """保存前检查过筛选结构，遍历时只取实际读属性的叶子。"""
    if "property" in node:
        yield node
    if "condition" in node:
        yield from filters(node["condition"])
    for child in node.get("conditions", []):
        yield from filters(child)


def fields(doc: Data) -> Iterator[Data]:
    """默认值、条件两侧和候选筛选都可能读取属性。"""
    for item in doc["parameters"].values():
        if ref := item.get("default", {}).get("fromObject"):
            yield ref
        yield from filters(item.get("candidates", {}).get("where", {}))
    for cond in doc["conditions"]:
        yield cond["left"]
        if "right" in cond:
            yield cond["right"]


def checks(doc: Data) -> Iterator[Data]:
    """只遍历声明中的核查项。显式空表仍保留在原参数上。"""
    for param in doc["parameters"].values():
        yield from param.get("preflight", [])


def check_fields(check: Data) -> Iterator[tuple[Data, str]]:
    """保存、依赖和目录只认固定属性位置，不解释条件值中的业务文字。"""
    if "amount" in check:
        yield check, "amount"
    for item in check.get("where", []):
        yield item, "property"
    for item in check.get("same", []):
        yield item, "property"
        yield item, "subjectProperty"


def check_models(doc: Data) -> set[str]:
    """直接链接与已登记的明细度量是互斥的关联集来源。"""
    return {c["measure"] if "measure" in c else c["link"]["id"] for c in checks(doc)}


def action_refs(doc: Data, foreign: dict[str, str]) -> set[tuple[str, str]]:
    """写入属性关联的链接由候选图推导，目标对象同时是输入和输出。"""
    refs = {(doc["objectType"], "output")}
    if group := doc.get("comparableGroup"):
        refs.add((group, "comparableGroup"))
    for item in doc["parameters"].values():
        if obj := item.get("object"):
            refs.add((obj["objectType"], "input"))
        if link := item.get("candidates", {}).get("from"):
            refs.add((link["link"]["id"], "candidates"))
    written = set(doc["submitTime"]) | {
        p["property"] for p in doc["parameters"].values() if "property" in p
    }
    refs.update((key, "output") for key in written)
    refs.update((foreign[key], "foreignKey") for key in written if key in foreign)
    refs.update((f["property"], "input") for f in fields(doc) if "property" in f)
    refs.update((key, "preflight") for key in check_models(doc))
    refs.update((item[key], "input") for c in checks(doc) for item, key in check_fields(c))
    # 用对象参数核对另一条关系的外键时，该键实际指向谁也属于本次核查依据。
    for item in checks(doc):
        for clause in item.get("where", []):
            param = doc["parameters"].get(clause.get("parameter", ""), {})
            if "object" in param and clause["property"] in foreign:
                refs.add((foreign[clause["property"]], "preflight"))
    return refs


def action_models(doc: Data) -> set[str]:
    """取直接依赖的上层定义，供读工作区和检查引用时核权。"""
    keys = {doc["objectType"]} | check_models(doc)
    if "comparableGroup" in doc:
        keys.add(doc["comparableGroup"])
    for p in doc["parameters"].values():
        if "object" in p:
            keys.add(p["object"]["objectType"])
        if start := p.get("candidates", {}).get("from"):
            keys.add(start["link"]["id"])
    return keys


def action_dependencies(doc: Data, graph: DefinitionGraph) -> tuple[set[str], set[str]]:
    """展开外键、候选和核查的路径。按所用版本复用度量的完整输入集。"""
    refs = {k for k, _ in action_refs(doc, graph.foreign)}
    models = action_models(doc) | (refs & graph.documents.keys())
    props = refs - models
    for check in checks(doc):
        if check["mode"] != "limit":
            continue
        param = doc["parameters"].get(check["parameter"], {})
        # 动态单位本身也需要列授权，不能只检查数量列。
        for field in (param.get("property"), check.get("amount")):
            if field in graph.owners:
                unit = graph.effective(field).get("unit", {}).get("fromProperty")
                if unit:
                    props.add(unit)
        query = graph.documents.get(check.get("measure", ""), {})
        if query.get("kind") == "query":
            inputs, columns = function_dependencies(query, graph.documents)
            models.update(inputs)
            props.update(columns)
    todo = list(models)
    while todo:
        key = todo.pop()
        link = graph.documents.get(key, {})
        if link.get("kind") != "linkType":
            continue
        src = link["source"]
        if "property" in src:
            props.add(src["property"])
        targets = {link["from"], link["to"]} | {
            src[k] for k in ("fromLink", "toLink", "objectType") if k in src
        }
        todo.extend(targets - models)
        models.update(targets)
    return models, props


def action_permitted(
    ctx: RequestContext,
    doc: Data,
    graph: DefinitionGraph,
    current: DefinitionGraph | None = None,
    *,
    draft: bool = False,
) -> bool:
    """先按所用版本解释引用，再用当前权限复核每个输入与输出，拒绝失效的旧引用。"""
    models, props = action_dependencies(doc, graph)
    for model in models:
        obj = graph.documents.get(model)
        if not obj:
            return False
        latest = current.documents.get(model) if current else None
        if current and not draft and not latest:
            return False
        op = (
            access.Operation.CALL if obj["kind"] in {"function", "query"} else access.Operation.READ
        )
        if not access.can(ctx, op, access.ResourceRef(UUID(obj["domainId"]), UUID(model))):
            return False
        if obj["kind"] != "objectType":
            continue
        used = {UUID(p) for p in props if graph.owners.get(p) == model}
        # 草稿里的敏感标志可以更严格，不能覆盖仍在生效的限制。
        for policy in (obj, latest) if draft and latest else (latest or obj,):
            scope = access.scope(ctx, object_policy(policy, ctx.release))
            if (scope.properties is not None and not used <= scope.properties) or any(
                p.property_id in used for p in scope.withheld
            ):
                return False
    return props <= graph.owners.keys() and (
        not current or draft or all(current.owners.get(p) == graph.owners[p] for p in props)
    )


def action_effect(doc: Data, target: Data) -> str:
    """按类型属性顺序展示，避免 JSON 对象键的存储顺序影响摘要。"""
    verb = "新建" if doc["template"] == "createObject" else "修改"
    props = {p.get("property") for p in doc["parameters"].values()} | set(doc["submitTime"])
    names = [p.get("name", "") for p in target.get("properties", []) if p["stableId"] in props]
    return verb + str(target.get("name", "")) + ("，写入" + "、".join(names) if names else "")


def enrich_action(doc: Data, graph: DefinitionGraph) -> None:
    """有效文档包含按版本生成的效果和参数类型，保存的原稿保持不变。"""
    obj = graph.documents.get(doc["objectType"], {})
    if obj.get("kind") != "objectType":
        raise DomainError("not_found")
    target = graph.effective(doc["objectType"])
    doc["effect"] = action_effect(doc, target)
    doc["toolDescription"] = doc.get("toolDescription", "").strip() or doc.get("description", "")
    props = {p["stableId"]: p for p in target["properties"]}
    doc["foreignKeys"] = sorted(
        {k for k, kind in action_refs(doc, graph.foreign) if kind == "foreignKey"}
    )
    if check_models(doc):
        # 引用编号不随改名、关系端或度量口径变化。让这些变化一同使旧版行动失效。
        models, fields = action_dependencies(doc, graph)
        inputs = {
            k for k in models if graph.documents.get(k, {}).get("kind") in {"linkType", "query"}
        } | (fields & graph.owners.keys())
        doc["preflightDigest"] = canonical.digest({k: graph.digest(k) for k in inputs})
    for param in doc["parameters"].values():
        if "object" not in param and (prop := props.get(param.get("property"))):
            param.update(
                {k: prop[k] for k in ("baseType", "valueType", "constraints", "unit") if k in prop}
            )


def condition_versions(doc: Data, previous: Data, versions: Data, release: int) -> Data:
    """整组比较保留次序。单条按条件编号比正文，提示语也参与比较。"""
    old = previous.get("conditions", [])
    prior = {c["id"]: canonical.digest(c) for c in old}
    return {
        "version": release,
        "conditionVersion": versions["conditionVersion"]
        if versions and canonical.digest(old) == canonical.digest(doc["conditions"])
        else release,
        "conditionVersions": {
            c["id"]: versions["conditionVersions"][c["id"]]
            if versions and prior.get(c["id"]) == canonical.digest(c)
            else release
            for c in doc["conditions"]
        },
    }


def action_catalog(doc: Data, graph: DefinitionGraph, versions: Data, visible: set[str]) -> Data:
    """目录只保留业务语义，引用换成本发布的 API 名，角色和通知接收范围留在平台。"""
    names = graph.names
    item = deepcopy(
        {k: doc[k] for k in ("template", "effect", "toolDescription", "parameters", "conditions")}
    )
    item.update(
        objectType=names[doc["objectType"]],
        notifies=bool(doc["notifyRoles"]),
        submitTime=[names[k] for k in doc["submitTime"]],
        conditionVersion=versions["conditionVersion"],
    )
    if group := doc.get("comparableGroup"):
        item["comparableGroup"] = names[group]
    for param in item["parameters"].values():
        if "property" in param:
            param["property"] = names[param["property"]]
        if (value_type := param.pop("valueType", None)) in visible:
            param["valueType"] = names[value_type]
        if "object" in param:
            obj = param["object"]
            obj["objectType"] = names[obj["objectType"]]
        if unit := param.get("unit", {}).get("fromProperty"):
            if unit in visible:
                param["unit"]["fromProperty"] = names[unit]
            else:
                del param["unit"]
        if start := param.get("candidates", {}).get("from"):
            ref = start["link"]
            start["link"] = graph.documents[ref["id"]]["ends"][ref["start"]]["apiName"]
    for ref in fields(item):
        if "property" in ref:
            ref["property"] = names[ref["property"]]
    for check in checks(item):
        if "measure" in check:
            check["measure"] = names[check["measure"]]
        else:
            ref = check["link"]
            check["link"] = graph.documents[ref["id"]]["ends"][ref["start"]]["apiName"]
        for column, key in check_fields(check):
            column[key] = names[column[key]]
    for c in item["conditions"]:
        c["version"] = versions["conditionVersions"][c["id"]]
    return item
