"""登录、首位管理员和应急授权共享同一套身份绑定与串行化规则。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import audit
from ...infra.config import IdentitySettings
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from .oidc import Identity


@dataclass(frozen=True)
class Binding:
    member: UUID
    identity: UUID
    status: str


async def lock_generation_shared(conn: AsyncConnection) -> int:
    """写业务记录时先锁定发布，再持有此锁到事务结束。"""
    row = await conn.execute(text("SELECT generation FROM platform.authz_generation FOR SHARE"))
    return int(row.scalar_one())


async def lock_generation(conn: AsyncConnection) -> int:
    """变更授权时先串行，等待后在新的语句快照里复核权限。"""
    row = await conn.execute(text("SELECT generation FROM platform.authz_generation FOR UPDATE"))
    return int(row.scalar_one())


async def bump_generation(conn: AsyncConnection, reason: str) -> int:
    """调用方在同一事务记录变更原因并递增代次。"""
    if not reason:
        raise ValueError("需说明授权变更原因")
    row = await conn.execute(
        text("UPDATE platform.authz_generation SET generation=generation+1 RETURNING generation")
    )
    return int(row.scalar_one())


async def find(conn: AsyncConnection, user: Identity) -> Binding | None:
    """只用签发方与主体标识查找，姓名和邮箱不参与匹配。"""
    row = (
        await conn.execute(
            text("""
        SELECT m.id, i.id AS identity_id, m.status FROM platform.identity i
        JOIN platform.member m ON m.id=i.member_id
        WHERE i.issuer=:issuer AND i.subject=:subject
    """),
            {"issuer": user.issuer, "subject": user.subject},
        )
    ).first()
    return Binding(row.id, row.identity_id, row.status) if row else None


async def create(conn: AsyncConnection, user: Identity, source: str) -> Binding:
    """只有初始化和应急命令可以直接创建在用管理员。"""
    status = "pending" if source == "login" else "active"
    member = await conn.scalar(
        text("""
        INSERT INTO platform.member(name,email,status,is_admin)
        VALUES (:name,:email,:status,:admin) RETURNING id
    """),
        {"name": user.name, "email": user.email, "status": status, "admin": status == "active"},
    )
    identity = await conn.scalar(
        text("""
        INSERT INTO platform.identity(member_id,issuer,subject,source)
        VALUES (:member,:issuer,:subject,:source) RETURNING id
    """),
        {"member": member, "issuer": user.issuer, "subject": user.subject, "source": source},
    )
    return Binding(member, identity, status)


async def initialized(conn: AsyncConnection) -> bool:
    """先持有授权代次锁，再检查初始化状态，登录和应急授权遵守相同的锁顺序。"""
    return bool(
        (
            await conn.execute(text("SELECT initialized FROM platform.bootstrap_state FOR UPDATE"))
        ).scalar_one()
    )


async def initialize(conn: AsyncConnection, ctx: RequestContext, member: UUID) -> None:
    """调用方持有初始化行锁，普通工作分组和公共分组只随首次初始化创建。"""
    await conn.execute(
        text("""
        INSERT INTO platform.domain(name,owner_id,is_public)
        VALUES ('公共分组',:member,true),('默认分组',:member,false)
    """),
        {"member": member},
    )
    await conn.execute(
        text("""
        UPDATE platform.platform_settings SET product_name='Ontology Platform',
        business_timezone=NULL, agent_url=NULL, revision=revision+1
    """)
    )
    await conn.execute(
        text("""
        UPDATE platform.bootstrap_state SET initialized=true,initialized_at=:now,initialized_by=:member
    """),
        {"now": ctx.clock(), "member": member},
    )
    await audit.append(
        conn,
        ctx,
        operation="platform.initialize",
        object_ref=str(member),
        decision="allow",
        reason="bootstrap",
    )


async def bind_login(
    conn: AsyncConnection, ctx: RequestContext, config: IdentitySettings, user: Identity
) -> Binding:
    """首次登录在锁内重新查身份，避免并发回调创建两份成员。"""
    ctx.authz_generation = await lock_generation(conn)
    binding = await find(conn, user)
    configured = (user.issuer, user.subject) == (config.bootstrap_issuer, config.bootstrap_subject)
    if (
        configured
        and (binding is None or binding.status == "pending")
        and not await initialized(conn)
    ):
        if binding is None:
            binding = await create(conn, user, "bootstrap")
        else:
            await conn.execute(
                text("""UPDATE platform.member SET status='active',is_admin=true,
                     revision=revision+1 WHERE id=:member"""),
                {"member": binding.member},
            )
            await conn.execute(
                text("UPDATE platform.identity SET source='bootstrap' WHERE id=:identity"),
                {"identity": binding.identity},
            )
            binding = Binding(binding.member, binding.identity, "active")
        ctx.actor = binding.member
        await initialize(conn, ctx, binding.member)
        ctx.authz_generation = await bump_generation(conn, "platform.initialize")
    elif binding is None:
        binding = await create(conn, user, "login")
        ctx.actor = binding.member
        await audit.append(
            conn,
            ctx,
            operation="member.pending",
            object_ref=str(binding.member),
            decision="allow",
            reason="first_login",
        )
        ctx.authz_generation = await bump_generation(conn, "identity.bind")
    ctx.actor = binding.member
    await conn.execute(
        text("""
        UPDATE platform.member SET first_login=coalesce(first_login,:now),last_login=:now,
          revision=revision+CASE WHEN (name,email) IS DISTINCT FROM (:name,:email) THEN 1 ELSE 0 END,
          name=:name,email=:email WHERE id=:member
    """),
        {"now": ctx.clock(), "member": binding.member, "name": user.name, "email": user.email},
    )
    await audit.append(
        conn,
        ctx,
        operation="auth.login",
        object_ref=str(binding.identity),
        decision="allow" if binding.status == "active" else "deny",
        reason=binding.status,
    )
    return binding


async def grant_admin(
    conn: AsyncConnection, ctx: RequestContext, issuer: str, subject: str
) -> UUID:
    """由服务器命令调用，不授予当前网页会话代行应急操作的能力。"""
    if not issuer.strip() or not subject.strip():
        raise ValueError("签发方和主体标识不能为空")
    ctx.authz_generation = await lock_generation(conn)
    if not await initialized(conn):
        raise DomainError("state_conflict", "平台尚未初始化，请先打开本机工作台。")
    user = Identity(issuer, subject, subject, None)
    binding = await find(conn, user)
    if binding:
        await conn.execute(
            text("""
            UPDATE platform.member SET status='active',is_admin=true,revision=revision+1
            WHERE id=:member
        """),
            {"member": binding.member},
        )
    else:
        binding = await create(conn, user, "cli")
    await audit.append(
        conn,
        ctx,
        operation="admin.grant",
        system_actor="system:cli",
        object_ref=str(binding.member),
        decision="allow",
        reason="emergency",
    )
    ctx.authz_generation = await bump_generation(conn, "admin.grant")
    return binding.member
