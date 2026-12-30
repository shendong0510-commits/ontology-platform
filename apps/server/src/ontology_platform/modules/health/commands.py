"""已发布范围的重查和提醒暂缓。写操作重放时仍核对当前身份和问题可见性。"""

from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data, Reference, Result
from ..access import api as access
from ..ontology import api as ontology
from .evidence import lock_scope
from .function_checks import FunctionChecks
from .reports import SNOOZE_REVISION, authorize, revision_of, visible_models
from .runs import rerun


async def _receipt(conn: AsyncConnection, ctx: RequestContext, ref: Data) -> Data:
    return ref


async def rerun_published(
    engine: AsyncEngine, ctx: RequestContext, key: str, functions: FunctionChecks | None = None
) -> Result:
    async def check(conn: AsyncConnection, caller: RequestContext) -> None:
        await authorize(conn, caller, write=True)

    async def apply(conn: AsyncConnection, caller: RequestContext, params: Data) -> Reference:
        ref = await rerun(conn, caller, release=caller.release, functions=functions)
        await audit.append(
            conn,
            caller,
            operation="health.rerun",
            object_ref=ref["runId"],
            decision="allow",
            reason="authorized",
        )
        return Reference(ref, 200, caller.release)

    return await idempotency.Operation("health.rerun", check, apply, _receipt).run(
        engine, ctx, key, {}
    )


async def _snooze(
    conn: AsyncConnection, ctx: RequestContext, finding: UUID, reason: str, until: datetime | None
) -> Data:
    if not reason.strip() or "\x00" in reason:
        raise DomainError("invalid_input", fields=[field_error(["reason"], "请填写暂缓理由。")])
    now = await conn.scalar(text("SELECT clock_timestamp()"))
    if until is not None and until <= now:
        raise DomainError(
            "invalid_input", fields=[field_error(["until"], "请选择将来的到期时间。")]
        )
    row = (
        await conn.execute(
            text(f"""
                INSERT INTO platform.finding_snooze AS s
                    (finding_id,actor_id,reason,created_at,until_at)
                VALUES (:id,:actor,:reason,:now,
                    coalesce(CAST(:until AS timestamptz),CAST(:now AS timestamptz)+interval '90 days'))
                ON CONFLICT (finding_id) DO UPDATE SET
                    actor_id=excluded.actor_id,reason=excluded.reason,
                    created_at=excluded.created_at,until_at=excluded.until_at
                WHERE s.until_at<=excluded.created_at
                RETURNING {SNOOZE_REVISION} AS revision, until_at
            """),
            {
                "id": finding,
                "actor": ctx.actor,
                "reason": reason.strip(),
                "now": now,
                "until": until,
            },
        )
    ).one_or_none()
    if row is None:
        raise DomainError("state_conflict", "这条提醒已暂缓，请刷新查看期限。")
    return {"key": str(finding), "revision": row.revision, "until": row.until_at.isoformat()}


async def _cancel(conn: AsyncConnection, finding: UUID, expected: int) -> Data:
    row = await conn.scalar(
        text(f"""
            DELETE FROM platform.finding_snooze
            WHERE finding_id=:id AND {SNOOZE_REVISION}=:expected RETURNING finding_id
        """),
        {"id": finding, "expected": expected},
    )
    if row is None:
        revision = await conn.scalar(
            text(f"SELECT {SNOOZE_REVISION} FROM platform.finding_snooze WHERE finding_id=:id"),
            {"id": finding},
        )
        raise DomainError("precondition_failed", revision=revision or 0)
    return {"key": str(finding)}


async def set_snooze(
    definitions: ontology.Definitions,
    ctx: RequestContext,
    key: str,
    finding: UUID,
    *,
    reason: str = "",
    until: datetime | None = None,
    cancel_revision: int | None = None,
) -> Result:
    """证据更新会关闭原问题。与完成检查共用范围锁，不能在关闭后重新写回暂缓。"""
    operation = "health.unsnooze" if cancel_revision is not None else "health.snooze"
    current = False
    warning = False

    async def check(conn: AsyncConnection, caller: RequestContext) -> None:
        nonlocal current, warning
        await authorize(conn, caller, write=True)
        scope = (
            await conn.execute(
                text("SELECT change_id FROM platform.finding WHERE id=:id"), {"id": finding}
            )
        ).one_or_none()
        if scope is None:
            raise DomainError("not_found")
        await lock_scope(conn, scope.change_id)
        revision = await revision_of(conn, caller, definitions, scope.change_id, draft=False)
        row = (
            await conn.execute(
                text("""
                    SELECT f.definition_id,f.severity,f.resolved_at,r.id,r.release,r.revision
                    FROM platform.finding f
                    JOIN platform.check_run_finding rf ON rf.finding_id=f.id
                    JOIN platform.check_run r ON r.id=rf.run_id
                    WHERE f.id=:id
                    ORDER BY coalesce(r.revision,r.release) DESC,r.ordinal DESC LIMIT 1
                """),
                {"id": finding},
            )
        ).one()
        model = (await visible_models(conn, caller, row.id)).get(row.definition_id)
        if not model:
            raise DomainError("not_found")
        access.require(caller, access.Operation.EDIT, access.ResourceRef(model.domain_id))
        warning = row.severity == "warning"
        current = (
            row.resolved_at is None and row.release == caller.release and row.revision == revision
        )

    async def apply(conn: AsyncConnection, caller: RequestContext, params: Data) -> Reference:
        if not current:
            raise DomainError("state_conflict", "问题或检查版本已变化，请重新检查。")
        if not warning:
            raise DomainError("state_conflict", "阻断项不能暂缓，请修复后重新检查。")
        if cancel_revision is None:
            ref = await _snooze(conn, caller, finding, reason, until)
        else:
            ref = await _cancel(conn, finding, cancel_revision)
        await audit.append(
            conn,
            caller,
            operation=operation,
            object_ref=str(finding),
            decision="allow",
            reason="authorized",
        )
        return Reference(ref, 200, caller.release)

    params = {
        "key": str(finding),
        "reason": reason,
        "until": until.isoformat() if until else None,
        "revision": cancel_revision,
    }
    return await idempotency.Operation(operation, check, apply, _receipt).run(
        definitions.engine, ctx, key, params
    )
