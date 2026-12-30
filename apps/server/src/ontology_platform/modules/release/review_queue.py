"""待办、列表和计数使用与审批相同的当前处理人和可见性判定。"""

from collections import Counter
from collections.abc import AsyncGenerator, AsyncIterator, Collection
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, replace
from uuid import UUID

from sqlalchemy import RowMapping, text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from ..ontology import api as ontology


@dataclass(frozen=True)
class Reviewer:
    """负责人和可见范围只在当前事务中有效。不能读完整任务或自提时转给其他管理员。"""

    owner: UUID | None
    readable: frozenset[UUID]

    @classmethod
    def from_context(cls, ctx: RequestContext | None) -> Reviewer:
        # 审批涉及尚未发布的模型。只获准引用已发布模型时仍按原规则交管理员代审。
        if not ctx:
            return cls(None, frozenset())
        return cls(ctx.actor, access.permitted_domains(ctx, access.Operation.OPEN))

    def assigned(self, submitter: UUID, required: Collection[UUID]) -> UUID | None:
        """返回独占处理权的负责人。空值表示需要管理员。"""
        if self.owner == submitter or not self.readable.issuperset(required):
            return None
        return self.owner

    def accepts(
        self, submitter: UUID, required: Collection[UUID], actor: RequestContext | None
    ) -> bool:
        if actor is None or not actor.actor or actor.actor == submitter:
            return False
        selected = self.assigned(submitter, required)
        return actor.actor == selected if selected else actor.is_admin


async def reviewers(
    conn: AsyncConnection, ctx: RequestContext, domains: set[UUID], previous: set[UUID]
) -> tuple[dict[UUID, Reviewer], dict[UUID, RequestContext]]:
    """一批任务只查一次责任域与一批在用成员。同一个人负责多域时复用一次模型权限计算。"""
    owners, actors = await access.review_contexts(conn, domains, previous, trace=ctx.trace)
    people = {key: Reviewer.from_context(actors.get(key)) for key in set(owners.values())}
    return {domain: people[owner] for domain, owner in owners.items()}, actors


async def review_reader(conn: AsyncConnection, ctx: RequestContext) -> RequestContext:
    """权限代次、当前负责人和任务来自同一个只读快照，不复用前次查看时的角色。"""
    await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
    current = replace(ctx)
    current.authz_generation = await access.read_access(conn, current)
    if current.actor != ctx.actor:
        raise DomainError("unauthenticated")
    access.web_only(current)
    return current


@asynccontextmanager
async def review_snapshot(
    engine: AsyncEngine,
    ctx: RequestContext,
) -> AsyncIterator[tuple[AsyncConnection, RequestContext]]:
    access.web_only(ctx)
    async with engine.begin() as conn:
        yield conn, await review_reader(conn, ctx)


async def pending_rows(
    conn: AsyncConnection,
    current: RequestContext,
    after: UUID | None = None,
    *,
    counts: bool = False,
) -> AsyncGenerator[RowMapping]:
    """按待审索引流式读取，普通负责人只查自己负责的域，管理员批量查代审资格。"""
    if current.is_admin:
        domains = set(
            await conn.scalars(
                text("SELECT DISTINCT domain_id FROM platform.approval_task WHERE status='pending'")
            )
        )
        routes, _ = await reviewers(conn, current, domains, set())
    else:
        own = Reviewer.from_context(current)
        routes = {key: own for key, facts in current.domains.items() if facts.owner}
    if not routes:
        return
    if counts:
        columns = "count(*) AS total"
        order = "GROUP BY t.change_id, t.domain_id, s.submitted_by, i.read_domains"
    else:
        columns = (
            "t.id,t.version,t.stable_id,c.title,s.submitted_at,s.base_release,i.kind,i.content_id"
        )
        order = "ORDER BY t.id"
    query = text(f"""
        SELECT t.change_id,t.domain_id,s.submitted_by,i.read_domains,{columns}
        FROM platform.approval_task t
        JOIN platform.change_submission s USING (change_id,version)
        JOIN platform.change_submission_item i USING (change_id,version,stable_id)
        JOIN platform.change_set c ON c.id=t.change_id
        WHERE t.status='pending' AND c.status='in_review' AND c.revision=s.revision
            AND t.domain_id=ANY(CAST(:domains AS uuid[]))
            AND (CAST(:after AS uuid) IS NULL OR t.id>:after)
        {order}
    """)
    async with conn.stream(query, {"domains": list(routes), "after": after}) as stream:
        async for row in stream.mappings():
            route = routes[row["domain_id"]]
            if route.accepts(row["submitted_by"], row["read_domains"], current):
                yield row


async def pending_counts(conn: AsyncConnection, current: RequestContext) -> Counter[UUID]:
    """同一张单可以有多个独立的责任域。每个可处理任务只计一次。"""
    counts: Counter[UUID] = Counter()
    async for row in pending_rows(conn, current, counts=True):
        counts[row["change_id"]] += row["total"]
    return counts


async def pending_reviews(
    engine: AsyncEngine,
    ctx: RequestContext,
    keys: CursorKeys,
    *,
    size: int | None = None,
    cursor: str | None = None,
) -> Data:
    """不可见项不占分页位置，也不进入游标。"""
    async with review_snapshot(engine, ctx) as (conn, current):
        binding = Cursor(current, keys, {"list": "pending-reviews"})
        after = UUID((await binding.read(cursor))[0]) if cursor else None
        limit = page_size(size)
        page: list[RowMapping] = []
        async with aclosing(pending_rows(conn, current, after)) as rows:
            async for row in rows:
                page.append(row)
                if len(page) > limit:
                    break
        names = await ontology.review_names(
            conn, {row["content_id"] for row in page if row["content_id"]}
        )
        removed = await ontology.removal_names(
            conn, {(row["stable_id"], row["base_release"]) for row in page if not row["content_id"]}
        )
        result = [
            {
                "id": str(row["id"]),
                "changeId": str(row["change_id"]),
                "title": row["title"],
                "version": row["version"],
                "stableId": str(row["stable_id"]),
                "name": names[row["content_id"]]
                if row["content_id"]
                else removed[row["stable_id"], row["base_release"]],
                "kind": row["kind"],
                "domainId": str(row["domain_id"]),
                "domainName": current.domains[row["domain_id"]].name,
                "submittedAt": row["submitted_at"].isoformat(),
            }
            for row in page
        ]
        return binding.page(result, size, ["id"])
