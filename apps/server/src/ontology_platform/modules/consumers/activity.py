"""按当前可见目录补取应用变化。调用量独立统计，错误和拒绝不会写成业务用量。"""

from datetime import UTC, datetime
from typing import Protocol
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .catalog import Catalog
from .changes import can_read_apps
from .projection import Directory

PAGE = 200


class UsageReader(Protocol):
    async def __call__(
        self, tx: AsyncConnection, resources: set[str], now: datetime, *, details: bool = False
    ) -> Data | None: ...


async def usage(
    reader: UsageReader, engine: AsyncEngine, ctx: RequestContext, resource: UUID
) -> Data:
    """链接与跨域依赖沿用影响清单的建模可见范围。"""
    access.web_only(ctx)
    async with engine.begin() as tx:
        await tx.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        if not ctx.actor:
            raise DomainError("unauthenticated")
        actor = ctx.actor
        ctx.authz_generation = await access.read_access(tx, ctx)
        if actor != ctx.actor:
            raise DomainError("unauthenticated")
        ctx.release = await ontology.current_release(tx, ctx)
        graph = await ontology.definition_graph(tx, ctx.release)
        allowed = ontology.review_view(graph, ontology.model_domains(ctx))
        if str(resource) not in allowed.documents:
            raise DomainError("not_found")
        result = await reader(tx, {str(resource)}, ctx.clock(), details=True)
        if result:
            apps = result.pop("applications")
            names = await application_names(tx, ctx, [app["id"] for app in apps])
            if names is not None:
                result["applications"] = [
                    {**app, "name": names[app["id"]]} for app in apps if app["id"] in names
                ]
        return {"resource": str(resource), "usage": result}


async def expire_changes(tx: AsyncConnection) -> None:
    await tx.execute(
        text("DELETE FROM platform.consumer_change WHERE created_at < now()-interval '90 days'")
    )


async def application_names(
    tx: AsyncConnection, ctx: RequestContext, ids: list[str]
) -> dict[str, str] | None:
    if not can_read_apps(ctx):
        return None
    if not ids:
        return {}
    rows = await tx.execute(
        text("""
        SELECT id,name FROM platform.consumer_app WHERE id=ANY(CAST(:ids AS uuid[]))
    """),
        {"ids": ids},
    )
    return {str(r.id): r.name for r in rows}


def grant_delta(view: Directory, item: Data, allow_submit: bool) -> Data:
    resource = item["resource"]
    if resource not in view.keys:
        return {}
    result: Data = {"resource": view.references([resource])[0]}
    for key, start, end in (("added", "before", "after"), ("removed", "after", "before")):
        operations = set(item[end]["operations"]) - set(item[start]["operations"])
        if not allow_submit:
            operations.discard("submit")
        props = view.keys.intersection(item[end]["properties"]) - set(item[start]["properties"])
        if operations or props:
            result[key] = {"operations": sorted(operations), "properties": view.references(props)}
    return result if len(result) > 1 else {}


def describe_change(view: Directory, kind: str, item: Data, allow_submit: bool) -> Data:
    if kind == "status":
        return {"status": item["status"]}
    if kind == "grants":
        return grant_delta(view, item, allow_submit)
    return {
        k: view.references(view.keys.intersection(item[k]))
        for k in ("changed", "removed", "deprecated")
    }


async def changes(
    tx: AsyncConnection, catalog: Catalog, ctx: RequestContext, app: UUID, after: int | None
) -> Data:
    """按序号续读。截断历史后仍保留应用自身的水位，以识别整段过期的游标。"""
    params = {"app": app}
    seq = await tx.scalar(
        text("SELECT change_seq FROM platform.consumer_app WHERE id=:app"), params
    )
    if seq is None:
        raise DomainError("not_found")
    position = after if after is not None else 0
    if position > seq:
        raise DomainError("invalid_cursor")
    rows = (
        await tx.execute(
            text("""
        SELECT seq,kind,release,summary,created_at FROM platform.consumer_change
        WHERE app_id=:app AND seq>:position AND created_at>=now()-interval '90 days'
        ORDER BY seq LIMIT :limit
    """),
            {**params, "position": position, "limit": PAGE + 1},
        )
    ).all()
    if after is not None and after < seq and (not rows or rows[0].seq != after + 1):
        raise DomainError("invalid_cursor")
    view = (await catalog.published(tx, ctx.release)).project(ctx)
    allow_submit = ctx.application is None or (
        ctx.authorization is not None
        and ctx.authorization.purpose == "submit"
        and "platform:submit" in ctx.scopes
    )
    items = [
        {
            "seq": r.seq,
            "kind": r.kind,
            "release": r.release,
            "at": r.created_at.isoformat(),
            "summary": describe_change(view, r.kind, r.summary, allow_submit),
        }
        for r in rows[:PAGE]
    ]
    return {
        "items": items,
        "after": items[-1]["seq"] if items else seq,
        "hasMore": len(rows) > PAGE,
    }


async def own_changes(catalog: Catalog, ctx: RequestContext, after: int | None) -> Data:
    if not ctx.actor:
        raise DomainError("unauthenticated")
    grant = ctx.authorization
    if (
        not grant
        or not grant.active
        or ctx.application != grant.id
        or "platform:read" not in ctx.scopes
    ):
        raise DomainError("forbidden")
    async with catalog.engine.begin() as tx:
        await tx.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        if await access.current_generation(tx) != ctx.authz_generation:
            raise DomainError("forbidden")
        ctx.release = await ontology.current_release(tx, ctx)
        return await changes(tx, catalog, ctx, grant.id, after)


async def calls(tx: AsyncConnection, ctx: RequestContext, app: UUID) -> Data:
    access.require(ctx, access.Operation.APPS)
    now = ctx.clock().astimezone(UTC)
    rows = await tx.execute(
        text("""
        SELECT tool,result,sum(calls) AS calls FROM platform.call_daily
        WHERE application=:app AND day BETWEEN CAST(:day AS date)-29 AND :day
        GROUP BY tool,result ORDER BY tool,result
    """),
        {"app": app, "day": now.date()},
    )
    items = [{"tool": r.tool, "result": r.result, "calls": int(r.calls)} for r in rows]
    total = sum(item["calls"] for item in items)
    invalid = sum(
        item["calls"] for item in items if item["result"] in {"invalid_input", "not_found"}
    )
    return {
        "asOf": now.isoformat(),
        "calls": total,
        "invalid": invalid,
        "errorRate": invalid / total if total else None,
        "items": items,
    }
