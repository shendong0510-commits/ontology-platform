"""为改动单批量核对作者，转交只提供调用人已经能辨认的在用成员。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .directory import web_only
from .policy import Operation, ResourceRef, can

# 与域内编辑权一致。批量判断不为每个候选逐个加载全部权限和数据范围。
_ELIGIBLE = "m.status='active' AND (m.is_admin OR d.owner_id=m.id OR r.role='modeler')"


@dataclass(frozen=True)
class Author:
    name: str
    eligible: bool


async def authors(
    conn: AsyncConnection, pairs: set[tuple[UUID, UUID]]
) -> dict[tuple[UUID, UUID], Author]:
    """按（作者、域）读取一页单据涉及的人，已停用的作者仍保留姓名。"""
    if not pairs:
        return {}
    members, domains = zip(*pairs)
    rows = await conn.execute(
        text(f"""
        SELECT m.id,d.id AS domain_id,m.name,coalesce({_ELIGIBLE},false) AS eligible
        FROM unnest(CAST(:members AS uuid[]),CAST(:domains AS uuid[])) AS p(member_id,domain_id)
        JOIN platform.member m ON m.id=p.member_id
        JOIN platform.domain d ON d.id=p.domain_id
        LEFT JOIN platform.membership r ON r.domain_id=d.id AND r.member_id=m.id
        """),
        {"members": list(members), "domains": list(domains)},
    )
    return {(row.id, row.domain_id): Author(row.name, row.eligible) for row in rows}


async def eligible_editors(
    conn: AsyncConnection,
    ctx: RequestContext,
    domains: tuple[UUID, ...],
    author: UUID,
    *,
    member: UUID | None = None,
    q: str = "",
    after: UUID | None = None,
    limit: int = 1,
) -> list[Data]:
    """调用方先核对转交权。列表和指定接手人共用同一可见范围，搜索也只查可见邮箱。"""
    web_only(ctx)
    if "\x00" in q:
        raise DomainError("invalid_input")
    if not domains or not all(can(ctx, Operation.EDIT, ResourceRef(d)) for d in domains):
        return []
    directory = ctx.is_admin or any(d.owner for d in ctx.domains.values())
    rows = await conn.scalars(
        text(f"""
        SELECT to_jsonb(x) FROM (
            SELECT m.id,m.name,
                CASE WHEN :directory OR bool_or(r.member_id IS NOT NULL) THEN m.email END AS email
            FROM unnest(CAST(:domains AS uuid[])) AS scope(id)
            JOIN platform.domain d ON d.id=scope.id CROSS JOIN platform.member m
            LEFT JOIN platform.membership r ON r.member_id=m.id AND r.domain_id=d.id
            WHERE m.id<>:author AND m.status='active'
              AND (CAST(:member AS uuid) IS NULL OR m.id=:member)
              AND (CAST(:after AS uuid) IS NULL OR m.id>:after)
            GROUP BY m.id
            HAVING count(*)=:count AND bool_and(coalesce({_ELIGIBLE},false))
              AND (:directory OR bool_or(d.owner_id=m.id OR r.member_id IS NOT NULL))
        ) x
        WHERE strpos(lower(x.name||' '||coalesce(x.email,'')),lower(:q))>0
        ORDER BY x.id LIMIT :limit
        """),
        {
            "domains": list(domains),
            "count": len(domains),
            "author": author,
            "directory": directory,
            "member": member,
            "after": after,
            "q": q,
            "limit": limit,
        },
    )
    return list(rows)
