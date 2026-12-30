"""平台设置、业务域、域内显式角色。更换负责人和编辑角色分别使用各自的修订号。"""

from urllib.parse import urlsplit

from psycopg.errors import ForeignKeyViolation
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from .changes import Change, Command, active, check_revision, required
from .policy import Operation


async def save_domain(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
    current = None
    if "id" in p:
        current = (
            await conn.execute(text("SELECT * FROM platform.domain WHERE id=:id FOR UPDATE"), p)
        ).first()
        if not current:
            raise DomainError("not_found")
        check_revision(p["expected"], current.revision)
    owner = p.get("ownerId", current.owner_id if current else None)
    name = p.get("name", current.name if current else None)
    description = p.get("description", current.description if current else "")
    if not name or not owner or description is None or "\x00" in description:
        raise DomainError("invalid_input")
    if not current and any(key in p and p[key] is None for key in ("colorHue", "icon")):
        raise DomainError("invalid_input")
    args = {
        "name": required(name, "name"),
        "owner": owner,
        "description": description,
        "color": p.get("colorHue", current.color_hue if current else None),
        "icon": p.get("icon", current.icon if current else None),
    }
    await active(conn, owner)
    if current:
        row = (
            await conn.execute(
                text("""
            UPDATE platform.domain SET name=:name,description=:description,
              owner_id=:owner,color_hue=:color,icon=:icon,revision=revision+1
            WHERE id=:id RETURNING id,revision
        """),
                {**args, "id": current.id},
            )
        ).one()
    else:
        row = (
            await conn.execute(
                text("""
            INSERT INTO platform.domain(name,description,owner_id,color_hue,icon)
            VALUES (:name,:description,:owner,:color,:icon) RETURNING id,revision
        """),
                args,
            )
        ).one()
    return Change(row.id, row.revision, current is None or str(current.owner_id) != str(owner))


_DEPENDENCIES = {
    "membership": "请先移除该分组的成员授权。",
    "plant_grant_set": "请先撤销该分组的数据范围授权。",
    "sensitive_release_set": "该分组仍有关联的敏感属性授权。",
    "consumer_grant": "请先撤销应用对该分组的授权。",
    "change_set": "该分组有关联的改动单或建模记录，无法删除。",
    "change_draft": "该分组已有建模草稿，无法删除。",
    "def_content": "该分组有本体定义或历史版本，无法删除。",
    "def_current": "该分组有已发布的本体定义，无法删除。",
    "check_run": "该分组有改动单检查记录，无法删除。",
    "graph_layout": "该分组已保存团队类型图布局，无法删除。",
    "graph_view": "请先移除该分组下保存的个人类型图视图。",
}


async def delete_domain(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
    """锁定分组后由外键检查引用，失败时空自动草稿的清理也一起回滚。"""
    current = (
        await conn.execute(
            text("SELECT id,is_public,revision FROM platform.domain WHERE id=:id FOR UPDATE"), p
        )
    ).first()
    if current is None:
        raise DomainError("not_found")
    check_revision(p["expected"], current.revision)
    if current.is_public:
        raise DomainError("state_conflict", "公共分组供所有分组引用，无法删除。")
    if await conn.scalar(text("SELECT 1 FROM platform.data_job_request WHERE domain_id=:id"), p):
        raise DomainError("state_conflict", "该分组仍有关联的数据资产任务，无法删除。")
    try:
        await conn.execute(text("DELETE FROM platform.domain WHERE id=:id"), p)
    except IntegrityError as exc:
        if not isinstance(exc.orig, ForeignKeyViolation):
            raise
        table = exc.orig.diag.table_name or ""
        reason = _DEPENDENCIES.get(table, "该分组仍有关联的业务记录，无法删除。")
        raise DomainError("state_conflict", reason) from exc
    return Change(current.id, current.revision)


async def role(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
    revision = await conn.scalar(
        text("""
        SELECT revision FROM platform.membership WHERE domain_id=:id AND member_id=:mid FOR UPDATE
    """),
        p,
    )
    if p.get("create"):
        check_revision(0, revision or 0)
    elif not revision:
        raise DomainError("not_found")
    else:
        check_revision(p["expected"], revision)
    if "role" in p:
        await active(conn, p["mid"])
        revision = await conn.scalar(
            text("""
            INSERT INTO platform.membership(domain_id,member_id,role) VALUES (:id,:mid,:role)
            ON CONFLICT (domain_id,member_id) DO UPDATE
              SET role=excluded.role,revision=excluded.revision RETURNING revision
        """),
            p,
        )
    else:
        await conn.execute(
            text("""
            DELETE FROM platform.membership WHERE domain_id=:id AND member_id=:mid
        """),
            p,
        )
    return Change(p["mid"], revision)


async def settings(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
    current = (
        await conn.execute(text("SELECT * FROM platform.platform_settings FOR UPDATE"))
    ).one()
    check_revision(p["expected"], current.revision)
    zone = required(p["businessTimezone"], "businessTimezone")
    if not await conn.scalar(
        text("SELECT 1 FROM pg_timezone_names WHERE name=:zone"), {"zone": zone}
    ):
        raise DomainError(
            "invalid_input", fields=[field_error(["businessTimezone"], "请填写 IANA 时区名称。")]
        )
    url = p.get("agentUrl", current.agent_url)
    if url is not None:
        try:
            parsed = urlsplit(url)
            if (
                parsed.scheme not in ("https", "http")
                or not parsed.hostname
                or parsed.username is not None
                or "\x00" in url
            ):
                raise ValueError
            _ = parsed.port
        except ValueError:
            raise DomainError(
                "invalid_input", fields=[field_error(["agentUrl"], "请填写完整的网址。")]
            ) from None
    name = p.get("productName", current.product_name)
    if not name:
        raise DomainError("invalid_input")
    revision = await conn.scalar(
        text("""
        UPDATE platform.platform_settings SET product_name=:name,business_timezone=:zone,
        agent_url=:url,revision=revision+1 RETURNING revision
    """),
        {"name": required(name, "productName"), "zone": zone, "url": url},
    )
    return Change("settings", revision, False)


CREATE_DOMAIN = Command("domain.create", Operation.DOMAINS, save_domain)
UPDATE_DOMAIN = Command("domain.update", Operation.DOMAINS, save_domain)
DELETE_DOMAIN = Command("domain.delete", Operation.DOMAINS, delete_domain)
SET_ROLE = Command("membership.set", Operation.MEMBERS, role)
REMOVE_ROLE = Command("membership.remove", Operation.MEMBERS, role)
UPDATE_SETTINGS = Command("settings.update", Operation.SETTINGS, settings)
