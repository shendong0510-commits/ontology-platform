"""设置、手工复查和计数只在请求事务中校验并登记，实际扫描交给后台。"""

import json
from typing import Literal
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import audit, idempotency
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .catalog import _FROM, _VISIBLE, Catalog
from .connections import enqueue_task, manage, view
from .events import COUNT_JOB, request_poll
from .identity import lock_table
from .points import read_points
from .verification import queue_latest
from .watermarks import column_check, control_table


async def _settings(conn: AsyncConnection, row: Data, body: Data, ctx: RequestContext) -> Data:
    """只根据当前登记的结构保存声明，变更来源或时区后旧水位即时失效。"""
    setting: Data = body["watermark"] if "watermark" in body else row["watermark"]
    zone = body.get("sourceTimezone", row["source_timezone"])
    if zone is not None:
        try:
            ZoneInfo(zone)
        except ZoneInfoNotFoundError, ValueError, OSError:
            raise DomainError("invalid_input", "请选择有效的 IANA 时区。") from None
    if setting["kind"] == "column":
        column_check(setting, row["columns"], zone or row["connection_zone"])
    elif setting["kind"] == "control":
        target = UUID(setting["table"])
        if target == row["id"]:
            raise DomainError("invalid_input", "请选择独立的控制表。")
        await control_table(conn, row["connection_id"], target, editing=True)
    reset = setting != row["watermark"] or zone != row["source_timezone"]
    revision = await conn.scalar(
        text("""
        UPDATE platform.data_table SET watermark=CAST(:water AS jsonb),source_timezone=:zone,
            stale_after_minutes=:minutes,revision=revision+1,
            settings_revision=settings_revision+CASE WHEN :reset THEN 1 ELSE 0 END,
            highest_coverage=CASE WHEN :reset THEN NULL ELSE highest_coverage END,
            highest_declared=CASE WHEN :reset THEN NULL ELSE highest_declared END,
            highest_snapshot=CASE WHEN :reset THEN NULL ELSE highest_snapshot END
        WHERE id=:id RETURNING revision
    """),
        {
            "id": row["id"],
            "water": json.dumps(setting),
            "zone": zone,
            "reset": reset,
            "minutes": body.get("staleAfterMinutes", row["stale_after_minutes"]),
        },
    )
    if reset:
        await request_poll(conn, ctx.trace)
    return {"id": str(row["id"]), "revision": revision}


async def table_command(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    revision: int,
    key: str,
    action: Literal["settings", "recheck", "count"],
    *,
    domain: UUID | None = None,
    settings: Data | None = None,
) -> idempotency.Result:
    """每次重放也按当前会话核权。多个调用人共用任务时分别登记查询权限。"""

    def permission(caller: RequestContext) -> None:
        if action == "recheck":
            view(caller, domain)
        else:
            manage(caller)

    permission(ctx)
    operation = "data." + action

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        await access.lock_generation_shared(conn)
        current = RequestContext(
            caller.trace, session_digest=caller.session_digest, clock=caller.clock
        )
        caller.authz_generation = await access.read_access(conn, current)
        if current.actor != caller.actor:
            raise DomainError("unauthenticated")
        permission(current)

    async def apply(
        conn: AsyncConnection, caller: RequestContext, params: Data
    ) -> idempotency.Reference:
        await lock_table(conn, table)
        row = (
            (
                await conn.execute(
                    text(
                        "SELECT t.*,c.source_timezone AS connection_zone,s.columns "
                        + _FROM
                        + " JOIN platform.data_schema s ON s.table_id=t.id AND s.schema_id=t.schema_id "
                        + _VISIBLE
                        + " AND t.id=:id FOR UPDATE OF t"
                    ),
                    {"id": table},
                )
            )
            .mappings()
            .first()
        )
        if not row:
            raise DomainError("not_found")
        if row["revision"] != revision:
            raise DomainError("precondition_failed", revision=row["revision"])
        if row["status"] != "listed" or row["identity_state"] != "confirmed":
            raise DomainError("state_conflict", "请先核对表的来源和身份。")
        if action == "settings":
            result = await _settings(conn, dict(row), settings or {}, caller)
        else:
            spec = (await catalog.published(conn, caller.release)).get(table)
            if not spec:
                raise DomainError("state_conflict", "当前发布未使用该表。")
            if action == "recheck":
                task = await queue_latest(
                    conn, table, caller.release, spec["digest"], caller.trace, manual=True
                )
                if not task:
                    raise DomainError("state_conflict", "没有可核验的主分支快照，请先同步目录。")
            else:
                point = (await read_points(conn, {table: spec["digest"]}))[table]
                if point.snapshot is None:
                    raise DomainError(
                        "data_not_ready" if point.state == "not_ready" else "data_unavailable",
                        point.reason,
                    )
                task = await enqueue_task(
                    conn,
                    COUNT_JOB,
                    f"{table}:{point.snapshot}:{spec['digest']}",
                    {
                        "tableId": str(table),
                        "snapshotId": str(point.snapshot),
                        "digest": spec["digest"],
                    },
                    caller.trace,
                )
            await conn.execute(
                text("""
                INSERT INTO platform.data_job_request(job_id,actor,domain_id) VALUES(:id,:actor,:domain)
                ON CONFLICT(job_id,actor) DO UPDATE SET domain_id=EXCLUDED.domain_id
            """),
                {"id": task, "actor": caller.actor, "domain": domain},
            )
            result = {"jobId": task}
        await audit.append(
            conn,
            caller,
            operation=operation,
            object_ref=str(table),
            decision="allow",
            reason="authorized",
        )
        return idempotency.Reference(result, 200 if action == "settings" else 202, caller.release)

    async def render(conn: AsyncConnection, caller: RequestContext, ref: Data) -> Data:
        return ref

    return await idempotency.Operation(operation, authorize, apply, render).run(
        catalog.engine,
        ctx,
        key,
        {"id": str(table), "expected": revision, "domain": str(domain), "settings": settings},
    )
