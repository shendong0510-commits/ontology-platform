"""从规则定义提取显式依赖。当前索引、改动影响和历史视图共用稳定编号。"""

from collections.abc import Iterator
from copy import deepcopy
from typing import TYPE_CHECKING
from uuid import UUID

from ...infra.context import RequestContext
from ...infra.idempotency import Data
from ..access import api as access
from .catalog import object_policy

if TYPE_CHECKING:
    from .effective import DefinitionGraph


def _condition_properties(condition: Data) -> Iterator[tuple[Data, str]]:
    for field in ("property", "left", "right"):
        if field in condition:
            yield condition, field
    if "condition" in condition:
        yield from _condition_properties(condition["condition"])
    for child in condition.get("conditions", []):
        yield from _condition_properties(child)


def query_fields(request: Data) -> Iterator[tuple[Data, str]]:
    """读法中的属性位置。只改标识，不能把筛选值里的字符串当作属性。"""
    yield from _condition_properties(request["objectSet"].get("where", {}))
    for spec in request.get("metrics", []):
        if "value" in spec:
            yield spec, "value"


def query_request(doc: Data, graph: DefinitionGraph) -> Data:
    """对外读取使用该发布的 API 名，存储和依赖始终按稳定标识。"""
    request: Data = deepcopy(doc["request"])
    request["objectSet"]["objectType"] = graph.names[doc["objectType"]]
    for key in ("select", "groupBy"):
        if key in request:
            request[key] = [graph.names[k].split(".", 1)[-1] for k in request[key]]
    for obj, key in query_fields(request):
        obj[key] = graph.names[obj[key]].split(".", 1)[-1]
    return request


def _measure_refs(measure: Data) -> Iterator[tuple[Data, str, bool]]:
    """在口径声明中只解析引用位置。名称、条件常量和空集策略原样保留。"""
    for model in ("subject", "subjectLink"):
        yield measure, model, True
    for field in ("primaryKey", "quantity", "unit", "subjectKey", "subjectForeignKey"):
        yield measure, field, False
    if parent := measure.get("parent"):
        for model in ("objectType", "link", "subjectLink"):
            yield parent, model, True
        for field in ("primaryKey", "foreignKey", "subjectForeignKey"):
            yield parent, field, False
        yield parent["where"], "property", False
    if baseline := measure.get("baseline"):
        for field in ("quantity", "unit"):
            yield baseline, field, False


def measure_definition(doc: Data, graph: DefinitionGraph) -> Data:
    """口径和本行条件统一使用该版本的完整 API 名。"""
    measure = deepcopy(doc["implementation"]["measure"])
    for item, key, _ in _measure_refs(measure):
        item[key] = graph.names[item[key]]
    if "timestamps" in measure:
        measure["timestamps"] = [graph.names[k] for k in measure["timestamps"]]
    if balance := measure.get("balance"):
        balance["deductions"] = [graph.names[k] for k in balance["deductions"]]
    result: Data = {"objectType": graph.names[doc["objectType"]], "measure": measure}
    if where := doc["request"]["objectSet"].get("where"):
        result["where"] = deepcopy(where)
        for node, field in _condition_properties(result["where"]):
            node[field] = graph.names[node[field]]
    return result


def function_models(doc: Data) -> set[str]:
    """建模详情需要主体、沿途链接和终点的可见性。链接本身已包含中间路径的核权。"""
    if "basis" in doc:
        return set()
    result = {doc["objectType"]}
    if doc["kind"] == "query":
        if measure := doc["implementation"].get("measure"):
            result.update(item[k] for item, k, model in _measure_refs(measure) if model)
        return result
    for item in doc["inputs"].values():
        source = item["source"]
        if via := source.get("aggregate") or source.get("objects"):
            result.update((via["link"]["id"], via["objectType"]))
    return result


def query_properties(request: Data) -> set[str]:
    """视图对照仅使用原始读法的列，跨对象的口径依赖另行核权。"""
    return set(request.get("select") or request.get("groupBy", [])) | {
        obj[key] for obj, key in query_fields(request) if isinstance(obj[key], str)
    }


def function_properties(doc: Data) -> set[str]:
    """筛选、选列、统计值和时间差都属于输入，不能只看直接属性。"""
    if "basis" in doc:
        return {doc["basis"]["property"]} if isinstance(doc["basis"], dict) else set()
    if doc["kind"] == "query":
        fields = query_properties(doc["request"])
        if measure := doc["implementation"].get("measure"):
            fields.update(item[k] for item, k, model in _measure_refs(measure) if not model)
            fields.update(measure.get("timestamps", []))
            # 即便视图不返回附加量，也必须复查其定义和读取权限。
            fields.update(measure.get("balance", {}).get("deductions", []))
        return fields
    result: set[str] = set()
    for item in doc["inputs"].values():
        source = item["source"]
        if "property" in source:
            result.add(source["property"])
        if via := source.get("aggregate") or source.get("objects"):
            result.update(via.get("select", {}).values())
            if value := via.get("value"):
                if isinstance(value, str):
                    result.add(value)
                else:
                    result.update(value["elapsed"][k] for k in ("start", "end"))
            result.update(item[k] for item, k in _condition_properties(via.get("where", {})))
    return result


def function_dependencies(doc: Data, documents: dict[str, Data]) -> tuple[set[str], set[str]]:
    """经中间对象的路径也需要可读。按指定发布展开，不能沿用当前索引。"""
    ids = function_models(doc)
    fields = function_properties(doc)
    if "basis" in doc and fields:
        ids.update(
            k
            for k, obj in documents.items()
            if obj["kind"] == "objectType"
            and any(p["stableId"] in fields for p in obj.get("properties", []))
        )
    for item in doc.get("inputs", {}).values():
        via = item["source"].get("aggregate")
        if via and via["op"] in {"sum", "avg"}:
            link = documents.get(via["link"]["id"], {})
            if rule := documents.get(link.get("attribution", "")):
                fields.update(function_properties(rule))
    pending = list(ids)
    while pending:
        item = documents.get(pending.pop())
        if not item or item["kind"] != "linkType":
            continue
        source = item["source"]
        if source["kind"] == "fk":
            fields.add(source["property"])
        elif source["kind"] == "via":
            for key in ("objectType", "fromLink", "toLink"):
                if source[key] not in ids:
                    ids.add(source[key])
                    pending.append(source[key])
    return ids, fields


def function_aggregates(doc: Data) -> set[str]:
    """统计取链接终点的值，主体和沿途的其他对象只需要读取。"""
    if doc["kind"] == "query":
        return {doc["objectType"]} if doc["operation"] == "aggregate" else set()
    return {
        source["aggregate"]["objectType"]
        for item in doc.get("inputs", {}).values()
        if "aggregate" in (source := item["source"])
    }


def function_input_issue(
    ctx: RequestContext,
    doc: Data,
    graph: DefinitionGraph,
    *,
    current: DefinitionGraph | None = None,
) -> str | None:
    """引用按目标版本展开，输入权限按当前策略算。空行范围不能当成缺少读取授权。"""
    policy = current or graph
    ids, fields = function_dependencies(doc, graph.documents)
    if not ids <= policy.documents.keys() or not fields <= graph.owners.keys():
        return "not_found"
    if any(policy.owners.get(field) != graph.owners[field] for field in fields):
        return "not_found"
    aggregates = function_aggregates(doc)
    withheld = False
    for key in ids:
        obj = policy.documents[key]
        domain, owner = UUID(obj["domainId"]), UUID(key)
        if not access.can(ctx, access.Operation.READ, access.ResourceRef(domain, owner)):
            return "not_found"
        if key in aggregates and not access.can(
            ctx, access.Operation.READ, access.ResourceRef(domain, owner, aggregate=True)
        ):
            return "not_found"
        if obj["kind"] != "objectType":
            continue
        scope = access.scope(ctx, object_policy(obj, ctx.release))
        used = {UUID(p) for p in fields if graph.owners[p] == key}
        if scope.properties is not None and not used <= scope.properties:
            return "not_found"
        withheld |= any(p.property_id in used for p in scope.withheld)
    return "property_not_released" if withheld else None


def function_inputs_released(
    ctx: RequestContext,
    doc: Data,
    graph: DefinitionGraph,
    *,
    current: DefinitionGraph | None = None,
) -> bool:
    """目录只判断是否可见，不向未获授权的成员解释具体受限输入。"""
    return function_input_issue(ctx, doc, graph, current=current) is None


def function_catalog(doc: Data, graph: DefinitionGraph) -> Data:
    """只投影业务签名。按本次发布解释链接端和属性，保留参数及选列的原始名字。"""
    names = graph.names
    if doc["kind"] == "query":
        return {
            "operation": doc["operation"],
            "parameters": {},
            "request": query_request(doc, graph),
            "implementation": {"kind": "view"},
        }
    if "basis" in doc:
        basis = doc["basis"]
        return {
            "category": "rule",
            "implementation": {"kind": "attribution"},
            "basis": "even" if basis == "even" else {"property": names[basis["property"]]},
        }
    inputs = deepcopy(doc["inputs"])
    for item in inputs.values():
        source = item["source"]
        if "property" in source:
            source["property"] = names[source["property"]]
        if via := source.get("aggregate") or source.get("objects"):
            ref = via["link"]
            via["link"] = graph.documents[ref["id"]]["ends"][ref["start"]]["apiName"]
            via["objectType"] = names[via["objectType"]]
            if "select" in via:
                via["select"] = {k: names[v] for k, v in via["select"].items()}
            if value := via.get("value"):
                if isinstance(value, str):
                    via["value"] = names[value]
                else:
                    elapsed = value["elapsed"]
                    for field in ("start", "end"):
                        elapsed[field] = names[elapsed[field]]
            for condition, field in _condition_properties(via.get("where", {})):
                condition[field] = names[condition[field]]
    result: Data = {
        **{k: doc[k] for k in ("category", "validFrom", "validUntil", "appliesAt") if k in doc},
        "implementation": {"kind": doc["implementation"]["kind"]},
        "objectType": names[doc["objectType"]],
        "inputs": inputs,
        "outputs": {
            name: {
                k: out[k] for k in ("label", "type", "unit", "milliseconds", "metric") if k in out
            }
            for name, out in doc["outputs"].items()
        },
    }
    if group := doc.get("group"):
        result["metricGroup"] = {
            "metrics": [f"{doc['apiName']}.{name}" for name in sorted(doc["outputs"])],
            **{k: group[k] for k in ("mandatory", "preferences", "defaultMetric") if group.get(k)},
        }
    return result


def function_summary(doc: Data, model: bool) -> Data:
    """建模者可按分摊依据筛选当前链接的规则，业务摘要不含实现细节。"""
    if doc["kind"] == "query":
        return {"operation": doc["operation"]} | (
            {"implementationKind": "view", "version": doc["implementation"]["version"]}
            if model
            else {}
        )
    result = {
        "category": doc["category"],
        "inputLabels": [i["label"] for i in doc.get("inputs", {}).values()],
        "outputLabels": [v["label"] for v in doc.get("outputs", {}).values()],
    }
    if model:
        result.update(
            implementationKind=doc["implementation"]["kind"],
            version=doc["implementation"]["version"],
        )
        if "basis" in doc:
            result["basis"] = doc["basis"]
    return result
