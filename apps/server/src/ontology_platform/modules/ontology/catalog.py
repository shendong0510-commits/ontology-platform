"""授权管理只引用当前发布的属性。草稿和仅在旧发布中存在的属性不能新开放。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access


def object_policy(doc: Data, release: int) -> access.TypePolicy:
    """由定义构造访问模块需要的策略。行范围和敏感放行仍由访问模块判断。"""
    return access.TypePolicy(
        UUID(doc["stableId"]),
        release,
        UUID(doc["domainId"]),
        doc.get("dataScope", "plant"),
        UUID(doc["plantPropertyId"]) if doc.get("plantPropertyId") else None,
        frozenset(UUID(p["stableId"]) for p in doc["properties"] if p.get("sensitive")),
    )


async def definition_versions(conn: AsyncConnection, release: int) -> dict[str, int]:
    """每一项按自身有效区间取最后变化的发布号，嵌入属性不沿用父项版本。"""
    rows = await conn.execute(
        text("""
            SELECT stable_id,start_release FROM platform.def_release_item
            WHERE start_release<=:release AND (end_release IS NULL OR :release<end_release)
        """),
        {"release": release},
    )
    return {str(row.stable_id): row.start_release for row in rows}


async def last_properties(conn: AsyncConnection, release: int, keys: list[str]) -> dict[str, Data]:
    """已移除属性仍按移除前最后一次生效的敏感标记核权。"""
    if not keys:
        return {}
    rows = await conn.execute(
        text("""
            SELECT DISTINCT ON (p.stable_id) p.stable_id, prop
            FROM platform.def_release_item p
            JOIN platform.def_release_item obj ON obj.stable_id=p.parent_id
              AND obj.start_release < p.end_release
              AND (obj.end_release IS NULL OR obj.end_release >= p.end_release)
            JOIN platform.def_content c ON c.id=obj.content_id
            CROSS JOIN LATERAL jsonb_array_elements(c.body->'properties') prop
            WHERE p.stable_id=ANY(CAST(:keys AS uuid[])) AND p.end_release<=:release
              AND prop->>'stableId'=p.stable_id::text
            ORDER BY p.stable_id,p.end_release DESC
        """),
        {"keys": keys, "release": release},
    )
    return {str(row.stable_id): row.prop for row in rows}


async def current_release(conn: AsyncConnection, ctx: RequestContext) -> int:
    """与身份在同一请求快照内取得发布号。"""
    return int((await conn.execute(text("SELECT release FROM platform.def_head"))).scalar_one())


async def property_info(conn: AsyncConnection, property_id: UUID, /) -> access.PropertyInfo | None:
    """在放行事务内按属性自己的发布区间和所属对象确认敏感性与归属域。"""
    row = (
        await conn.execute(
            text("""
                SELECT c.domain_id,coalesce((p->>'sensitive')::boolean,false) AS sensitive
                FROM platform.def_release_item i
                JOIN platform.def_head h ON i.start_release<=h.release
                    AND (i.end_release IS NULL OR h.release<i.end_release)
                JOIN platform.def_release_item t ON t.stable_id=i.parent_id
                    AND t.start_release<=h.release AND (t.end_release IS NULL OR h.release<t.end_release)
                JOIN platform.def_content c ON c.id=t.content_id AND c.stable_id=t.stable_id
                CROSS JOIN LATERAL jsonb_array_elements(c.body->'properties') p
                WHERE i.stable_id=:id AND c.kind='objectType'
                  AND p->>'stableId'=CAST(i.stable_id AS text)
            """),
            {"id": property_id},
        )
    ).one_or_none()
    return access.PropertyInfo(row.domain_id, row.sensitive) if row else None


async def access_catalog(
    engine: AsyncEngine, ctx: RequestContext, keys: CursorKeys, size: int | None, cursor: str | None
) -> Data:
    """按授权目录的稳定标识续读，页内完整给出显示名和所属对象，不暴露属性值。"""
    access.web_only(ctx)
    access.require(ctx, access.Operation.DATA_SCOPE)
    binding = Cursor(ctx, keys, {"list": "access-definitions"})
    after = UUID((await binding.read(cursor))[0]) if cursor is not None else None
    async with engine.connect() as conn:
        result = await conn.scalars(
            text("""
                WITH types AS (
                    SELECT c.stable_id,c.domain_id,c.body FROM platform.def_release_item t
                    JOIN platform.def_content c ON c.id=t.content_id AND c.stable_id=t.stable_id
                    WHERE t.parent_id IS NULL AND c.kind='objectType' AND t.start_release<=:release
                      AND (t.end_release IS NULL OR :release<t.end_release)
                ), entries AS (
                    SELECT stable_id,domain_id,'plant-scoped-type' AS kind,
                           body->>'name' AS name,NULL AS parent FROM types
                    WHERE body->>'dataScope'='plant'
                    UNION ALL
                    SELECT i.stable_id,t.domain_id,'sensitive-property',
                           CASE WHEN shared.id IS NULL THEN p->>'name' ELSE shared.body->>'name' END,
                           t.body->>'name'
                    FROM types t CROSS JOIN LATERAL jsonb_array_elements(t.body->'properties') p
                    JOIN platform.def_release_item i ON i.parent_id=t.stable_id
                        AND i.stable_id=CAST(p->>'stableId' AS uuid)
                    LEFT JOIN platform.def_release_item s
                        ON s.stable_id=CAST(p->>'sharedProperty' AS uuid)
                       AND s.start_release<=:release AND (s.end_release IS NULL OR :release<s.end_release)
                    LEFT JOIN platform.def_content shared ON shared.id=s.content_id
                    WHERE p->>'sensitive'='true' AND i.start_release<=:release
                      AND (i.end_release IS NULL OR :release<i.end_release)
                )
                SELECT jsonb_strip_nulls(jsonb_build_object(
                    'kind',kind,'id',stable_id,'domainId',domain_id,'name',name,'objectTypeName',parent
                )) FROM entries
                WHERE CAST(:after AS uuid) IS NULL OR stable_id>:after
                ORDER BY stable_id LIMIT :limit
            """),
            {"after": after, "release": ctx.release, "limit": page_size(size) + 1},
        )
        return binding.page(list(result), size, ["id"])
