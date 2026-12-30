"""工作台会话、权限快照和初次打开时的本机身份。"""

import hashlib
import secrets
from datetime import timedelta
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...generated.models import (
    Initialization,
    PlatformSettings,
    Role,
    SessionDomain,
    SessionMember,
    SessionResponse,
)
from ...infra import audit
from ...infra.config import LOCAL_ISSUER, LocalWorkspace
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from . import identity
from .directory import DOMAIN_APPEARANCE
from .facts import read_access
from .oidc import Identity
from .policy import Operation, ResourceRef, can


def digest(value: str, workspace: UUID | None = None) -> bytes:
    """本机直达会话单独绑定配置的主体，停用直达或切换主体后旧凭证不能复用。"""
    prefix = b"\xff" + workspace.bytes if workspace else b""
    return hashlib.sha256(prefix + value.encode()).digest()


async def touch(engine: AsyncEngine, ctx: RequestContext) -> None:
    """活动时间只在跨过一分钟时更新，并发请求不能把新时间写回旧值。"""
    now = ctx.clock()
    cutoff = now - timedelta(minutes=1)
    if ctx.last_seen and ctx.last_seen <= cutoff:
        async with engine.begin() as conn:
            await conn.execute(
                text("""
                UPDATE platform.web_session SET last_seen=:now
                WHERE digest=:digest AND last_seen<=:cutoff AND expires_at>:now
            """),
                {"digest": ctx.session_digest, "now": now, "cutoff": cutoff},
            )


async def session(engine: AsyncEngine, ctx: RequestContext) -> SessionResponse:
    """只给有效的网页会话返回防跨站令牌。"""
    if not ctx.actor or not ctx.csrf_token:
        raise DomainError("unauthenticated")
    async with engine.connect() as conn:
        row = (
            await conn.execute(
                text(f"""
            SELECT s.*, EXISTS(SELECT 1 FROM platform.domain WHERE NOT is_public) AS domains,
                (SELECT jsonb_object_agg(d.id,{DOMAIN_APPEARANCE})
                 FROM platform.domain d WHERE d.id=ANY(CAST(:visible AS uuid[]))) AS appearances,
                EXISTS(SELECT 1 FROM platform.plant) AS plants,
                EXISTS(SELECT 1 FROM platform.member m WHERE m.status='active'
                    AND m.id<>b.initialized_by) AS members
            FROM platform.platform_settings s CROSS JOIN platform.bootstrap_state b
        """),
                {"visible": list(ctx.domains)},
            )
        ).one()
    result = SessionResponse(
        member=SessionMember(id=ctx.actor, name=ctx.member_name, isAdmin=ctx.is_admin),
        authzGeneration=ctx.authz_generation,
        csrfToken=ctx.csrf_token,
        domains=[
            SessionDomain(
                id=key,
                name=domain.name,
                isPublic=domain.public,
                isOwner=domain.owner,
                role=Role(domain.role) if domain.role else None,
                operations=[op.value for op in Operation if can(ctx, op, ResourceRef(key))],
                **row.appearances.get(str(key), {}),
            )
            for key, domain in ctx.domains.items()
        ],
        settings=PlatformSettings(
            productName=row.product_name,
            businessTimezone=row.business_timezone,
            agentUrl=row.agent_url,
        ),
    )
    if ctx.is_admin:
        result.initialization = Initialization(
            settings=bool(row.business_timezone and row.product_name),
            domains=row.domains,
            plants=row.plants,
            members=row.members,
        )
    return result


async def _start_session(
    conn: AsyncConnection,
    ctx: RequestContext,
    member: UUID,
    identity: UUID,
    workspace: UUID | None = None,
) -> str:
    token = ("local." if workspace else "") + secrets.token_urlsafe(32)
    now = ctx.clock()
    await conn.execute(
        text("""
        INSERT INTO platform.web_session(
            digest,member_id,identity_id,csrf_token,created_at,last_seen,expires_at)
        VALUES (:digest,:member,:identity,:csrf,:now,:now,:end)
    """),
        {
            "digest": digest(token, workspace),
            "member": member,
            "identity": identity,
            "csrf": secrets.token_urlsafe(32),
            "now": now,
            "end": now + timedelta(hours=8),
        },
    )
    return token


async def start_local_workspace(
    engine: AsyncEngine, workspace: LocalWorkspace, ctx: RequestContext
) -> str:
    """空库只初始化一次。已有平台只复用配置绑定的在用成员，不改资料或角色。"""
    user = Identity(LOCAL_ISSUER, str(workspace.subject), "本机工作台", None)
    async with engine.begin() as conn:
        ctx.authz_generation = await identity.lock_generation(conn)
        binding = await identity.find(conn, user)
        if not binding and workspace.initialize and not await identity.initialized(conn):
            binding = await identity.create(conn, user, "bootstrap")
            ctx.actor = binding.member
            await identity.initialize(conn, ctx, binding.member)
            ctx.authz_generation = await identity.bump_generation(conn, "platform.initialize")
        active = binding is not None and binding.status == "active"
        ctx.actor = binding.member if binding else None
        await audit.append(
            conn,
            ctx,
            operation="workspace.open",
            object_ref=str(binding.identity) if binding else "local_workspace",
            decision="allow" if active else "deny",
            reason="local_workspace",
        )
        if active and binding:
            await conn.execute(
                text("""UPDATE platform.member
                SET first_login=coalesce(first_login,:now),last_login=:now WHERE id=:member"""),
                {"member": binding.member, "now": ctx.clock()},
            )
            token = await _start_session(
                conn, ctx, binding.member, binding.identity, workspace.subject
            )
            ctx.session_digest = digest(token, workspace.subject)
            ctx.authz_generation = await read_access(conn, ctx)
            return token
    raise DomainError("forbidden", "工作台成员未启用，请核对本机工作台配置。")
