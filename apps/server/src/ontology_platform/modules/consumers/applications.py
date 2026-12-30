"""工作台按管理权限读取应用，预览改用所选成员、真实客户端和当前发布。"""

from dataclasses import replace
from typing import Literal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.config import IdentitySettings
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from ..ontology import api as ontology
from .activity import calls, changes
from .catalog import Catalog
from .changes import can_read_apps
from .grants import resolve_app, resources, visible_tools
from .projection import Directory
from .writes import grant_data


async def action_apps(tx: AsyncConnection, apps: set[UUID]) -> dict[UUID, Data]:
    """只给已授权的行动记录补应用名称和运行链接模板，不带客户端与开放范围。"""
    if not apps:
        return {}
    rows = await tx.execute(
        text("""
        SELECT id,api_name,run_url_template FROM platform.consumer_app
        WHERE id=ANY(CAST(:ids AS uuid[]))
    """),
        {"ids": sorted(apps)},
    )
    return {r.id: {"apiName": r.api_name, "template": r.run_url_template} for r in rows}


_APPLICATION = """
    SELECT jsonb_strip_nulls(to_jsonb(info)) FROM (
        SELECT a.id,a.name,a.api_name AS "apiName",a.description,a.owner_id AS "ownerId",
            m.name AS "ownerName",a.run_url_template AS "runUrlTemplate",a.status,a.revision,
            (SELECT count(*) FROM platform.consumer_client c
             WHERE c.app_id=a.id AND c.removed_at IS NULL) AS "clientCount"
        FROM platform.consumer_app a JOIN platform.member m ON m.id=a.owner_id
        WHERE (CAST(:id AS uuid) IS NULL OR a.id=:id)
          AND (CAST(:after AS uuid) IS NULL OR a.id>:after)
          AND strpos(lower(a.name||' '||a.api_name),lower(:q))>0
        ORDER BY a.id LIMIT :limit
    ) info ORDER BY info.id
"""


def preview_scopes(ctx: RequestContext, view: Directory) -> list[Data]:
    """敏感属性按成员现有放行计算，不让未开放的属性进入扣留列表。"""
    assert ctx.authorization
    scopes = []
    for key, item in view.items.items():
        if item["kind"] != "objectType":
            continue
        doc = view.published.docs[key]
        policy = ontology.object_policy(doc, ctx.release)
        operations = ctx.authorization.resources[UUID(key)].operations
        scope = access.scope(ctx, policy, aggregate="read" not in operations)
        scopes.append(
            {
                "objectType": item["id"],
                "operations": sorted(operations),
                "rows": scope.rows,
                "plants": sorted(scope.plants),
                "withheld": [view.items[str(p.property_id)]["id"] for p in scope.withheld],
            }
        )
    return scopes


class Applications:
    def __init__(self, catalog: Catalog, identity: IdentitySettings | None) -> None:
        self.catalog = catalog
        self.identity = identity

    def connection(self) -> Data:
        """受众是部署登记的完整地址，开发代理的网页源地址不一定是资源地址。"""
        if not self.identity or not self.catalog.ontology_id:
            raise DomainError("dependency_unavailable", "请先设置本体 ID 和身份服务。")
        rest, mcp = self.identity.resource("api/v1"), self.identity.resource("mcp")
        return {
            "ontology": self.catalog.ontology_id,
            "issuer": self.identity.issuer,
            "restUrl": rest,
            "restAudience": rest,
            "mcpUrl": mcp,
            "mcpAudience": mcp,
            "readScopes": ["platform:read"],
            "submitScopes": ["platform:read", "platform:submit"],
        }

    async def preview(
        self, conn: AsyncConnection, ctx: RequestContext, app: UUID, member: UUID, client: UUID
    ) -> Data:
        """不沿用管理员权限。按当前签发方核验此客户端确实属于该应用。"""
        access.require(ctx, access.Operation.APPS)
        if not self.identity:
            raise DomainError("dependency_unavailable")
        client_id = await conn.scalar(
            text("""
                SELECT client_id FROM platform.consumer_client
                WHERE id=:id AND app_id=:app AND issuer=:issuer AND removed_at IS NULL
            """),
            {"id": client, "app": app, "issuer": self.identity.issuer},
        )
        if not client_id:
            raise DomainError("not_found")
        auth = await resolve_app(conn, self.identity.issuer, client_id)
        if not auth:
            raise DomainError("state_conflict", "应用已停用。")
        target = await access.member_context(conn, member, trace=ctx.trace)
        if not target.actor:
            raise DomainError("not_found")
        target.application, target.authorization = app, auth
        target.client_id, target.release = client_id, ctx.release
        target.scopes = frozenset({"platform:read", "platform:submit"})
        view = (await self.catalog.published(conn, ctx.release)).project(target)
        return {
            "release": ctx.release,
            "application": auth.api_name,
            "member": str(member),
            "client": str(client),
            "purpose": auth.purpose,
            "tools": visible_tools(target, view.keys),
            "definitions": list(view.items.values()),
            "scopes": preview_scopes(target, view),
        }

    async def grants(
        self, conn: AsyncConnection, ctx: RequestContext, app: UUID, after: UUID | None, limit: int
    ) -> list[Data]:
        """负责人只能见到有权读的定义，先闭合路径再分页。管理员也能收回已失配的旧配置。"""
        published = await self.catalog.published(conn, ctx.release)
        current = await resources(conn, app)
        visible = published.visible(ctx)
        rows = []
        for key, grant in sorted(current.items()):
            if (after and key <= after) or str(key) not in visible:
                continue
            doc = published.docs[str(key)]
            warnings = []
            if (
                grant.kind == "objectType"
                and "read" in grant.operations
                and not any(
                    UUID(p["stableId"]) in grant.properties
                    and p.get("searchable")
                    and (p["stableId"] == doc["title"] or p.get("role") in {"code", "name"})
                    for p in doc["properties"]
                )
            ):
                warnings.append("no_index")
            rows.append(
                {
                    "resource": str(key),
                    "kind": grant.kind,
                    "name": doc["name"],
                    "apiName": doc["apiName"],
                    "warnings": warnings,
                    **grant_data(grant),
                }
            )
            if len(rows) >= limit:
                break
        return rows

    async def read(
        self,
        ctx: RequestContext,
        part: Literal[
            "apps", "detail", "clients", "grants", "connection", "preview", "events", "calls"
        ],
        app: UUID | None = None,
        *,
        size: int | None = None,
        cursor: str | None = None,
        q: str = "",
        member: UUID | None = None,
        client: UUID | None = None,
        sequence: int | None = None,
    ) -> Data:
        """管理视图把应用修订、开放范围、预览成员和当下发布放进同一个只读快照。"""
        access.web_only(ctx)
        if "\x00" in q:
            raise DomainError("invalid_input")
        async with self.catalog.engine.begin() as conn:
            await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            current = replace(ctx)
            current.authz_generation = await access.read_access(conn, current)
            if current.actor != ctx.actor:
                raise DomainError("unauthenticated")
            if not can_read_apps(current):
                access.require(current, access.Operation.APPS)
            ctx.authz_generation = current.authz_generation
            current.release = ctx.release = await ontology.current_release(conn, current)
            if part == "events":
                assert app
                return await changes(conn, self.catalog, current, app, sequence)
            binding = Cursor(ctx, self.catalog.keys, {"consumers": part, "app": str(app), "q": q})
            after = UUID((await binding.read(cursor))[0]) if cursor is not None else None
            limit = page_size(size) + 1
            if part in {"apps", "detail"}:
                rows = list(
                    await conn.scalars(
                        text(_APPLICATION), {"id": app, "q": q, "after": after, "limit": limit}
                    )
                )
                if part == "apps":
                    return binding.page(rows, size, ["id"])
                if not rows:
                    raise DomainError("not_found")
                return dict(rows[0])
            assert app
            revision = await conn.scalar(
                text("SELECT revision FROM platform.consumer_app WHERE id=:id"), {"id": app}
            )
            if revision is None:
                raise DomainError("not_found")
            if part == "connection":
                return self.connection()
            if part == "calls":
                return await calls(conn, current, app)
            if part == "preview":
                assert member and client
                return await self.preview(conn, current, app, member, client)
            if part == "grants":
                rows = await self.grants(conn, current, app, after, limit)
                field = "resource"
            else:
                rows = list(
                    await conn.scalars(
                        text("""
                        SELECT jsonb_build_object('id',id,'issuer',issuer,'clientId',client_id,
                            'purpose',purpose)
                        FROM platform.consumer_client WHERE app_id=:app AND removed_at IS NULL
                          AND (CAST(:after AS uuid) IS NULL OR id>:after)
                        ORDER BY id LIMIT :limit
                    """),
                        {"app": app, "after": after, "limit": limit},
                    )
                )
                field = "id"
            return {"revision": revision, **binding.page(rows, size, [field])}
