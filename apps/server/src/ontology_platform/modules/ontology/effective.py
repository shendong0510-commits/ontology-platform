"""同一发布或候选集合的有效文档、反向引用和影响闭包。不依赖当前发布的索引。"""

from collections import defaultdict, deque
from collections.abc import Iterable
from copy import deepcopy
from typing import Self
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .actions import action_refs, enrich_action
from .functions import function_models, function_properties
from .links import attribution_weight, check_weight, invalid
from .reuse import inherit, rules, validate_references


def reference_pairs(doc: Data, foreign: dict[str, str] | None = None) -> set[tuple[str, str]]:
    pairs = _bindings(doc, foreign)
    if target := doc.get("deprecation", {}).get("replacedBy"):
        pairs.add((target, "replacedBy"))
    return pairs


def _bindings(doc: Data, foreign: dict[str, str] | None = None) -> set[tuple[str, str]]:
    """当前索引和历史视图使用同一份显式引用，不把表、列和业务域当作定义。"""
    if doc.get("kind") == "actionType":
        return action_refs(doc, foreign or {})
    if doc.get("kind") in {"function", "query"}:
        return {(key, "input") for key in function_models(doc) | function_properties(doc)}
    keys: set[tuple[str, str]] = {
        (doc[k], k)
        for k in (
            "valueType",
            "sharedProperty",
            "plannedTimeOf",
            "primaryKey",
            "title",
            "plantPropertyId",
            "from",
            "to",
            "attribution",
        )
        if k in doc
    }
    if field := doc.get("unit", {}).get("fromProperty"):
        keys.add((field, "fromProperty"))
    source = doc.get("source", {})
    keys.update(
        (source[k], k) for k in ("property", "objectType", "fromLink", "toLink") if k in source
    )
    keys.update((r["property"], "lookupRequires") for r in doc.get("lookupRequires", []))
    if scope := doc.get("scopedIdentifier"):
        keys.update((scope[k], f"scopedIdentifier.{k}") for k in ("code", "businessDate"))
    for entry in doc.get("implements", []):
        keys.add((entry["interface"], "implements"))
        for pair in entry["properties"]:
            keys.add((pair["interfaceProperty"], "interfaceProperty"))
            keys.add((pair["property"], "implementationProperty"))
    return keys


def _references(doc: Data) -> set[str]:
    """计算依赖闭包时，同一目标只需访问一次。"""
    return {target for target, _ in reference_pairs(doc)}


class DefinitionGraph:
    """顶层项及内嵌属性按稳定编号索引。输入为同一份视图中的原文，读取不修改原文。"""

    def __init__(self, documents: Iterable[Data]) -> None:
        self.documents = {d["stableId"]: d for d in documents}
        self.content_ids: dict[str, str] = {}
        self.action_versions: dict[str, Data] = {}
        self.foreign = {
            doc["source"]["property"]: key
            for key, doc in self.documents.items()
            if doc["kind"] == "linkType" and doc.get("source", {}).get("kind") == "fk"
        }
        self.owners: dict[str, str] = {}
        self.names: dict[str, str] = {}
        self.references: dict[str, set[str]] = {}
        self.users: dict[str, set[str]] = defaultdict(set)
        self.implementations: dict[str, dict[str, Data]] = defaultdict(dict)
        self._properties: dict[str, Data] = {}
        for key, doc in self.documents.items():
            self.names[key] = doc.get("apiName", "")
            self.references[key] = {k for k, _ in reference_pairs(doc, self.foreign)}
            for prop in doc.get("properties", []):
                pid = prop["stableId"]
                self.owners[pid] = key
                self._properties[pid] = prop
                self.names[pid] = f"{self.names[key]}.{prop.get('apiName', '')}"
                self.references[pid] = _references(prop)
                if shared := self.documents.get(prop.get("sharedProperty", "")):
                    # 共享设置变更后不得继续指向绑定时的旧值类型。
                    self.references[pid].discard(prop.get("valueType", ""))
                    self.references[pid].update(_references(shared))
            for mapping in doc.get("implements", []):
                self.implementations[mapping["interface"]][key] = mapping
        for item, targets in self.references.items():
            for target in targets:
                self.users[target].add(item)

    def overlay(self, changes: Iterable[Data], removed: Iterable[str] = ()) -> Self:
        """用新正文覆盖原项。移除顶层项会一起去掉内嵌属性。"""
        docs = self.documents.copy()
        for item in removed:
            docs.pop(item, None)
        docs.update((d["stableId"], d) for d in changes)
        graph = type(self)(docs.values())
        graph.content_ids = {
            key: content
            for key, content in self.content_ids.items()
            if key in docs and docs[key] is self.documents[key]
        }
        return graph

    def dependents(self, key: str) -> Iterable[str]:
        """除了直接使用者，父子项相互依赖，接口亦依赖生成实现清单所用的类型和属性。"""
        yield from self.users.get(key, ())
        if key in self.owners:
            owner = self.owners[key]
            yield owner
            for mapping in self.documents[owner].get("implements", []):
                if any(p["property"] == key for p in mapping["properties"]):
                    yield mapping["interface"]
        else:
            doc = self.documents.get(key, {})
            if doc.get("kind") == "actionType" and (group := doc.get("comparableGroup")):
                yield group
            for prop in doc.get("properties", []):
                yield prop["stableId"]
            for mapping in doc.get("implements", []):
                yield mapping["interface"]

    def _names(self, doc: Data, refs: set[str]) -> None:
        """摘要包含引用当时的 API 名，名字变化无需重写已存正文。"""
        names = {k: self.names[k] for k in refs if k in self.names}
        if names:
            doc["referenceNames"] = names

    def weight_property(self, key: str) -> None:
        owner = self.owners.get(key)
        if not owner or self.documents[owner]["kind"] != "objectType":
            invalid(["basis"], "未找到对应的中间对象属性。")
        check_weight(self.effective(key))

    def basis_label(self, doc: Data) -> str:
        """只在建模视图解析显示名，避免把属性名称写进规则正文。"""
        if doc["basis"] == "even":
            return "均摊"
        key = doc["basis"]["property"]
        if key not in self.owners:
            raise DomainError("not_found")
        owner = self.documents[self.owners[key]]
        prop = self.effective(key)
        return f"{owner.get('name') or owner['apiName']} · {prop.get('name') or prop['apiName']}"

    def attribution_weight(self, link: Data) -> str | None:
        return attribution_weight(link, self.documents)

    def effective(self, key: str) -> Data:
        """返回内部文档。调用方须按当前权限投影，不能直接作为网页或业务目录响应。"""
        owner = self.owners.get(key, key)
        if owner != key:
            # 单独求一个属性的版本时，只展开这一项，避免逐属性重算整份对象。
            prop = deepcopy(self._properties[key])
            inherit({"kind": self.documents[owner]["kind"], "properties": [prop]}, self.documents)
            prop["owner"] = owner
            self._names(prop, self.references[key] | {owner})
            if prop.get("valueType") or "constraints" in prop:
                prop["constraints"] = rules(prop, self.documents)
            return prop
        doc = deepcopy(self.documents[owner])
        inherit(doc, self.documents)
        validate_references(doc, self.documents, merge_rules=True)
        refs = self.references[owner].copy()
        if doc["kind"] == "linkType" and (rule := self.documents.get(doc.get("attribution", ""))):
            # 链接的有效版本必须随引用规则换版，正文仍只保存稳定编号。
            doc["attributionVersion"] = canonical.digest(rule)
        if doc["kind"] == "actionType":
            enrich_action(doc, self)
        if doc["kind"] == "function" and doc.get("group"):
            # 只保存行动到口径的单向引用。组的有效版本随成员集合和成员 API 名变化。
            members = sorted(
                action
                for action in self.users.get(key, ())
                if self.documents.get(action, {}).get("comparableGroup") == key
            )
            if members:
                doc["members"] = members
                refs.update(members)
        if doc["kind"] == "interface":
            implementations = []
            for obj, entry in sorted(self.implementations.get(owner, {}).items()):
                implementations.append(
                    {"objectType": obj, "properties": deepcopy(entry["properties"])}
                )
                refs.add(obj)
                refs.update(p["property"] for p in entry["properties"])
            doc["implementations"] = implementations
        for p in doc.get("properties", []):
            pid = p["stableId"]
            p["owner"] = owner
            self._names(p, self.references[pid] | {owner})
        self._names(doc, refs)
        return doc

    def digest(self, key: str) -> str:
        """同一发布按项比较规范化正文，受影响但摘要不变的项不升版本。"""
        return canonical.digest(self.effective(key))


def affected_ids(
    before: DefinitionGraph, after: DefinitionGraph, changed: Iterable[str]
) -> set[str]:
    """在两张图的并集上沿反向依赖求闭包，覆盖解除引用及移除后的旧使用者。"""
    seen = set(changed)
    queue = deque(sorted(seen))
    while queue:
        key = queue.popleft()
        for graph in (before, after):
            for dep in graph.dependents(key):
                if dep not in seen:
                    queue.append(dep)
                    seen.add(dep)
    return seen


async def definition_graph(
    conn: AsyncConnection,
    release: int,
    change: UUID | None = None,
    *,
    draft_domains: frozenset[UUID] | None = None,
) -> DefinitionGraph:
    """只用获准的草稿覆盖发布版。整单检查省略范围，传空集合则完全沿用发布版。"""
    rows = await conn.execute(
        text("""
        WITH drafts AS (
            SELECT d.stable_id,d.content_id,d.is_removal,NULL::jsonb AS action_versions
            FROM platform.change_draft d
            WHERE d.change_id=:change AND d.is_open
              AND (CAST(:draft_domains AS uuid[]) IS NULL OR EXISTS (
                  SELECT FROM platform.def_content c WHERE c.id=d.content_id
                    AND c.domain_id=ANY(CAST(:draft_domains AS uuid[]))
              ))
        ), items AS (
            SELECT content_id,action_versions FROM drafts WHERE NOT is_removal
            UNION ALL
            SELECT i.content_id,i.action_versions FROM platform.def_release_item i
            WHERE i.parent_id IS NULL AND i.start_release<=:release
              AND (i.end_release IS NULL OR :release<i.end_release)
              AND NOT EXISTS (SELECT FROM drafts d WHERE d.stable_id=i.stable_id)
        )
        SELECT c.id,c.body,i.action_versions FROM items i JOIN platform.def_content c ON c.id=i.content_id
    """),
        {
            "release": release,
            "change": change,
            "draft_domains": list(draft_domains) if draft_domains is not None else None,
        },
    )
    records = rows.all()
    graph = DefinitionGraph(row.body for row in records)
    graph.content_ids = {row.body["stableId"]: str(row.id) for row in records}
    graph.action_versions = {
        row.body["stableId"]: row.action_versions for row in records if row.action_versions
    }
    return graph


async def workspace_graph(
    conn: AsyncConnection, ctx: RequestContext, change: UUID | None
) -> DefinitionGraph:
    """工作台的详情与试算共用草稿范围，发布模型仍按调用者所需的操作核权。"""
    if change is None:
        return await definition_graph(conn, ctx.release)
    return await definition_graph(
        conn,
        ctx.release,
        change,
        draft_domains=access.permitted_domains(ctx, access.Operation.OPEN),
    )
