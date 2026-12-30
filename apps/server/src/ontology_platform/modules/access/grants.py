"""厂、成员组和按属性放行的管理操作。整体替换在授权锁内核对版本。"""

from dataclasses import dataclass
from typing import Protocol
from unicodedata import normalize
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .changes import Change, Command, active, check_revision, required
from .directory import View, one, web_only
from .policy import Operation, require

MANAGE = Operation.DATA_SCOPE
PLANTS = View("plants", "SELECT id,key,name,revision FROM platform.plant")
GROUPS = View("groups", "SELECT id,name,revision FROM platform.member_group", MANAGE)
RELEASES = View(
    "sensitive-releases",
    """
    SELECT s.property_id AS id,s.domain_id AS "domainId",s.revision,
        ARRAY(SELECT role FROM platform.sensitive_release r WHERE r.property_id=s.property_id
            AND role IS NOT NULL ORDER BY role) AS roles,
        ARRAY(SELECT group_id FROM platform.sensitive_release r WHERE r.property_id=s.property_id
            AND group_id IS NOT NULL ORDER BY group_id) AS "groupIds"
    FROM platform.sensitive_release_set s
""",
    MANAGE,
)


@dataclass(frozen=True)
class PropertyInfo:
    domain_id: UUID
    sensitive: bool


class PropertyCatalog(Protocol):
    """由建模模块在当前事务中查属性稳定标识，缺失时不给放行。"""

    async def __call__(
        self, conn: AsyncConnection, property_id: UUID, /
    ) -> PropertyInfo | None: ...


async def empty_catalog(conn: AsyncConnection, property_id: UUID) -> PropertyInfo | None:
    return None


async def property_domain(conn: AsyncConnection, catalog: PropertyCatalog, prop: UUID) -> UUID:
    info = await catalog(conn, prop)
    if info is None:
        raise DomainError("not_found")
    if not info.sensitive:
        raise DomainError("state_conflict", "该属性没有标为敏感。")
    return info.domain_id


async def grants(engine: AsyncEngine, ctx: RequestContext, member: UUID, domain: UUID) -> Data:
    web_only(ctx)
    require(ctx, MANAGE)
    async with engine.connect() as conn:
        return await one(
            conn,
            """
            SELECT coalesce(s.revision,0) AS revision,ARRAY(
                SELECT plant_id FROM platform.plant_grant
                WHERE member_id=m.id AND domain_id=d.id ORDER BY plant_id
            ) AS "plantIds"
            FROM platform.member m CROSS JOIN platform.domain d
            LEFT JOIN platform.plant_grant_set s ON s.member_id=m.id AND s.domain_id=d.id
            WHERE m.id=:id AND d.id=:domain AND m.status<>'pending'
        """,
            {"id": member, "domain": domain},
        )


async def group_members(engine: AsyncEngine, ctx: RequestContext, group: UUID) -> Data:
    web_only(ctx)
    require(ctx, MANAGE)
    async with engine.connect() as conn:
        return await one(
            conn,
            """
            SELECT members_revision AS revision,ARRAY(
                SELECT member_id FROM platform.member_group_member WHERE group_id=g.id ORDER BY member_id
            ) AS "memberIds" FROM platform.member_group g WHERE id=:id
        """,
            {"id": group},
        )


async def sensitive(
    engine: AsyncEngine, ctx: RequestContext, prop: UUID, catalog: PropertyCatalog
) -> Data:
    web_only(ctx)
    require(ctx, MANAGE)
    async with engine.begin() as conn:
        domain = await property_domain(conn, catalog, prop)
        row = await conn.scalar(
            text("SELECT to_jsonb(x) FROM (" + RELEASES.sql + ") x WHERE x.id=:id"), {"id": prop}
        )
        if row:
            return dict(row)
        return {
            "id": str(prop),
            "domainId": str(domain),
            "roles": [],
            "groupIds": [],
            "revision": 0,
        }


def named_command(kind: str, action: str) -> Command:
    """厂只允许改名，删除成员组时同时撤掉该组的敏感放行。"""
    table = {"plant": "platform.plant", "group": "platform.member_group"}[kind]

    async def apply(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
        if action != "create":
            revision = await conn.scalar(
                text(f"SELECT revision FROM {table} WHERE id=:id FOR UPDATE"), p
            )
            if revision is None:
                raise DomainError("not_found")
            check_revision(p["expected"], revision)
            if action == "delete" and kind == "group":
                await conn.execute(
                    text("""
                    UPDATE platform.sensitive_release_set SET revision=revision+1
                    WHERE property_id IN (SELECT property_id FROM platform.sensitive_release WHERE group_id=:id)
                """),
                    p,
                )
                await conn.execute(text("DELETE FROM platform.member_group WHERE id=:id"), p)
                return Change(p["id"], revision)
        args = {**p, "name": required(p["name"], "name")}
        if action == "create" and kind == "plant":
            args["key"] = normalize("NFC", required(p["key"], "key"))
            query = "INSERT INTO platform.plant(key,name) VALUES (:key,:name)"
        elif action == "create":
            query = "INSERT INTO platform.member_group(name) VALUES (:name)"
        else:
            query = f"UPDATE {table} SET name=:name,revision=revision+1 WHERE id=:id"
        try:
            result = (await conn.execute(text(query + " RETURNING id,revision"), args)).one()
        except IntegrityError as exc:
            detail = "该范围值已存在。" if kind == "plant" else "成员组名称已存在。"
            raise DomainError("state_conflict", detail) from exc
        return Change(result.id, result.revision)

    return Command(kind + "." + action, MANAGE, apply)


async def replace_plants(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
    await active(conn, p["id"])
    if not await conn.scalar(text("SELECT 1 FROM platform.domain WHERE id=:domain"), p):
        raise DomainError("not_found")
    revision = (
        await conn.scalar(
            text("""
        SELECT revision FROM platform.plant_grant_set WHERE member_id=:id AND domain_id=:domain
    """),
            p,
        )
        or 0
    )
    check_revision(p["expected"], revision)
    await conn.execute(
        text("""
        INSERT INTO platform.plant_grant_set(member_id,domain_id,revision) VALUES (:id,:domain,1)
        ON CONFLICT(member_id,domain_id) DO UPDATE SET revision=plant_grant_set.revision+1
    """),
        p,
    )
    await conn.execute(
        text("DELETE FROM platform.plant_grant WHERE member_id=:id AND domain_id=:domain"), p
    )
    inserted = await conn.execute(
        text("""
        INSERT INTO platform.plant_grant(member_id,domain_id,plant_id)
        SELECT :id,:domain,id FROM platform.plant WHERE id=ANY(CAST(:plantIds AS uuid[]))
    """),
        p,
    )
    if inserted.rowcount != len(p["plantIds"]):
        raise DomainError("invalid_input", "请选择已登记且互不重复的范围值。")
    return Change(p["id"], revision + 1)


async def replace_members(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
    current = await conn.scalar(
        text("SELECT members_revision FROM platform.member_group WHERE id=:id FOR UPDATE"), p
    )
    if current is None:
        raise DomainError("not_found")
    check_revision(p["expected"], current)
    await conn.execute(text("DELETE FROM platform.member_group_member WHERE group_id=:id"), p)
    inserted = await conn.execute(
        text("""
        INSERT INTO platform.member_group_member(group_id,member_id)
        SELECT :id,id FROM platform.member WHERE status='active' AND id=ANY(CAST(:memberIds AS uuid[]))
    """),
        p,
    )
    if inserted.rowcount != len(p["memberIds"]):
        raise DomainError("invalid_input", "请选择在用且互不重复的成员。")
    await conn.execute(
        text("""
        UPDATE platform.member_group SET revision=revision+1,members_revision=members_revision+1 WHERE id=:id
    """),
        p,
    )
    return Change(p["id"], current + 1)


def release_command(catalog: PropertyCatalog) -> Command:
    """归属域从目录取得，调用方不能指定。"""

    async def apply(conn: AsyncConnection, ctx: RequestContext, p: Data) -> Change:
        prop = UUID(p["propertyId"])
        domain = await property_domain(conn, catalog, prop)
        current = (
            await conn.scalar(
                text("""
            SELECT revision FROM platform.sensitive_release_set WHERE property_id=:propertyId
        """),
                p,
            )
            or 0
        )
        check_revision(p["expected"], current)
        if len(p["roles"]) != len(set(p["roles"])):
            raise DomainError("invalid_input", "请勿重复指定角色。")
        await conn.execute(
            text("""
            INSERT INTO platform.sensitive_release_set(property_id,domain_id,revision) VALUES (:propertyId,:domain,1)
            ON CONFLICT(property_id) DO UPDATE SET domain_id=excluded.domain_id,revision=sensitive_release_set.revision+1
        """),
            {**p, "domain": domain},
        )
        await conn.execute(
            text("DELETE FROM platform.sensitive_release WHERE property_id=:propertyId"), p
        )
        await conn.execute(
            text("""
            INSERT INTO platform.sensitive_release(property_id,role) SELECT :propertyId,unnest(CAST(:roles AS text[]))
        """),
            p,
        )
        inserted = await conn.execute(
            text("""
            INSERT INTO platform.sensitive_release(property_id,group_id)
            SELECT :propertyId,id FROM platform.member_group WHERE id=ANY(CAST(:groupIds AS uuid[]))
        """),
            p,
        )
        if inserted.rowcount != len(p["groupIds"]):
            raise DomainError("invalid_input", "请选择已建立且互不重复的组。")
        return Change(prop, current + 1)

    return Command("sensitive.replace", MANAGE, apply)


SET_PLANTS = Command("plant_grant.replace", MANAGE, replace_plants)
SET_MEMBERS = Command("group.replace_members", MANAGE, replace_members)
