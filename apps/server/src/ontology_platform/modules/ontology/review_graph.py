"""按同一对定义图计算审批依据，并在展示差异前裁掉不可见的定义和引用。"""

import json
from collections.abc import Iterable, Iterator
from uuid import UUID

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .actions import action_dependencies
from .effective import DefinitionGraph, affected_ids
from .functions import function_dependencies, function_models
from .reuse import REUSABLE, editable


def _owners(graph: DefinitionGraph, keys: Iterable[str]) -> set[str]:
    return {graph.owners.get(key, key) for key in keys}


def review_dependencies(graph: DefinitionGraph, key: str) -> frozenset[UUID]:
    """将嵌套属性、实现清单和链接里的引用归到顶层项，供重审判定。"""
    refs = graph.references[key].copy()
    for prop in graph.documents[key].get("properties", []):
        refs.update(graph.references[prop["stableId"]])
    refs.update(graph.implementations.get(key, {}))
    return frozenset(UUID(k) for k in _owners(graph, refs) - {key})


def input_read_domains(graph: DefinitionGraph, key: str) -> frozenset[UUID]:
    """规则和行动需要能读整条输入路径。只读输入不增加审批任务。"""
    doc = graph.documents[key]
    if doc["kind"] in {"function", "query"}:
        models, _ = function_dependencies(doc, graph.documents)
    elif doc["kind"] == "actionType":
        models, _ = action_dependencies(doc, graph)
    else:
        return frozenset()
    return frozenset(UUID(graph.documents[k]["domainId"]) for k in models if k in graph.documents)


def impacted_definitions(
    before: DefinitionGraph, after: DefinitionGraph, changes: Iterable[str]
) -> set[str]:
    """先在两版引用关系上求闭包，再去重到顶层。解除引用的旧使用者也在范围内。"""
    affected = affected_ids(before, after, changes)
    return _owners(before, _owners(after, affected)) & (
        before.documents.keys() | after.documents.keys()
    )


def review_digest(graph: DefinitionGraph, key: str) -> str | None:
    """复用有效摘要。不能解析的草稿不比较为无变化。"""
    if key not in graph.documents:
        return None
    try:
        return graph.digest(key)
    except DomainError as exc:
        if exc.code not in {"not_found", "invalid_input"}:
            raise
        # 草稿可能尚未修复约束，也可能无法在旧版复用项下解释。
        return None


def affected_review_domains(
    before: DefinitionGraph, after: DefinitionGraph, key: str, digests: Data, *, only_change: bool
) -> frozenset[UUID]:
    """只在可复用项确实改变使用者的有效内容时加派。并行修改同一使用者不应误派。"""
    if after.documents[key]["kind"] not in REUSABLE:
        return frozenset()
    original = before.documents.get(key)
    if original == after.documents[key]:
        return frozenset()
    targets = impacted_definitions(before, after, [key]) & after.documents.keys() - {key}
    changed = {
        target
        for target in targets
        if target in digests and digests[target] != review_digest(before, target)
    }
    if not changed:
        return frozenset()
    if only_change:
        return frozenset(UUID(after.documents[target]["domainId"]) for target in changed)
    # 其余草稿不动，只还原待判断的这一项，避免把同单其他修改归因于它。
    alternative = after.overlay([original]) if original else after.overlay([], [key])
    return frozenset(
        UUID(after.documents[target]["domainId"])
        for target in changed
        if digests[target] != review_digest(alternative, target)
    )


def review_view(graph: DefinitionGraph, readable: frozenset[UUID]) -> DefinitionGraph:
    """裁掉不可见的路径及引用。链接要求归属域、两端和中间来源均能读模型。"""
    docs = {key: doc for key, doc in graph.documents.items() if UUID(doc["domainId"]) in readable}
    for key, doc in list(docs.items()):
        if (
            isinstance(doc.get("basis"), dict)
            and graph.owners.get(doc["basis"]["property"]) not in docs
        ):
            del docs[key]
    for key, doc in list(docs.items()):
        if doc["kind"] != "linkType":
            continue
        refs = [doc.get("from"), doc.get("to")]
        if "attribution" in doc:
            refs.append(doc["attribution"])
        source = doc.get("source", {})
        if source.get("kind") == "via":
            refs.extend(source.get(k) for k in ("objectType", "fromLink", "toLink"))
        if any(ref not in docs for ref in refs):
            del docs[key]
    for key, doc in list(docs.items()):
        if doc["kind"] in {"function", "query"} and not function_models(doc) <= docs.keys():
            del docs[key]
    for key, doc in list(docs.items()):
        if doc["kind"] == "actionType" and not action_dependencies(doc, graph)[0] <= docs.keys():
            del docs[key]
    if len(docs) == len(graph.documents):
        return graph
    projected = DefinitionGraph(editable(doc, docs) for doc in docs.values())
    for doc in projected.documents.values():
        for part in (doc, *doc.get("properties", [])):
            info = part.get("deprecation", {})
            if info.get("replacedBy") not in projected.names:
                info.pop("replacedBy", None)
    return projected


def effective_changed(before: DefinitionGraph, after: DefinitionGraph, key: str) -> bool | None:
    """草稿尚不能解出有效文档时保留未知，不能报成无变化。"""
    previous, current = review_digest(before, key), review_digest(after, key)
    if (key in before.documents and not previous) or (key in after.documents and not current):
        return None
    return current != previous


def _fields(value: object, path: str = "") -> Iterator[tuple[str, str]]:
    """字段定位沿用编辑检查的 JSON Pointer，区分省略字段、空值和空集合。"""
    if isinstance(value, dict) and value:
        for name, child in value.items():
            if name in {"stableId", "domainId", "kind"} and not path:
                continue
            segment = name.replace("~", "~0").replace("/", "~1")
            yield from _fields(child, f"{path}/{segment}")
    elif isinstance(value, list) and value:
        for index, entry in enumerate(value):
            yield from _fields(entry, f"{path}/{index}")
    elif path:
        yield path, value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def _labels(graph: DefinitionGraph, doc: Data) -> dict[str, str]:
    """从同版、同权限的正文取得名称。字段只改了必填性或运算符时也能定位。"""
    labels: dict[str, str] = {}
    if not doc:
        return labels
    values = {value for _, value in _fields(doc)}
    for key in values & graph.documents.keys():
        if name := graph.documents[key].get("name"):
            labels[key] = name
    owners = {graph.owners[key] for key in values & graph.owners.keys()}
    for owner in owners:
        for prop in graph.documents[owner].get("properties", []):
            if prop["stableId"] in values and prop.get("name"):
                labels[prop["stableId"]] = prop["name"]
    for index, prop in enumerate(doc.get("properties", [])):
        if name := prop.get("name"):
            labels[f"/properties/{index}"] = name
    for section in ("parameters", "inputs", "outputs"):
        entries = doc.get(section)
        if not isinstance(entries, dict):
            continue
        for field, entry in entries.items():
            if isinstance(entry, dict) and (name := entry.get("label") or entry.get("name")):
                segment = field.replace("~", "~0").replace("/", "~1")
                labels[f"/{section}/{segment}"] = name
    if doc["kind"] == "actionType":
        for index, condition in enumerate(doc.get("conditions", [])):
            left = condition.get("left", {})
            parameter = labels.get("/parameters/" + left.get("parameter", ""))
            attr = labels.get(left.get("property", ""))
            name = ".".join(part for part in (parameter, attr) if part) or condition.get("message")
            if name:
                labels[f"/conditions/{index}"] = name
    return labels


def review_fields(before: DefinitionGraph, after: DefinitionGraph, key: str) -> Data:
    """对比已裁剪的两份正文。内部有效文档里的引用名和实现清单不直接给工作台。"""

    def document(graph: DefinitionGraph) -> Data:
        if key not in graph.documents:
            return {}
        return editable(graph.documents[key], graph.documents)

    left, right = document(before), document(after)
    fields = document_fields(left, right)
    result: Data = {"fields": fields}
    if fields:
        for prefix, graph, doc in (("before", before, left), ("after", after, right)):
            if labels := _labels(graph, doc):
                result[prefix + "Labels"] = labels
    return result


def document_fields(before: Data, after: Data) -> list[Data]:
    """只接受已经按当前成员权限裁剪的正文。"""
    left = dict(_fields(before))
    right = dict(_fields(after))
    return [
        {
            "pointer": path,
            **({"before": left[path]} if path in left else {}),
            **({"after": right[path]} if path in right else {}),
        }
        for path in sorted(left.keys() | right.keys())
        if left.get(path) != right.get(path)
    ]
