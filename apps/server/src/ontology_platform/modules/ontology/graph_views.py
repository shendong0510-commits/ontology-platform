"""个人视图只保存卡片标识和位置。每次打开均使用当前可见的定义和关系。"""

import json
from math import isfinite
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data, Operation, Reference, Result
from ..access import api as access
from .definitions import Definitions
from .graph import project

_SCOPE = "member_id=:actor AND domain_id IS NOT DISTINCT FROM CAST(:domain AS uuid)"
_SELECT = text(f"""
    SELECT id, name, revision, positions FROM platform.graph_view
    WHERE {_SCOPE} ORDER BY updated_at DESC, id
""")
_CREATE = text("""
    INSERT INTO platform.graph_view (member_id,domain_id,id,name,positions)
    VALUES (:actor,:domain,:view,:name,CAST(:positions AS jsonb))
    ON CONFLICT DO NOTHING RETURNING revision
""")
_UPDATE = text(f"""
    UPDATE platform.graph_view SET name=:name,positions=CAST(:positions AS jsonb),
        revision=revision+1, updated_at=clock_timestamp()
    WHERE {_SCOPE} AND id=:view AND revision=:expected RETURNING revision
""")
_REMOVE = text(f"""
    DELETE FROM platform.graph_view WHERE {_SCOPE} AND id=:view AND revision=:expected
    RETURNING revision
""")


def require_scope(ctx: RequestContext, domain: UUID | None) -> None:
    access.web_only(ctx)
    if domain is not None:
        access.require(ctx, access.Operation.READ_MANUAL, access.ResourceRef(domain))
    elif not ctx.is_admin:
        raise DomainError("forbidden")


async def list_graph_views(
    definitions: Definitions, ctx: RequestContext, domain: UUID | None, change: UUID | None
) -> Data:
    require_scope(ctx, domain)
    async with definitions.view(ctx, change) as (conn, _):
        rows = (await conn.execute(_SELECT, {"actor": ctx.actor, "domain": domain})).all()
        if not rows:
            return {"items": []}
        graph = await project(conn, ctx, change, domain, "all")
        visible = {node["id"] for node in graph["nodes"]}
        return {
            "items": [
                {
                    "id": str(row.id),
                    "name": row.name,
                    "revision": row.revision,
                    "positions": [p for p in row.positions if p["id"] in visible],
                }
                for row in rows
            ]
        }


async def write_graph_view(
    definitions: Definitions,
    ctx: RequestContext,
    key: str,
    view: UUID,
    domain: UUID | None,
    change: UUID | None,
    expected: int | None,
    document: Data | None,
) -> Result:
    """使用独立修订，防止跨账号、跨分组或陈旧页面覆盖。删除只作用于本人记录。"""
    require_scope(ctx, domain)
    positions = document["positions"] if document else []
    ids = {p["id"] for p in positions}
    name = document["name"].strip() if document else ""
    if document and (
        not name
        or len(ids) != len(positions)
        or any(not isfinite(p["x"]) or not isfinite(p["y"]) for p in positions)
    ):
        raise DomainError("invalid_input", "请填写视图名称，并检查是否有重复或无效的卡片。")

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        actor = caller.actor
        await access.lock_generation_shared(conn)
        caller.authz_generation = await access.read_access(conn, caller)
        if not actor or actor != caller.actor:
            raise DomainError("unauthenticated")
        require_scope(caller, domain)
        if change:
            item = await definitions.read_change(conn, caller, change)
            if item is None or item.status != "draft":
                raise DomainError("not_found")
        if document:
            graph = await project(conn, caller, change, domain, "all")
            if not ids <= {node["id"] for node in graph["nodes"]}:
                raise DomainError("not_found")

    async def apply(conn: AsyncConnection, caller: RequestContext, params: Data) -> Reference:
        values = {
            "actor": caller.actor,
            "view": view,
            "domain": domain,
            "expected": expected,
            "name": name,
            "positions": json.dumps(positions),
        }
        statement = _REMOVE if document is None else _CREATE if expected is None else _UPDATE
        revision = await conn.scalar(statement, values)
        if revision is None:
            current = await conn.scalar(
                text(f"SELECT revision FROM platform.graph_view WHERE {_SCOPE} AND id=:view"),
                values,
            )
            if current is None and expected is not None:
                raise DomainError("not_found")
            raise DomainError("precondition_failed", revision=current or 0)
        return Reference({"revision": revision}, 200, caller.release)

    async def receipt(conn: AsyncConnection, caller: RequestContext, ref: Data) -> Data:
        return ref

    return await Operation("graph.view", authorize, apply, receipt).run(
        definitions.engine,
        ctx,
        key,
        {
            "view": str(view),
            "domain": str(domain) if domain else None,
            "change": str(change) if change else None,
            "expected": expected,
            "document": document,
        },
    )
