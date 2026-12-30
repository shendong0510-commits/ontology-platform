"""成员状态和身份只由管理员维护，修改后必须仍能通过至少一个身份管理平台。"""

import re
from datetime import timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import audit
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from .changes import Change, Command, check_revision, required
from .identity import bump_generation, lock_generation
from .policy import Operation


async def create_member(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
    """管理员只建立平台名册条目，后续分别绑定外部身份、分配分组角色。"""
    name = required(p["name"], "name")
    email = p.get("email")
    if "email" in p:
        if not isinstance(email, str) or not re.fullmatch(
            r"[^@\s\x00]+@[^@\s\x00]+", email.strip()
        ):
            raise DomainError(
                "invalid_input", fields=[field_error(["email"], "请填写有效的邮箱地址。")]
            )
        email = email.strip()
    row = (
        await conn.execute(
            text("""INSERT INTO platform.member(name,email,status,is_admin)
                    VALUES (:name,:email,'active',false) RETURNING id,revision"""),
            {"name": name, "email": email},
        )
    ).one()
    return Change(row.id, row.revision, affects_access=False)


CREATE_MEMBER = Command("member.create", Operation.PEOPLE, create_member)


async def check_administrator(conn: AsyncConnection) -> None:
    found = await conn.scalar(
        text("""
        SELECT 1 FROM platform.member m JOIN platform.identity i ON i.member_id=m.id
        WHERE m.status='active' AND m.is_admin LIMIT 1
    """)
    )
    if not found:
        raise DomainError("state_conflict", "至少保留一位已绑定身份的在用管理员。")


def member_command(action: str) -> Command:
    """绑定与解绑也使用成员修订号。状态和身份冲突不能留下部分修改。"""

    async def apply(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
        member = (
            await conn.execute(text("SELECT * FROM platform.member WHERE id=:id FOR UPDATE"), p)
        ).first()
        if not member:
            raise DomainError("not_found")
        check_revision(p["expected"], member.revision)
        status, admin = member.status, member.is_admin
        if status == "pending" and action != "activate":
            raise DomainError("state_conflict", "请先将此人加入平台。")
        if action in ("activate", "disable", "enable"):
            previous, updated = {
                "activate": ("pending", "active"),
                "disable": ("active", "disabled"),
                "enable": ("disabled", "active"),
            }[action]
            if status != previous:
                raise DomainError("state_conflict")
            if action == "disable":
                if await conn.scalar(text("SELECT 1 FROM platform.domain WHERE owner_id=:id"), p):
                    raise DomainError("state_conflict", "请先更换分组负责人。")
                await conn.execute(text("DELETE FROM platform.web_session WHERE member_id=:id"), p)
            status = updated
        elif action == "admin":
            admin = p["isAdmin"]
        elif action == "bind":
            for field in ("issuer", "subject"):
                required(p[field], field)
            bound = await conn.scalar(
                text("""
                INSERT INTO platform.identity(member_id,issuer,subject,source)
                VALUES (:id,:issuer,:subject,'admin')
                ON CONFLICT (issuer,subject) DO NOTHING RETURNING id
            """),
                p,
            )
            if not bound:
                raise DomainError("state_conflict", "这个身份已经绑定。")
        elif action == "unbind":
            # 外键的级联删除只撤销由该身份建立的会话。
            removed = await conn.scalar(
                text("""
                DELETE FROM platform.identity WHERE id=:iid AND member_id=:id RETURNING id
            """),
                p,
            )
            if not removed:
                raise DomainError("not_found")
        else:
            raise ValueError("未知的成员操作")
        revision = await conn.scalar(
            text("""
            UPDATE platform.member SET status=:status,is_admin=:admin,revision=revision+1
            WHERE id=:id RETURNING revision
        """),
            {"id": member.id, "status": status, "admin": admin},
        )
        await check_administrator(conn)
        return Change(member.id, revision)

    return Command("member." + action, Operation.PEOPLE, apply)


async def expire_pending(conn: AsyncConnection, ctx: RequestContext) -> Data:
    """按首次登录时间计满三十天，清理与加入操作受同一行锁保护。"""
    await lock_generation(conn)
    now = ctx.clock()
    removed = list(
        await conn.scalars(
            text("""
        DELETE FROM platform.member WHERE status='pending' AND first_login<=:before RETURNING id
    """),
            {"before": now - timedelta(days=30)},
        )
    )
    for member in removed:
        await audit.append(
            conn,
            ctx,
            system_actor="system:worker",
            operation="member.expire",
            object_ref=str(member),
            decision="allow",
            reason="pending_expired",
        )
    if removed:
        await bump_generation(conn, "member.expire")
    await conn.execute(
        text("DELETE FROM platform.login_attempt WHERE created_at<=:cutoff"),
        {"cutoff": now - timedelta(minutes=10)},
    )
    await conn.execute(
        text("DELETE FROM platform.web_session WHERE expires_at<=:now OR last_seen<=:idle"),
        {"now": now, "idle": now - timedelta(minutes=30)},
    )
    return {"removed": len(removed)}
