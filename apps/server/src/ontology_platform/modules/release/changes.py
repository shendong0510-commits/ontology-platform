"""改动单的读取和操作资格。打开一张单只读取这张单，不写入成员或会话偏好。"""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from .review_queue import pending_counts, review_reader, review_snapshot

OPEN_STATUSES = {"draft", "in_review", "approved", "rejected"}


@dataclass(frozen=True)
class DraftContext:
    """单据修订与基线随该次读取固定，不能当作单项的修订号。"""

    id: UUID
    main_domain_id: UUID
    item_domains: list[UUID]
    author_id: UUID
    status: str
    base_release: int
    revision: int
    title: str
    description: str
    created_at: datetime
    updated_at: datetime
    latest_submission: int | None = None
    published_release: int | None = None
    rollback_of: int | None = None
    merge_batch_id: UUID | None = None
    item_count: int | None = None

    @property
    def required_domains(self) -> tuple[UUID, ...]:
        """空单按开单域核对资格，有了草稿项后只看各项所属域。"""
        return tuple(self.item_domains) or (self.main_domain_id,)

    def eligible(self, ctx: RequestContext) -> bool:
        """逐域判断当前成员是否仍能承担这张单。"""
        return all(
            access.can(ctx, access.Operation.EDIT, access.ResourceRef(d))
            for d in self.required_domains
        )

    def can_edit(self, ctx: RequestContext) -> bool:
        return self.status == "draft" and self.author_id == ctx.actor and self.eligible(ctx)

    def visible(self, ctx: RequestContext) -> bool:
        """空单没有涉及的定义，主域相同本身不授予其他建模者读取权。"""
        return ctx.is_admin or (
            (self.author_id == ctx.actor or bool(self.item_domains))
            and any(
                access.can(ctx, access.Operation.OPEN, access.ResourceRef(d))
                for d in self.required_domains
            )
        )

    def require_draft(self) -> None:
        if self.status != "draft":
            if self.status in OPEN_STATUSES:
                raise DomainError("state_conflict", "改动单已送审，请重开后再修改。")
            raise DomainError("state_conflict", "改动单已关闭，请选择其他草稿或新建改动单。")

    def require_open(self) -> None:
        """已关闭的单不能重开、转交或再次放弃。"""
        if self.status not in OPEN_STATUSES:
            raise DomainError("state_conflict", "改动单已关闭。")

    def present(self, ctx: RequestContext, authors: dict[tuple[UUID, UUID], access.Author]) -> Data:
        """按当前成员给出操作入口，不把管理员的转交权当作编辑权。"""
        facts = [authors[self.author_id, d] for d in self.required_domains]
        operations = []
        if self.can_edit(ctx):
            operations = ["edit", "transfer", "abandon"]
            if self.merge_batch_id or self.base_release < ctx.release:
                operations.append("rebase")
            elif self.item_domains and self.base_release == ctx.release:
                operations.extend(["check", "submit"])
        elif self.status in OPEN_STATUSES and self.author_id == ctx.actor and self.eligible(ctx):
            operations = ["reopen", "transfer", "abandon"]
        elif self.status in OPEN_STATUSES and ctx.is_admin and not all(a.eligible for a in facts):
            operations = ["transfer"]
        if (
            self.status == "approved"
            and all(a.eligible for a in facts)
            and access.can(ctx, access.Operation.PUBLISH, access.ResourceRef(self.main_domain_id))
        ):
            operations.append("publish")
        visible_domains = [
            str(d)
            for d in self.item_domains
            if access.can(ctx, access.Operation.OPEN, access.ResourceRef(d))
        ]
        return {
            "id": str(self.id),
            "mainDomainId": str(self.main_domain_id),
            "authorId": str(self.author_id),
            "authorName": facts[0].name,
            "status": self.status,
            "baseRelease": self.base_release,
            "revision": self.revision,
            "title": self.title,
            "description": self.description,
            "createdAt": self.created_at.isoformat(),
            "updatedAt": self.updated_at.isoformat(),
            "operations": operations,
            **({"itemDomainIds": visible_domains} if self.status in OPEN_STATUSES else {}),
            **(
                {"itemCount": self.item_count}
                if self.item_count is not None
                and self.status in OPEN_STATUSES
                and all(
                    access.can(ctx, access.Operation.OPEN, access.ResourceRef(d))
                    for d in self.required_domains
                )
                else {}
            ),
            **({"rollbackOf": self.rollback_of} if self.rollback_of else {}),
            **(
                {"mergeBatchId": str(self.merge_batch_id)}
                if self.merge_batch_id and self.can_edit(ctx)
                else {}
            ),
            **({"latestSubmission": self.latest_submission} if self.latest_submission else {}),
            **({"publishedRelease": self.published_release} if self.published_release else {}),
        }


_FIELDS = """
    SELECT id,main_domain_id,item_domains,author_id,status,base_release,revision,
           title,description,created_at,updated_at,published_release,rollback_of,
           (SELECT id FROM platform.merge_batch WHERE change_id=change_set.id
             AND status='pending') AS merge_batch_id,
           (SELECT max(version) FROM platform.change_submission WHERE change_id=change_set.id)
               AS latest_submission
"""
# 列表与详情在同一快照下读取单据和数量。写入加锁及权限检查不计算数量。
_READ_COLUMNS = (
    _FIELDS
    + """
    ,(SELECT count(*) FROM platform.change_draft
      WHERE change_id=change_set.id AND is_open) AS item_count
    FROM platform.change_set
"""
)
_COLUMNS = _FIELDS + " FROM platform.change_set"


async def load(
    conn: AsyncConnection, change_id: UUID, *, lock: bool = False, count_items: bool = False
) -> DraftContext | None:
    """仅供本模块使用，调用方还需按读或写的规则核对权限。"""
    if lock:
        # 等锁后再查批次和送审版，否则相关子查询可能仍看到等锁前的状态。
        await conn.execute(
            text("SELECT id FROM platform.change_set WHERE id=:id FOR UPDATE"), {"id": change_id}
        )
    query = (_READ_COLUMNS if count_items else _COLUMNS) + " WHERE id=:id"
    row = (await conn.execute(text(query), {"id": change_id})).mappings().first()
    return DraftContext(**row) if row else None


async def read_context(
    conn: AsyncConnection, ctx: RequestContext, change_id: UUID
) -> DraftContext | None:
    """在调用方的读取事务内恢复可见上下文。写操作需在锁内重取，不能复用此结果。"""
    if not ctx.actor or not ctx.csrf_token or ctx.application:
        return None
    change = await load(conn, change_id)
    return change if change and change.visible(ctx) else None


async def can_read_change(conn: AsyncConnection, ctx: RequestContext, change_id: UUID) -> bool:
    """供本体模块核对整单可见性，单项仍由本体模块裁剪。"""
    return await read_context(conn, ctx, change_id) is not None


async def get_change(engine: AsyncEngine, ctx: RequestContext, change_id: UUID) -> Data:
    """每次恢复都重新读取作者和状态，未获准的访问与不存在的单返回相同结果。"""
    access.web_only(ctx)
    async with engine.connect() as conn:
        change = await load(conn, change_id, count_items=True)
        if not change or not change.visible(ctx):
            raise DomainError("not_found")
        pairs = {(change.author_id, d) for d in change.required_domains}
        return change.present(ctx, await access.authors(conn, pairs))


_VISIBLE = """
    (:admin OR item_domains && CAST(:domains AS uuid[])
        OR (author_id=:author AND cardinality(item_domains)=0
            AND main_domain_id=ANY(CAST(:domains AS uuid[]))))
    AND (NOT is_working OR cardinality(item_domains)>0)
"""


def list_scope(ctx: RequestContext) -> Data:
    """待审列表与总览都按实际涉及域判断，主域只用于空单和发布责任。"""
    domains = list(access.permitted_domains(ctx, access.Operation.OPEN))
    if not domains:
        raise DomainError("forbidden")
    return {"domains": domains, "author": ctx.actor, "admin": ctx.is_admin}


def review_domains(ctx: RequestContext, modified: set[UUID]) -> frozenset[UUID]:
    """可引用已发布端点，查看实际改动及其审批证据还需该分组的工作权限。"""
    readable = access.permitted_domains(ctx, access.Operation.READ_MODEL)
    return readable - (modified - access.permitted_domains(ctx, access.Operation.OPEN))


async def change_summary(engine: AsyncEngine, ctx: RequestContext) -> Data:
    """本人工作、当前可处理的审批和负责发布的单分别计数。"""
    async with review_snapshot(engine, ctx) as (conn, current):
        scope = list_scope(current)
        publish = [
            key
            for key in current.domains
            if access.can(current, access.Operation.PUBLISH, access.ResourceRef(key))
        ]
        row = (
            await conn.execute(
                text(
                    """
            SELECT count(*) FILTER (WHERE author_id=:author AND status='draft') AS drafts,
                   count(*) FILTER (WHERE author_id=:author AND status='in_review') AS reviewing,
                   count(*) FILTER (WHERE author_id=:author AND status='rejected') AS rejected,
                   count(*) FILTER (WHERE status='approved'
                     AND main_domain_id=ANY(CAST(:publish AS uuid[]))) AS approved
            FROM platform.change_set WHERE """
                    + _VISIBLE
                    + """
              AND (author_id=:author OR status='approved')
        """
                ),
                {**scope, "publish": publish},
            )
        ).one()
        pending = await pending_counts(conn, current)
        return {
            "drafts": row.drafts,
            "inReview": row.reviewing,
            "rejected": row.rejected,
            "approvedForRelease": row.approved,
            "pendingTasks": pending.total(),
            "pendingChanges": len(pending),
        }


async def list_changes(
    engine: AsyncEngine,
    ctx: RequestContext,
    keys: CursorKeys,
    *,
    mine: bool,
    awaiting_me: bool = False,
    status: str | None,
    domain: UUID | None,
    q: str,
    size: int | None,
    cursor: str | None,
) -> Data:
    """先按权限和筛选条件取一页，再批量查作者。更新时间相同按稳定标识续读。"""
    access.web_only(ctx)
    async with engine.connect() as conn:
        if awaiting_me:
            ctx = await review_reader(conn, ctx)
        scope = list_scope(ctx)
        if "\x00" in q:
            raise DomainError("invalid_input")
        binding = Cursor(
            ctx,
            keys,
            {
                "list": "changes",
                "mine": mine,
                "awaitingMe": awaiting_me,
                "status": status,
                "domain": str(domain),
                "q": q,
            },
        )
        after, last = await binding.read(cursor) if cursor is not None else (None, None)
        args = {
            **scope,
            "mine": mine,
            "domain": domain,
            "status": status,
            "q": q,
            "after": datetime.fromisoformat(after) if after else None,
            "last": UUID(last) if last else None,
            "limit": page_size(size) + 1,
        }
        if awaiting_me:
            pending = await pending_counts(conn, ctx)
            if not pending:
                return {"items": []}
            args["pending"] = list(pending)
        result = await conn.execute(
            text(
                _READ_COLUMNS
                + " WHERE "
                + _VISIBLE
                + (
                    " AND id=ANY(CAST(:pending AS uuid[])) AND status='in_review'"
                    if awaiting_me
                    else ""
                )
                + """
              AND (NOT :mine OR author_id=:author)
              AND (CAST(:domain AS uuid) IS NULL OR main_domain_id=:domain)
              AND (CAST(:status AS text) IS NULL OR status=:status)
              AND strpos(lower(title),lower(:q))>0
              AND (CAST(:after AS timestamptz) IS NULL OR (updated_at,id)<(:after,:last))
            ORDER BY updated_at DESC,id DESC LIMIT :limit
            """
            ),
            args,
        )
        changes = [DraftContext(**row) for row in result.mappings()]
        pairs = {(c.author_id, d) for c in changes for d in c.required_domains}
        authors = await access.authors(conn, pairs)
    rows = [c.present(ctx, authors) for c in changes]
    return binding.page(rows, size, ["updatedAt", "id"])


async def require_author(
    conn: AsyncConnection, ctx: RequestContext, change: DraftContext, *, transfer: bool = False
) -> None:
    """转交时仅在原作者停用或失去资格的情况下允许管理员接手处理。"""
    ref = access.ResourceRef(change.main_domain_id, change.id)
    if ctx.actor == change.author_id:
        if not change.eligible(ctx):
            raise access.Denied(
                access.Operation.OPEN, ref, access.Decision(False, "author_ineligible")
            )
        return
    if transfer and ctx.is_admin:
        author = await access.member_context(conn, change.author_id, trace=ctx.trace)
        if not change.eligible(author):
            return
    raise access.Denied(access.Operation.EDIT, ref, access.Decision(False, "not_author"))


async def transfer_candidates(
    engine: AsyncEngine,
    ctx: RequestContext,
    keys: CursorKeys,
    change_id: UUID,
    *,
    q: str,
    size: int | None,
    cursor: str | None,
) -> Data:
    """按单据修订签发游标，换单或转交后不能沿用之前的候选列表。"""
    access.web_only(ctx)
    async with engine.connect() as conn:
        change = await read_context(conn, ctx, change_id)
        if not change:
            raise DomainError("not_found")
        await require_author(conn, ctx, change, transfer=True)
        change.require_open()
        binding = Cursor(
            ctx, keys, {"transfer": str(change_id), "revision": change.revision, "q": q}
        )
        after = UUID((await binding.read(cursor))[0]) if cursor is not None else None
        rows = await access.eligible_editors(
            conn,
            ctx,
            change.required_domains,
            change.author_id,
            q=q,
            after=after,
            limit=page_size(size) + 1,
        )
    return binding.page(rows, size, ["id"])
