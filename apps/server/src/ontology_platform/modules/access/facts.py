"""同一条语句取得会话或指定成员的权限与代次，不跨请求缓存。"""

from datetime import timedelta
from uuid import UUID, uuid7

from sqlalchemy import Row, text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import DomainFacts, RequestContext
from ...infra.errors import DomainError
from ...infra.tracing import Trace, trace_id

_FACTS = """
    SELECT g.generation,m.id,m.name,m.is_admin,s.csrf_token,s.last_seen,
        (SELECT jsonb_agg(jsonb_build_array(d.id,d.name,d.is_public,d.owner_id=m.id,r.role)
                          ORDER BY d.is_public DESC,d.id)
         FROM platform.domain d LEFT JOIN platform.membership r
           ON r.domain_id=d.id AND r.member_id=m.id
         WHERE m.id IS NOT NULL AND (m.is_admin OR d.is_public OR d.owner_id=m.id OR r.role IS NOT NULL)
        ) AS domains,
        (SELECT jsonb_object_agg(x.domain_id,x.keys) FROM (
            SELECT g.domain_id,jsonb_agg(p.key) AS keys FROM platform.plant_grant g
            JOIN platform.plant p ON p.id=g.plant_id WHERE g.member_id=m.id GROUP BY g.domain_id
        ) x) AS plants,
        ARRAY(SELECT group_id FROM platform.member_group_member WHERE member_id=m.id) AS groups,
        (SELECT jsonb_agg(jsonb_build_array(s.domain_id,s.property_id))
            FROM platform.sensitive_release_set s JOIN platform.sensitive_release r USING(property_id)
            WHERE EXISTS (SELECT 1 FROM platform.membership x
                WHERE x.member_id=m.id AND x.domain_id=s.domain_id AND x.role=r.role)
            OR EXISTS (SELECT 1 FROM platform.member_group_member gm
                WHERE gm.member_id=m.id AND gm.group_id=r.group_id)
        ) AS released
    FROM platform.authz_generation g
    LEFT JOIN platform.web_session s ON s.digest=:digest AND s.expires_at>:now AND s.last_seen>:idle
    LEFT JOIN platform.member m ON m.status='active' AND m.id=
"""
_ONE = text(_FACTS + "coalesce(CAST(:member AS uuid),s.member_id)")
_MANY = text(_FACTS + "ANY(CAST(:members AS uuid[]))")


async def load(conn: AsyncConnection, ctx: RequestContext, member: UUID | None) -> int:
    now = ctx.clock()
    row = (
        await conn.execute(
            _ONE,
            {
                "digest": ctx.session_digest,
                "now": now,
                "idle": now - timedelta(minutes=30),
                "member": member,
            },
        )
    ).one()
    return _apply(ctx, row)


def _apply(ctx: RequestContext, row: Row[tuple[object, ...]]) -> int:
    """单人和批量核权用同一份事实，未激活或已停用的成员没有任何角色。"""
    ctx.actor, ctx.member_name, ctx.is_admin = row.id, row.name or "", bool(row.is_admin)
    ctx.csrf_token, ctx.last_seen = row.csrf_token, row.last_seen
    ctx.domains = {
        UUID(key): DomainFacts(name, public, owner, role)
        for key, name, public, owner, role in row.domains or ()
    }
    ctx.plants = {UUID(k): frozenset(v) for k, v in (row.plants or {}).items()}
    ctx.groups = frozenset(row.groups)
    ctx.released = frozenset((UUID(domain), UUID(prop)) for domain, prop in row.released or ())
    return int(row.generation)


async def active_admins(conn: AsyncConnection) -> set[UUID]:
    """需要管理员代审时，只返回当前在用的管理员标识。"""
    return set(
        await conn.scalars(
            text("SELECT id FROM platform.member WHERE status='active' AND is_admin")
        )
    )


async def domain_owners(conn: AsyncConnection, domains: set[UUID]) -> dict[UUID, UUID]:
    """为待办和到期提醒批量核对现任负责人。"""
    result = await conn.execute(
        text("SELECT id,owner_id FROM platform.domain WHERE id=ANY(CAST(:ids AS uuid[]))"),
        {"ids": sorted(domains)},
    )
    owners = {row.id: row.owner_id for row in result}
    if domains != owners.keys():
        raise DomainError("state_conflict", "责任域已变化，请重新检查。")
    return owners


async def review_contexts(
    conn: AsyncConnection, domains: set[UUID], previous: set[UUID], *, trace: Trace
) -> tuple[dict[UUID, UUID], dict[UUID, RequestContext]]:
    """一次取责任域的现任负责人，再按成员去重取在用负责人和原批准人的完整权限。"""
    owners = await domain_owners(conn, domains)
    return owners, await _contexts(conn, previous.union(owners.values()), trace)


async def role_contexts(
    conn: AsyncConnection, domain: UUID, roles: set[str], *, trace: Trace
) -> dict[UUID, RequestContext]:
    """仅列出有明确域角色的在用成员，供业务按各人的当前行范围筛选收件人。"""
    members = await conn.scalars(
        text("""SELECT member_id FROM platform.membership
                WHERE domain_id=:domain AND role=ANY(CAST(:roles AS text[]))"""),
        {"domain": domain, "roles": sorted(roles)},
    )
    return await _contexts(conn, set(members), trace)


async def _contexts(
    conn: AsyncConnection, members: set[UUID], trace: Trace
) -> dict[UUID, RequestContext]:
    if not members:
        return {}
    now = RequestContext(trace).clock()
    rows = await conn.execute(
        _MANY,
        {
            "digest": None,
            "now": now,
            "idle": now,
            "members": sorted(members),
        },
    )
    contexts: dict[UUID, RequestContext] = {}
    for row in rows:
        if row.id is not None:
            current = RequestContext(trace)
            current.authz_generation = _apply(current, row)
            contexts[row.id] = current
    return contexts


async def current_generation(conn: AsyncConnection) -> int:
    """在业务读取事务内核对请求所用授权，沿用清单无需加写锁。"""
    row = await conn.execute(text("SELECT generation FROM platform.authz_generation"))
    return int(row.scalar_one())


async def business_timezone(conn: AsyncConnection) -> str | None:
    """目录只需知道平台当前的业务时区，初始化尚未填写时保持为空。"""
    zone: str | None = await conn.scalar(
        text("SELECT business_timezone FROM platform.platform_settings")
    )
    return zone


async def read_access(conn: AsyncConnection, ctx: RequestContext) -> int:
    """通过浏览器会话查找在用成员。"""
    return await load(conn, ctx, None)


async def member_name(conn: AsyncConnection, actor: UUID) -> str:
    """读取历史操作人的显示名，包括已经停用的成员。"""
    return str(
        await conn.scalar(text("SELECT name FROM platform.member WHERE id=:id"), {"id": actor})
        or ""
    )


async def member_context(
    conn: AsyncConnection, member: UUID, *, trace: Trace | None = None
) -> RequestContext:
    """在调用方事务里重读目标成员，停用时返回没有任何权限的上下文。"""
    ctx = RequestContext(trace or Trace(str(uuid7()), trace_id("")))
    ctx.authz_generation = await load(conn, ctx, member)
    return ctx


async def domain_owner(conn: AsyncConnection, domain: UUID, *, lock: bool = False) -> UUID:
    """审批事务传 lock=True，保持共享锁直至责任域核对与审批共同提交。"""
    query = "SELECT owner_id FROM platform.domain WHERE id=:domain"
    owner: UUID | None = await conn.scalar(
        text(query + (" FOR SHARE" if lock else "")), {"domain": domain}
    )
    if owner is None:
        raise DomainError("not_found")
    return owner
