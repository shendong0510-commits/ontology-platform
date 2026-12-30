"""整体验证候选定义。重用编辑时的字段规则，并检查跨定义的名字和引用。"""

from collections import defaultdict
from collections.abc import Iterable, Iterator
from uuid import UUID

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from .editing import check_definition
from .evidence import Observation
from .rules import Location

_EDITABLE = {
    "objectType",
    "linkType",
    "valueType",
    "interface",
    "sharedProperty",
    "function",
    "query",
    "actionType",
}


def resolve_documents(graph: ontology.DefinitionGraph) -> tuple[dict[str, Data], list[Observation]]:
    """继承失效时保留字段错误。未能解释的约束不用于扫描。"""
    documents = {}
    issues = []
    for key, doc in graph.documents.items():
        if (
            doc["kind"] not in _EDITABLE
            or (doc["kind"] == "query" and doc.get("implementation", {}).get("kind") != "view")
            or (
                doc["kind"] == "function"
                and doc.get("implementation", {}).get("kind")
                not in {"expression", "python", "attribution"}
            )
        ):
            raise DomainError(
                "state_conflict", "包含尚未接入全量核验的定义，请接入对应检查后重试。"
            )
        try:
            documents[key] = graph.effective(key)
        except DomainError as exc:
            if exc.code not in {"invalid_input", "not_found"}:
                raise
            pointer = exc.fields[0].pointer if exc.fields else ""
            issues.append(Location.of(doc, pointer).problem("REF-001"))
    return documents, issues


def _field_issues(doc: Data) -> Iterator[Observation]:
    if doc["kind"] not in _EDITABLE:
        return
    for item in check_definition(doc):
        pointer = item["pointer"]
        # 选表或选键时的“待核验”在此由正式的全表结论替代。
        if pointer == "/source" or item["severity"] == "warning" and pointer.startswith("/source/"):
            continue
        code = "DEF-001"
        if item["severity"] == "warning":
            code = "DEF-005" if pointer.endswith("/unit") else "DEF-002"
        if pointer.startswith("/properties/"):
            prop = doc["properties"][int(pointer.split("/")[2])]
            location = Location.of(doc, pointer, prop)
        else:
            location = Location(UUID(doc["stableId"]), UUID(item["stableId"]), pointer)
        yield location.problem(code, detail=item["reason"])
    if doc["kind"] != "objectType" and not doc.get("description", "").strip():
        yield Location.of(doc, "/description").problem("DEF-002")
    if doc["kind"] == "objectType":
        if not any(alias.strip() for alias in doc.get("aliases", [])):
            yield Location.of(doc, "/aliases").problem("DEF-003")
        paired = {p.get("plannedTimeOf") for p in doc["properties"]}
        for i, prop in enumerate(doc["properties"]):
            if (
                prop.get("role") == "actualTime"
                and not prop.get("plannedTimeOf")
                or prop.get("role") == "plannedTime"
                and prop["stableId"] not in paired
            ):
                name = prop.get("name") or prop.get("apiName") or f"属性 {i + 1}"
                other = "实际时间" if prop["role"] == "plannedTime" else "计划时间"
                yield Location.of(doc, f"/properties/{i}/role", prop).problem(
                    "DEF-006", detail=f"「{name}」未关联对应的{other}。"
                )


def _duplicates(documents: Iterable[Data]) -> Iterator[Observation]:
    """外键、端名和属性名均按稳定编号归组，不把冲突方的名字放进提示。"""
    names: dict[tuple[str, str], list[Location]] = defaultdict(list)
    business: dict[str, set[Location]] = defaultdict(set)
    keys: dict[str, list[Location]] = defaultdict(list)
    for doc in documents:
        if title := doc.get("apiName"):
            names["", title.lower()].append(Location.of(doc, "/apiName"))
        for name in (doc.get("name", ""), *doc.get("aliases", [])):
            if normalized := "".join(name.casefold().split()):
                business[normalized].add(Location.of(doc, "/name"))
        for i, prop in enumerate(doc.get("properties", [])):
            if name := prop.get("apiName"):
                names[doc["stableId"], name.lower()].append(
                    Location.of(doc, f"/properties/{i}/apiName", prop)
                )
        if doc["kind"] == "linkType":
            for side, end in doc["ends"].items():
                if value := end.get("apiName"):
                    names[doc[side], value.lower()].append(
                        Location.of(doc, f"/ends/{side}/apiName")
                    )
            if doc["source"]["kind"] == "fk":
                keys[doc["source"]["property"]].append(Location.of(doc, "/source/property"))
    for code, entries in (
        ("NAME-001", names.values()),
        ("NAME-002", business.values()),
        ("REF-004", keys.values()),
    ):
        for group in entries:
            if len(group) > 1:
                for loc in group:
                    yield loc.problem(code)


def _lookups(documents: dict[str, Data]) -> Iterator[Observation]:
    """按外键解析查找条件。沿依赖路径回到自身才算环，不误报环外的使用者。"""
    foreign = {
        doc["source"]["property"]: doc
        for doc in documents.values()
        if doc["kind"] == "linkType" and doc["source"]["kind"] == "fk"
    }
    links: dict[str, dict[str, Location]] = defaultdict(dict)
    for key, doc in documents.items():
        roles: set[str] = set()
        for i, requirement in enumerate(doc.get("lookupRequires", [])):
            loc = Location.of(doc, f"/lookupRequires/{i}")
            link = foreign.get(requirement["property"])
            if not link or link["to"] != key or link["from"] not in documents:
                yield loc.problem("REF-005")
                continue
            target = link["from"]
            name = documents[target].get("apiName", "")
            role = requirement.get("role") or name[:1].lower() + name[1:]
            if role.lower() in roles or not ontology.valid_api_name(role, prop=True):
                yield loc.problem("REF-005")
            roles.add(role.lower())
            links[key][target] = loc
    for start, targets in links.items():
        for target, location in targets.items():
            seen: set[str] = set()
            todo = [target]
            while todo:
                other = todo.pop()
                if other == start:
                    yield location.problem("REF-005")
                    break
                if other not in seen:
                    seen.add(other)
                    todo.extend(links.get(other, {}))


def _references(
    before: ontology.DefinitionGraph, graph: ontology.DefinitionGraph
) -> Iterator[Observation]:
    places: dict[str, Location] = {}
    deprecated = set()
    for key, doc in graph.documents.items():
        places[key] = Location.of(doc, "")
        if doc.get("status") == "deprecated":
            deprecated.add(key)
        for idx, prop in enumerate(doc.get("properties", [])):
            places[prop["stableId"]] = Location.of(doc, f"/properties/{idx}", prop)
            if prop.get("status") == "deprecated":
                deprecated.add(prop["stableId"])
    for key, refs in graph.references.items():
        if any(target not in places for target in refs):
            yield places[key].problem("REF-001")
        for target in refs & deprecated:
            code = "REF-003" if target in before.references.get(key, set()) else "REF-002"
            yield places[key].problem(code)


def _compatibility(prior: Data, doc: Data) -> Iterator[Observation]:
    """检查草稿和基线各自的实际内容，不依赖保存先后。"""
    if prior.get("status") == "active":
        if prior.get("apiName") != doc.get("apiName"):
            yield Location.of(doc, "/apiName").problem("LIVE-001")
        if doc.get("status") == "trial":
            yield Location.of(doc, "/status").problem("LIVE-001")
    kind = doc["kind"]
    if kind == "linkType":
        for key in ("from", "to", "cardinality"):
            if prior[key] != doc[key]:
                yield Location.of(doc, "/" + key).problem("LIVE-001")
        if prior.get("status") == "active":
            for side, end in doc["ends"].items():
                if end.get("apiName") != prior["ends"][side].get("apiName"):
                    yield Location.of(doc, f"/ends/{side}/apiName").problem("LIVE-001")
    if kind == "valueType" and prior != doc:
        try:
            ontology.check_value_type_update(prior, doc)
        except DomainError as exc:
            path = exc.fields[0].pointer if exc.fields else "/baseType"
            yield Location.of(doc, path).problem("LIVE-001")
    if kind == "objectType":
        if prior.get("primaryKey") != doc.get("primaryKey"):
            yield Location.of(doc, "/primaryKey").problem("LIVE-001")
        if prior.get("source", {}).get("kind") != doc.get("source", {}).get("kind"):
            yield Location.of(doc, "/source").problem("LIVE-001")
    previous = {p["stableId"]: p for p in prior.get("properties", [])}
    for i, prop in enumerate(doc.get("properties", [])):
        old = previous.get(prop["stableId"])
        if old and (
            old.get("baseType") != prop.get("baseType")
            or (prior.get("status") == "active" or old.get("status") == "active")
            and old.get("apiName") != prop.get("apiName")
        ):
            yield Location.of(doc, f"/properties/{i}", prop).problem("LIVE-001")


def static_checks(
    before: ontology.DefinitionGraph, graph: ontology.DefinitionGraph, documents: dict[str, Data]
) -> Iterator[Observation]:
    """使用全体定义核对唯一性和引用，读取方另按成员的当前资格过滤问题。"""
    yield from _duplicates(documents.values())
    yield from _references(before, graph)
    yield from _lookups(documents)
    linked = {
        link[side]
        for link in documents.values()
        if link["kind"] == "linkType"
        for side in ("from", "to")
    }
    creates = {
        action["objectType"]
        for action in documents.values()
        if action["kind"] == "actionType" and action.get("template") == "createObject"
    }
    for key, doc in documents.items():
        yield from _field_issues(doc)
        if doc["kind"] == "objectType":
            if key not in linked:
                yield Location.of(doc, "/links").problem("DEF-004")
            if doc.get("source", {}).get("kind") == "action" and key not in creates:
                yield Location.of(doc, "/source").problem("DEF-007")
        if doc["kind"] == "actionType":
            for issue in ontology.action_issues(graph.documents[key], documents, graph.foreign):
                yield Location.of(doc, issue.pointer).problem(issue.rule, detail=issue.reason)
        if key in before.documents and before is not graph:
            yield from _compatibility(before.documents[key], doc)
