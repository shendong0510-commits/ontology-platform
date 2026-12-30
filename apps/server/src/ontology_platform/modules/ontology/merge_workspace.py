"""读取合并所需的不可变正文，按目标发布整批更换草稿指针。"""

import json
from dataclasses import dataclass
from uuid import UUID, uuid7

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.canonical import digest
from ...infra.context import RequestContext
from ...infra.errors import DomainError, validate_input
from ...infra.idempotency import Data
from ..access import api as access
from .drafts import (
    _ACTION,
    _DOCUMENT,
    _FUNCTION,
    _LINK,
    _QUERY,
    _REUSABLE,
    check_status,
    check_text,
    invalid,
)
from .effective import DefinitionGraph, definition_graph, reference_pairs
from .merge import merge_documents, name_field, occupied_names, require_unique_names
from .retirement import sync_links
from .reuse import REUSABLE, check_labels
from .review import model_domains
from .value_constraints import check_value_type_update
from .view import valid_api_name

type Field = tuple[str, str]
type Decisions = dict[Field, Data]

_SCHEMAS = {
    "objectType": _DOCUMENT,
    "linkType": _LINK,
    "actionType": _ACTION,
    "function": _FUNCTION,
    "query": _QUERY,
    **dict.fromkeys(REUSABLE, _REUSABLE),
}


@dataclass(frozen=True)
class Inputs:
    """三个指针依次代表基线、当前、本单。空指针表示当时不含此项。"""

    ids: tuple[str | None, str | None, str | None]
    base: Data | None
    current: Data | None
    draft: Data | None

    @property
    def documents(self) -> tuple[Data, ...]:
        return tuple(d for d in (self.base, self.current, self.draft) if d is not None)

    @property
    def identity(self) -> Data:
        return self.draft or self.current or self.documents[0]


def _references(doc: Data) -> set[str]:
    """原文中可识别其他域的引用也须有读取资格，不能借回退读取旧授权下的映射。"""
    return {key for part in (doc, *doc.get("properties", [])) for key, _ in reference_pairs(part)}


async def _authorize(conn: AsyncConnection, ctx: RequestContext, items: dict[str, Inputs]) -> None:
    refs: set[str] = set()
    for item in items.values():
        for doc in item.documents:
            access.require(ctx, access.Operation.EDIT, access.ResourceRef(UUID(doc["domainId"])))
            if doc["kind"] not in _SCHEMAS:
                raise DomainError("state_conflict", "这类定义暂不支持合并。")
            refs.update(_references(doc))
    if refs:
        hidden = await conn.scalar(
            text("""
                SELECT EXISTS (
                    SELECT FROM platform.def_content
                    WHERE stable_id=ANY(CAST(:ids AS uuid[]))
                      AND NOT domain_id=ANY(CAST(:domains AS uuid[]))
                )
            """),
            {"ids": [UUID(k) for k in refs], "domains": list(model_domains(ctx))},
        )
        if hidden:
            raise DomainError("forbidden")


def _validate(body: Data, source: Inputs) -> None:
    """手改不得绕过草稿结构、稳定标识、引用和已核权的来源边界。"""
    original = source.identity
    if not isinstance(body, dict) or any(
        body.get(k) != original[k] for k in ("stableId", "domainId", "kind")
    ):
        invalid(["value"], "请保留原定义的标识、种类和所属分组。")
    kind = body["kind"]
    check_text(body, [])
    validate_input(_SCHEMAS[kind], body)
    check_labels(body)
    live = source.current
    if live:
        check_status(body, live, [], restore_trial=(source.draft or {}).get("status") == "trial")
        if kind == "valueType":
            check_value_type_update(live, body)
        if kind == "linkType" and any(live[k] != body[k] for k in ("from", "to", "cardinality")):
            invalid(["value"], "已发布链接的两端和基数不可修改，请新建链接。")
        if kind in {"function", "query"} and live.get("apiName") != body.get("apiName"):
            invalid(["apiName"], "重新登记时请保留已发布的 API 名。")
    inputs = source.documents
    available = set().union(*(_references(d) for d in inputs))
    if not _references(body) <= available:
        invalid(["value"], "需要更换引用时，请在合并后到定义中选择。")
    if kind in {"function", "query"} and not any(
        d["implementation"] == body["implementation"] for d in inputs
    ):
        invalid(["implementation"], "更换实现请重新登记。")
    originals: dict[str, list[Data]] = {}
    for doc in inputs:
        for piece in (doc, *doc.get("properties", [])):
            originals.setdefault(piece["stableId"], []).append(piece)
    seen = set()
    published = {part["stableId"]: part for part in (live or {}).get("properties", [])}
    trial = {
        p["stableId"]
        for p in (source.draft or {}).get("properties", [])
        if p.get("status") == "trial"
    }
    for part in (body, *body.get("properties", [])):
        key = part["stableId"]
        if key in seen or key not in originals:
            invalid(["properties"], "请使用原属性标识，且不要重复。")
        seen.add(key)
        prior = published.get(key, live if part is body else None)
        if part is not body and kind == "objectType":
            check_status(part, prior or part, ["properties", key], restore_trial=key in trial)
        if prior and prior.get("baseType") != part.get("baseType"):
            invalid(["value"], "已发布的属性不能更换基础类型，请新建。")
        if "source" in part and not any(part["source"] == d.get("source") for d in originals[key]):
            invalid(["source"], "需要使用新的来源时，请在合并后重新映射。")


@dataclass(frozen=True)
class MergePlan:
    current: DefinitionGraph
    items: dict[str, Inputs]
    conflicts: dict[Field, Data]

    @property
    def domains(self) -> list[UUID]:
        return sorted({UUID(i.identity["domainId"]) for i in self.items.values()})

    def resolve(self, decisions: Decisions, *, complete: bool = True) -> dict[str, Data | None]:
        """按服务端计算的路径选择，手改不能传入任意补丁或更换稳定标识。"""
        per_item: dict[str, Data] = {}
        for (key, path), choice in decisions.items():
            if (key, path) not in self.conflicts or choice["pointer"] != path:
                raise DomainError("state_conflict", "冲突字段已变化，请重新更新基线。")
            per_item.setdefault(key, {})[path] = choice
        results: dict[str, Data | None] = {}
        for key, item in self.items.items():
            choices = per_item.get(key, {})
            body = merge_documents(item.base, item.current, item.draft, choices).document
            for path, decision in choices.items():
                if self.conflicts[key, path]["reason"] == "name":
                    value = decision.get("value")
                    if not isinstance(value, str) or not valid_api_name(
                        value, prop=path != "/apiName"
                    ):
                        invalid(["value"], "请填写新的 API 名。")
                    if body is not None:
                        name_field(body, path)["apiName"] = value
            if body is not None:
                _validate(body, item)
            results[key] = body
        if complete:
            require_unique_names(self.current.documents, results)
            # 两边各自有效的声明和属性变更合在一起可能失效。仅在拿到完整候选集后展开继承。
            scoped = [k for k, doc in results.items() if doc and "scopedIdentifier" in doc]
            if scoped:
                merged = self.current.overlay(
                    (doc for doc in results.values() if doc),
                    (key for key, doc in results.items() if doc is None),
                )
                for key in scoped:
                    merged.effective(key)
        elif occupied_names(self.current.documents, results).intersection(decisions):
            invalid(["value"], "API 名已占用，请改名。")
        return results


async def conflict_plan(
    conn: AsyncConnection,
    ctx: RequestContext,
    inputs: dict[str, tuple[str | None, str | None, str | None]],
) -> MergePlan:
    """逐项选择只回读有冲突的三份原文。占名判断和最终落单仍按完整发布处理。"""
    ids = {UUID(key) for group in inputs.values() for key in group if key}
    rows = await conn.execute(
        text("""
            SELECT id::text,body FROM platform.def_content WHERE id=ANY(CAST(:ids AS uuid[]))
        """),
        {"ids": list(ids)},
    )
    docs = {r.id: r.body for r in rows}
    items = {
        key: Inputs(group, *(docs[cid] if cid else None for cid in group))
        for key, group in inputs.items()
    }
    await _authorize(conn, ctx, items)
    current = DefinitionGraph(i.current for i in items.values() if i.current)
    return _plan(current, items)


async def merge_plan(
    conn: AsyncConnection,
    ctx: RequestContext,
    release: int,
    *,
    change: UUID | None = None,
    rollback: int | None = None,
) -> MergePlan:
    """回退只取相邻发布原文的差集。普通单各项以首次编辑所见版本为准。"""
    current = await definition_graph(conn, release)
    items: dict[str, Inputs] = {}
    if rollback is not None:
        base = current if rollback == release else await definition_graph(conn, rollback)
        prior = await definition_graph(conn, rollback - 1)
        for key in sorted(base.documents.keys() | prior.documents.keys()):
            if base.documents.get(key) != prior.documents.get(key):
                items[key] = Inputs(
                    (
                        base.content_ids.get(key),
                        current.content_ids.get(key),
                        prior.content_ids.get(key),
                    ),
                    base.documents.get(key),
                    current.documents.get(key),
                    prior.documents.get(key),
                )
        if not items:
            raise DomainError("state_conflict", "这次发布没有可反转的定义改动。")
    else:
        rows = await conn.execute(
            text("""
                SELECT d.stable_id,b.id AS base_id,b.body AS base,d.is_removal,c.id,c.body
                FROM platform.change_draft d JOIN platform.def_content c ON c.id=d.content_id
                LEFT JOIN platform.def_release_item i ON i.stable_id=d.stable_id
                    AND i.parent_id IS NULL AND i.start_release<=d.base_release
                    AND (i.end_release IS NULL OR i.end_release>d.base_release)
                LEFT JOIN platform.def_content b ON b.id=i.content_id
                WHERE d.change_id=:id AND d.is_open AND NOT d.automatic ORDER BY d.stable_id
            """),
            {"id": change},
        )
        for row in rows:
            key = str(row.stable_id)
            items[key] = Inputs(
                (
                    str(row.base_id) if row.base_id else None,
                    current.content_ids.get(key),
                    None if row.is_removal else str(row.id),
                ),
                row.base,
                current.documents.get(key),
                None if row.is_removal else row.body,
            )
    await _authorize(conn, ctx, items)
    return _plan(current, items)


def _plan(current: DefinitionGraph, items: dict[str, Inputs]) -> MergePlan:
    conflicts: dict[Field, Data] = {}
    automatic = {}
    for key, item in items.items():
        merged = merge_documents(item.base, item.current, item.draft)
        automatic[key] = merged.document
        conflicts.update({(key, path): values for path, values in merged.conflicts.items()})
    for key, path in sorted(occupied_names(current.documents, automatic)):
        item = items[key]
        values: Data = {"reason": "name"}
        for side in ("base", "current", "draft"):
            if name := name_field(getattr(item, side) or {}, path).get("apiName"):
                values[side] = name
        conflicts[key, path] = values
    return MergePlan(current, items, conflicts)


async def write_merge(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID,
    release: int,
    plan: MergePlan,
    decisions: Decisions,
) -> list[UUID]:
    """只有完整批次能写入。恢复时复用旧正文，组合出新内容时才追加一版。"""
    if decisions.keys() != plan.conflicts.keys():
        raise DomainError("state_conflict", "请先处理所有冲突。")
    results = plan.resolve(decisions)
    contents, pointers, withdrawn = [], [], []
    domains: set[UUID] = set()
    for key, doc in results.items():
        item = plan.items[key]
        if doc is None and not item.current:
            withdrawn.append(UUID(key))
            continue
        domain = UUID(item.identity["domainId"])
        domains.add(domain)
        content = (
            item.ids[1]
            if doc is None
            else next(
                (
                    cid
                    for cid, body in zip(item.ids, (item.base, item.current, item.draft))
                    if doc == body
                ),
                None,
            )
        )
        if content is None:
            assert doc is not None
            content = str(uuid7())
            contents.append(
                {
                    "id": UUID(content),
                    "item": UUID(key),
                    "domain": domain,
                    "kind": doc["kind"],
                    "body": json.dumps(doc),
                    "digest": digest(doc),
                    "actor": ctx.actor,
                }
            )
        pointers.append(
            {
                "change": change,
                "item": UUID(key),
                "content": UUID(content),
                "base": release,
                "remove": doc is None,
            }
        )
    if contents:
        await conn.execute(
            text("""
                INSERT INTO platform.def_content
                    (id,stable_id,domain_id,kind,body,digest,schema_version,saved_by)
                VALUES (:id,:item,:domain,:kind,CAST(:body AS jsonb),:digest,1,:actor)
            """),
            contents,
        )
    if withdrawn:
        await conn.execute(
            text("""
                UPDATE platform.change_draft SET is_open=false,revision=revision+1
                WHERE change_id=:id AND stable_id=ANY(CAST(:items AS uuid[]))
            """),
            {"id": change, "items": withdrawn},
        )
    if pointers:
        await conn.execute(
            text("""
                INSERT INTO platform.change_draft
                    (change_id,stable_id,content_id,revision,base_release,is_removal)
                VALUES (:change,:item,:content,1,:base,:remove)
                ON CONFLICT (change_id,stable_id) DO UPDATE SET
                    content_id=excluded.content_id, revision=change_draft.revision+1,
                    base_release=excluded.base_release,is_removal=excluded.is_removal,is_open=true,automatic=false
            """),
            pointers,
        )
    await sync_links(conn, ctx, change, release)
    return sorted(domains)
