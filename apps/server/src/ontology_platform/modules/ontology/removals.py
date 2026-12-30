"""移除只记基线内容指针。撤回关闭本单指针，保留已用过的单项修订。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .drafts import ItemRevision
from .effective import definition_graph, workspace_graph
from .review import model_domains
from .review_graph import review_view


async def removal_domains(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, item: UUID, *, withdraw: bool
) -> list[UUID]:
    """重放同样核对已撤回项的域，防止用旧的幂等键绕过撤权。"""
    domain = await conn.scalar(
        text("""
        SELECT c.domain_id FROM platform.def_content c WHERE c.stable_id=:item AND (
            EXISTS (SELECT FROM platform.change_draft d WHERE d.change_id=:change AND d.content_id=c.id)
            OR EXISTS (SELECT FROM platform.def_release_item p WHERE p.content_id=c.id
                  AND p.parent_id IS NULL AND p.start_release<=:release
                  AND (p.end_release IS NULL OR p.end_release>:release))
        ) LIMIT 1
    """),
        {"item": item, "change": change, "release": ctx.release},
    )
    if domain not in model_domains(ctx):
        raise DomainError("not_found")
    access.require(ctx, access.Operation.EDIT, access.ResourceRef(domain))
    domains = set(
        await conn.scalars(
            text("""
        SELECT c.domain_id FROM platform.change_draft d
        JOIN platform.def_content c ON c.id=d.content_id
        WHERE d.change_id=:change AND d.is_open AND NOT d.automatic AND d.stable_id<>:item
    """),
            {"change": change, "item": item},
        )
    )
    if not withdraw:
        domains.add(domain)
    return sorted(domains)


async def change_item(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, params: Data
) -> ItemRevision:
    item = UUID(params["id"])
    args = {"change": change, "item": item}
    draft = (
        await conn.execute(
            text("""
        SELECT revision,base_release,automatic FROM platform.change_draft
        WHERE change_id=:change AND stable_id=:item AND is_open
    """),
            args,
        )
    ).one_or_none()
    if draft and draft.automatic and params["withdraw"]:
        raise DomainError("state_conflict", "请在关联对象上调整停用信息。")
    revision = draft.revision if draft else None
    if params["expected"] != revision:
        raise DomainError("precondition_failed", revision=revision or 0)
    if params["withdraw"]:
        if not draft:
            raise DomainError("not_found")
        await conn.execute(
            text("""
            UPDATE platform.change_draft SET is_open=false,revision=revision+1
            WHERE change_id=:change AND stable_id=:item
        """),
            args,
        )
        return ItemRevision(item, draft.revision + 1)
    base = draft.base_release if draft else ctx.release
    published = await definition_graph(conn, base)
    if str(item) not in review_view(published, model_domains(ctx)).documents:
        raise DomainError("not_found")
    saved = await conn.scalar(
        text("""
        INSERT INTO platform.change_draft
            (change_id,stable_id,content_id,revision,base_release,is_removal)
        VALUES (:change,:item,:content,1,:base,true)
        ON CONFLICT (change_id,stable_id) DO UPDATE SET content_id=excluded.content_id,
            revision=change_draft.revision+1,is_open=true,automatic=false,is_removal=true,
            base_release=excluded.base_release
        RETURNING revision
    """),
        {**args, "content": UUID(published.content_ids[str(item)]), "base": base},
    )
    return ItemRevision(item, saved)


async def removals(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, meta: Data, domain: UUID | None
) -> list[Data]:
    rows = (
        await conn.execute(
            text("""
        SELECT d.stable_id,d.revision,c.body FROM platform.change_draft d
        JOIN platform.def_content c ON c.id=d.content_id
        WHERE d.change_id=:change AND d.is_open AND d.is_removal
          AND (CAST(:domain AS uuid) IS NULL OR c.domain_id=:domain)
          AND c.domain_id=ANY(CAST(:workspace AS uuid[]))
        ORDER BY d.stable_id
    """),
            {
                "change": change,
                "domain": domain,
                "workspace": list(access.permitted_domains(ctx, access.Operation.OPEN)),
            },
        )
    ).all()
    if not rows:
        return []
    graph = await workspace_graph(conn, ctx, change)
    visible = review_view(graph.overlay(r.body for r in rows), model_domains(ctx)).documents
    return [
        {**meta, "id": str(r.stable_id), "revision": r.revision, "remove": True}
        for r in rows
        if str(r.stable_id) in visible
    ]
