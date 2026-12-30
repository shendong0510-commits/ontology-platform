"""成员、域和平台设置的只读投影。候选接口不带身份、状态或管理员标记。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from .policy import Operation, ResourceRef, permitted_domains, require


@dataclass(frozen=True)
class View:
    name: str
    sql: str
    permission: Operation | None = None


MEMBERS = View(
    "members",
    """
    SELECT m.id,m.name,m.email,m.status,m.is_admin AS "isAdmin",
        m.first_login AS "firstLogin",m.last_login AS "lastLogin",m.revision,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',i.id,'issuer',i.issuer,
            'subject',i.subject,'source',i.source) ORDER BY i.id)
            FROM platform.identity i WHERE i.member_id=m.id),'[]') AS identities
    FROM platform.member m
    WHERE (CAST(:status AS text) IS NULL OR m.status=:status)
      AND strpos(lower(m.name||' '||coalesce(m.email,'')),lower(:q))>0
""",
    Operation.PEOPLE,
)
CANDIDATES = View(
    "candidates",
    """
    SELECT id,name,email FROM platform.member
    WHERE status='active' AND strpos(lower(name||' '||coalesce(email,'')),lower(:q))>0
""",
)
# 自动色只取决于创建序号。公共分组未指定颜色时保留中性色，未选图标时沿用色点。
DOMAIN_APPEARANCE = """
    jsonb_strip_nulls(jsonb_build_object(
        'colorHue',coalesce(d.color_hue,CASE WHEN NOT d.is_public THEN (212+137*d.color_slot)%360 END),
        'icon',d.icon))
"""
DOMAINS = View(
    "domains",
    f"""
    SELECT d.id,d.name,d.description,d.owner_id AS "ownerId",m.name AS "ownerName",
      d.is_public AS "isPublic",d.revision,
      {DOMAIN_APPEARANCE} || CASE WHEN d.is_public THEN '{{}}'::jsonb
          ELSE jsonb_build_object('autoColorHue',(212+137*d.color_slot)%360) END AS appearance,
      (SELECT count(*) FROM platform.membership r WHERE r.domain_id=d.id) AS "memberCount",
      (SELECT count(DISTINCT o.stable_id) FROM platform.domain_object o
       WHERE o.domain_id=d.id AND (o.published OR d.id=ANY(CAST(:workspace AS uuid[])))) AS "objectCount"
    FROM platform.domain d JOIN platform.member m ON d.owner_id=m.id
    WHERE d.id=ANY(CAST(:visible AS uuid[]))
""",
)
ROLES = View(
    "roles",
    """
    SELECT m.id,m.name,m.email,r.role,r.revision
    FROM platform.membership r JOIN platform.member m ON m.id=r.member_id
    WHERE r.domain_id=:domain
""",
)
SETTINGS = View(
    "settings",
    """
    SELECT product_name AS "productName",business_timezone AS "businessTimezone",
        agent_url AS "agentUrl",revision FROM platform.platform_settings
""",
)


def web_only(ctx: RequestContext) -> None:
    if not ctx.actor:
        raise DomainError("unauthenticated")
    if not ctx.csrf_token or ctx.application is not None:
        raise DomainError("forbidden")


async def read(
    engine: AsyncEngine,
    ctx: RequestContext,
    keys: CursorKeys,
    view: View,
    *,
    item: UUID | None = None,
    domain: UUID | None = None,
    q: str = "",
    status: str | None = None,
    size: int | None = None,
    cursor: str | None = None,
) -> Data:
    """只按稳定主键续页，过滤条件也参与游标签名。"""
    web_only(ctx)
    if "\x00" in q:
        raise DomainError("invalid_input")
    if view.permission:
        require(ctx, view.permission, ResourceRef(stable_id=item))
    if view is CANDIDATES:
        owned = next((key for key, fact in ctx.domains.items() if fact.owner), None)
        if not ctx.is_admin:
            require(ctx, Operation.MEMBERS, ResourceRef(owned))
    if view is ROLES:
        require(ctx, Operation.READ_MANUAL, ResourceRef(domain))
    if view is DOMAINS and item:
        require(ctx, Operation.READ_MANUAL, ResourceRef(item))
    args: Data = {
        "q": q,
        "status": status,
        "visible": list(ctx.domains),
        "domain": domain,
        "item": item,
    }
    if view is DOMAINS:
        args["workspace"] = list(permitted_domains(ctx, Operation.OPEN))

    def present(row: Data) -> Data:
        if view is DOMAINS:
            row.update(row.pop("appearance"))
        return row

    async with engine.connect() as conn:
        if item or view is SETTINGS:
            sql = (
                view.sql
                if view is SETTINGS
                else "SELECT * FROM (" + view.sql + ") AS x WHERE x.id=:item"
            )
            return present(await one(conn, sql, args))
        binding = Cursor(
            ctx, keys, {"list": view.name, "domain": str(domain), "q": q, "status": status}
        )
        args["limit"] = page_size(size) + 1
        args["after"] = UUID((await binding.read(cursor))[0]) if cursor is not None else None
        rows = await conn.scalars(
            text(
                "SELECT to_jsonb(x) FROM ("
                + view.sql
                + """
        ) AS x WHERE CAST(:after AS uuid) IS NULL OR x.id>:after
        ORDER BY x.id LIMIT :limit"""
            ),
            args,
        )
        return binding.page([present(row) for row in rows], size, ["id"])


async def one(conn: AsyncConnection, sql: str, args: Data) -> Data:
    value: Data | None = await conn.scalar(text("SELECT to_jsonb(v) FROM (" + sql + ") AS v"), args)
    if value is None:
        raise DomainError("not_found")
    return value
