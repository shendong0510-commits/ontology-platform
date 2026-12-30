"""按行动声明生成对象集。批量预检共享一次点查和一次候选范围检查。"""

from uuid import UUID

from ...infra import option_key
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from ..query import api as query
from .objects import Reads, required_fields, resolve
from .trial import evaluate, parameters


def _where(node: Data, graph: ontology.DefinitionGraph) -> Data:
    """候选配置使用稳定编号，查询编译器按同一发布的属性 API 名解析。"""
    if "property" in node:
        return {**node, "property": graph.names[node["property"]].split(".")[-1]}
    if node["op"] == "not":
        return {"op": "not", "condition": _where(node["condition"], graph)}
    return {"op": node["op"], "conditions": [_where(c, graph) for c in node["conditions"]]}


def selection(doc: Data, request: Data, graph: ontology.DefinitionGraph) -> tuple[str, str, Data]:
    for name, param in doc["parameters"].items():
        if "candidates" not in param:
            continue
        scope = param["candidates"]
        typ = graph.names[param["object"]["objectType"]]
        where = {"where": _where(scope["where"], graph)} if "where" in scope else {}
        if ("from" in scope) != ("from" in request):
            raise DomainError("invalid_input", "请按行动声明核对候选起点。")
        if "from" not in scope:
            return name, typ, {"objectType": typ, **where}
        ref = scope["from"]["link"]
        link = graph.documents[ref["id"]]
        side = ref["start"]
        return (
            name,
            typ,
            {
                "objectType": graph.names[link[side]],
                "keys": [request["from"]],
                "searchAround": {"link": link["ends"][side]["apiName"], **where},
            },
        )
    raise DomainError("invalid_input", "该行动没有候选参数。")


def _item(token: str, status: str, reason: str) -> Data:
    return {
        "optionKey": token,
        "status": status,
        "reason": reason,
        "parameters": {},
        "conditions": [],
        "parameterErrors": [],
    }


async def batch(
    ctx: RequestContext,
    reader: query.ObjectReader,
    read: query.Read,
    request: Data,
    doc: Data,
    name: str,
    selection_set: Data,
) -> tuple[list[Data], query.PointBatch]:
    """选项键不代表授权。只给可见行判断是否属于指定起点和筛选范围。"""
    shared = request.get("parameters", {})
    if name in shared or not 1 <= len(request["optionKeys"]) <= 50:
        raise DomainError("invalid_input", "候选由选项键指定，请只填写其他参数。")
    graph = read.graph
    versions = graph.action_versions[doc["stableId"]]
    models, _ = ontology.action_dependencies(doc, graph)
    docs = {k: graph.effective(k) for k in models if graph.documents[k]["kind"] == "objectType"}
    requests: list[tuple[UUID, str, frozenset[UUID]]] = []
    prepared: list[tuple[str, Data]] = []
    for token in request["optionKeys"]:
        action, parameter, key = option_key.decode(token)
        if str(action) != doc["stableId"] or parameter != name:
            raise DomainError("invalid_input", "选项与当前行动不一致。")
        values = parameters(doc, docs, {**shared, name: key})
        needed = required_fields(doc, values)
        for n, p in doc["parameters"].items():
            if "object" in p and values.get(n) is not None:
                requests.append(
                    (
                        UUID(p["object"]["objectType"]),
                        str(values[n]),
                        frozenset(UUID(k) for k in needed[n]),
                    )
                )
        prepared.append((token, values))

    points = await reader.read_points(ctx, read, tuple(requests), source="precheck")
    candidate = UUID(doc["parameters"][name]["object"]["objectType"])
    members = None
    if "searchAround" in selection_set or "where" in selection_set:
        keys = list(dict.fromkeys(v[name] for _, v in prepared))
        try:
            page = await reader.candidate_page(
                ctx, read, request, selection_set, [], points, keys=keys
            )
        except DomainError as exc:
            if exc.code != "data_not_ready":
                raise
            # 缺起点或目标表的读取点时，不能把全部选项判成范围外。
            return [
                _item(token, "unknown", "候选范围的数据尚未就绪。") for token, _ in prepared
            ], points
        if "searchAround" in selection_set and page["missingKeys"]:
            raise DomainError("not_found")
        members = {str(row["key"]) for row in page["items"]}

    async def fetched(
        actor: RequestContext, keys: Reads, /, *, source: str = "precheck"
    ) -> query.ObjectValues:
        return points.values

    results = []
    for token, values in prepared:
        lookup = str(values[name])
        if (candidate, lookup) not in points.values:
            results.append(_item(token, "unknown", "无法取得候选对象。"))
            continue
        if members is not None and lookup not in members:
            results.append(_item(token, "not_applicable", "不在本次候选范围内。"))
            continue
        rows, missing = await resolve(
            ctx, doc, docs, set(docs), values, {}, fetched, source="precheck"
        )
        outcome, _ = evaluate(ctx, doc, docs, versions, values, rows, missing)
        item = {k: outcome[k] for k in ("parameters", "conditions", "parameterErrors", "status")}
        item["optionKey"] = token
        if item["status"] == "failed":
            errors = item["parameterErrors"]
            item["reason"] = (
                errors[0]["message"]
                if errors
                else next(c["message"] for c in item["conditions"] if c["status"] == "failed")
            )
        if item["status"] == "unknown":
            item["reason"] = "无法取得全部条件依据。"
        results.append(item)
    return results, points
