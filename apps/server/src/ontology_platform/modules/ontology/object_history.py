"""单个对象的当前发布与工作态，历史对比和恢复共用可见范围和兼容条件。"""

from copy import deepcopy
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .effective import workspace_graph
from .retirement import valid_replacement
from .reuse import editable, inherit, reusable_ids, sources
from .review import model_domains
from .review_graph import review_digest, review_view


@dataclass(frozen=True)
class ObjectState:
    published: Data
    draft: Data
    release: int
    revision: int | None
    base: int | None
    removal: bool

    @property
    def working(self) -> Data:
        return self.draft or self.published


async def object_state(
    conn: AsyncConnection, ctx: RequestContext, item: UUID, change: UUID | None
) -> ObjectState:
    """草稿由调用方核对作者。仅本对象生效区间的起点参与恢复条件。"""
    row = (
        await conn.execute(
            text("""
                SELECT p.body AS published,c.body AS draft,i.start_release,
                       d.revision,d.base_release,d.is_removal
                FROM (SELECT CAST(:item AS uuid) AS id) target
                LEFT JOIN platform.def_release_item i ON i.stable_id=target.id
                    AND i.parent_id IS NULL AND i.start_release<=:release
                    AND (i.end_release IS NULL OR :release<i.end_release)
                LEFT JOIN platform.def_content p ON p.id=i.content_id
                LEFT JOIN platform.change_draft d ON d.stable_id=target.id
                    AND d.change_id=:change AND d.is_open
                LEFT JOIN platform.def_content c ON c.id=d.content_id
            """),
            {"item": item, "release": ctx.release, "change": change},
        )
    ).one()
    doc = row.published or row.draft
    if not doc or doc["kind"] != "objectType":
        raise DomainError("not_found")
    resource = access.ResourceRef(UUID(doc["domainId"]))
    if not access.can(ctx, access.Operation.HISTORY, resource) or not access.can(
        ctx, access.Operation.READ_MODEL, resource
    ):
        raise DomainError("not_found")
    return ObjectState(
        row.published or {},
        row.draft or {},
        row.start_release or 0,
        row.revision,
        row.base_release,
        bool(row.is_removal),
    )


@dataclass(frozen=True)
class HistoryDocument:
    # 历次编辑展示当时的原文。恢复仅改本对象，继续继承工作区的共享设置。
    saved: Data
    working: Data
    hidden: bool


async def _shared_snapshots(
    conn: AsyncConnection, ctx: RequestContext, documents: list[tuple[int, Data]]
) -> dict[int, dict[str, Data]]:
    """共享属性可以独立换版。一次取齐本页各次发布前后生效的共享设置。"""
    keys = {
        (number, UUID(prop["sharedProperty"]))
        for number, doc in documents
        if number
        for prop in doc.get("properties", [])
        if prop.get("sharedProperty")
    }
    if not keys:
        return {}
    numbers, ids = zip(*keys)
    rows = await conn.execute(
        text("""
            SELECT q.number, c.body
            FROM unnest(CAST(:numbers AS bigint[]), CAST(:ids AS uuid[])) q(number,id)
            JOIN platform.def_release_item i ON i.stable_id=q.id AND i.parent_id IS NULL
                AND i.start_release<=q.number AND (i.end_release IS NULL OR q.number<i.end_release)
            JOIN platform.def_content c ON c.id=i.content_id AND c.stable_id=q.id
            WHERE c.kind='sharedProperty' AND c.domain_id=ANY(CAST(:domains AS uuid[]))
        """),
        {"numbers": list(numbers), "ids": list(ids), "domains": list(model_domains(ctx))},
    )
    snapshots: dict[int, dict[str, Data]] = {}
    for number, doc in rows:
        snapshots.setdefault(number, {})[doc["stableId"]] = doc
    return snapshots


async def history_documents(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID | None,
    documents: list[tuple[int, Data]],
) -> list[HistoryDocument]:
    """一页只展开一次当前有权使用的复用项。不把隐藏的接口、共享属性或替代项带进差异。"""
    refs = await sources(conn, ctx, change, *(doc for _, doc in documents), strict=False)
    snapshots = await _shared_snapshots(conn, ctx, documents)
    visible = None
    projected = []
    for number, doc in documents:
        keys = reusable_ids(doc)
        hidden = not keys <= refs.keys()
        value = editable(doc, refs) if keys else deepcopy(doc)
        for part in (value, *value.get("properties", [])):
            if "replacedBy" not in part.get("deprecation", {}):
                continue
            if visible is None:
                visible = review_view(await workspace_graph(conn, ctx, change), model_domains(ctx))
            if not valid_replacement(part, visible):
                part["deprecation"].pop("replacedBy")
                hidden = True
        saved = value if hidden else doc
        if not hidden and number in snapshots and keys:
            saved = editable(doc, refs | snapshots[number])
        projected.append(HistoryDocument(saved, value, hidden))
    return projected


def restore_issue(state: ObjectState, target: Data) -> str | None:
    """历史只还原这一对象。改过身份、供数绑定、已正式的状态不能随正文倒退。"""
    if state.removal:
        return "请先撤回此对象类型的移除申请。"
    if not state.published or (state.base is not None and state.base < state.release):
        return "对象类型已有新发布，请先更新改动单基线。"
    for current in (state.published, state.draft):
        if not current:
            continue
        if target.get("apiName") != current.get("apiName"):
            return "对象类型的 API 名已变更，无法恢复此版本。"
        if target.get("primaryKey") != current.get("primaryKey"):
            return "主键已变更，无法恢复此版本。"
        if target.get("source") != current.get("source"):
            return "数据来源已变更，无法恢复此版本。"
        if any(target.get(k) != current.get(k) for k in ("status", "deprecation")):
            return "对象状态已变更，请在对象详情中处理。"
        props = {p["stableId"]: p for p in current["properties"]}
        names = {p["apiName"].lower(): p["stableId"] for p in props.values() if p.get("apiName")}
        for prop in target["properties"]:
            key = prop["stableId"]
            match = props.get(key)
            if names.get(prop.get("apiName", "").lower(), key) != key:
                return "历史属性的 API 名已被另一属性使用。"
            if not match:
                continue
            if prop.get("apiName") != match.get("apiName"):
                return "属性的 API 名已变更，无法恢复此版本。"
            if prop.get("source") != match.get("source"):
                return "属性的数据来源已变更，无法恢复此版本。"
            if any(prop.get(k) != match.get(k) for k in ("baseType", "status")):
                return "属性类型或状态已变更，无法恢复此版本。"
    return None


@dataclass(frozen=True)
class PublishedMatch:
    digest: str
    content_id: UUID | None
    blocked: str | None


async def published_match(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID,
    published: Data,
    candidates: list[Data],
) -> PublishedMatch | None:
    """只有本地完整定义和有效内容都与当前发布一致，才可收起直接修改。

    共享设置只按正式版展开。工作区里另行编辑的值类型、共享属性或接口仍须参与有效摘要。
    普通逐字保存先比正文，只有可能撤回时才取候选图。
    """
    if not published:
        return None
    current = deepcopy(published)
    if any(p.get("sharedProperty") for p in current["properties"]):
        refs = await sources(conn, ctx, None, current, strict=False)
        if not reusable_ids(current) <= refs.keys():
            return None
        inherit(current, refs)
    digest = canonical.digest(current)
    if not any(digest == canonical.digest(doc) for doc in candidates):
        return None
    key = current["stableId"]
    row = (
        await conn.execute(
            text("""
                SELECT i.content_id,i.effective_digest,c.digest
                FROM platform.def_release_item i
                JOIN platform.def_content c ON c.id=i.content_id
                LEFT JOIN platform.change_draft d ON d.change_id=:change
                    AND d.stable_id=i.stable_id AND d.is_open
                WHERE i.stable_id=:item AND i.parent_id IS NULL AND i.start_release<=:release
                    AND (i.end_release IS NULL OR :release<i.end_release)
                    AND (d.base_release IS NULL OR i.start_release<=d.base_release)
            """),
            {"change": change, "item": UUID(key), "release": ctx.release},
        )
    ).one_or_none()
    if row is None or row.digest != canonical.digest(published):
        return None
    graph = await workspace_graph(conn, ctx, change)
    if review_digest(graph.overlay([current]), key) != row.effective_digest:
        return None
    # 其他项可能引用仅存在于本草稿的属性。不能悄悄将这些链接或行动变成悬空引用。
    previous = graph.documents.get(key, {})
    dropped = {p["stableId"] for p in previous.get("properties", [])} - {
        p["stableId"] for p in current["properties"]
    }
    blocked = None
    if any(
        graph.owners.get(user, user) != key
        for prop in dropped
        for user in graph.users.get(prop, ())
    ):
        blocked = "其他定义仍在使用将被撤回的属性，请先调整引用。"
    return PublishedMatch(digest, row.content_id if digest == row.digest else None, blocked)
