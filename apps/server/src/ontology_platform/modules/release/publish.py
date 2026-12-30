"""发布先验收证据，再按发布号、改动单的固定顺序拿锁。失败尝试不占用幂等键。"""

import json
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency, outbox
from ...infra.context import RequestContext
from ...infra.errors import CATALOG, DomainError
from ...infra.idempotency import Data, Reference, Result
from ..access import api as access
from ..consumers import api as consumers
from ..health import api as health
from ..ontology import api as ontology
from .changes import DraftContext, load
from .publication_checks import (
    Approved,
    approved_version,
    blockers,
    checked_manifest,
    matching_check,
    require_publisher,
    security_changed,
    verify_approvals,
    verify_dependencies,
)
from .reminders import sync_notices
from .review_queue import review_snapshot
from .writes import receipt, refresh, transition


async def record_release(
    conn: AsyncConnection,
    ctx: RequestContext,
    approved: Approved,
    result: ontology.Publication,
    run: UUID,
    previous: int,
) -> Data:
    """发布证据和单据状态共用提交点，差异从两个已生效的不可变区间恢复。"""
    change = approved.change
    checks = [
        "publisher",
        "author",
        "base",
        "fingerprint",
        "dependencies",
        "approvals",
        "names",
        "references",
    ]
    if previous != change.base_release:
        checks.append("static")
    verification = {
        "baseRelease": change.base_release,
        "previousRelease": previous,
        "revision": change.revision,
        "submissionRunId": str(approved.run),
        "runId": str(run),
        "approvalMode": "direct" if approved.direct else "tasks",
        "authzGeneration": ctx.authz_generation,
        "rechecked": run != approved.run,
        "checks": checks,
    }
    await conn.execute(
        text("""
            INSERT INTO platform.release_record
                (release,change_id,version,published_by,run_id,changed_ids,verification)
            VALUES (:release,:change,:version,:actor,:run,:changed,CAST(:verification AS jsonb))
        """),
        {
            "release": result.release,
            "change": change.id,
            "version": approved.version,
            "actor": ctx.actor,
            "run": run,
            "changed": sorted(result.changed | result.removed),
            "verification": json.dumps(verification),
        },
    )
    await ontology.close_drafts(conn, change.id)
    ref = await transition(conn, change, "published", publication=result.release)
    return {**ref, "release": result.release, "runId": str(run)}


async def recheck(
    conn: AsyncConnection,
    ctx: RequestContext,
    change_id: UUID,
    expected: int,
    requested: UUID,
    functions: health.FunctionChecks | None,
    action_data: health.ActionDataSummary | None,
    commits: health.CommitSeqSource | None,
) -> DomainError:
    """退出发布事务后只锁单，串行选择或启动重查。检查任务负责所有湖表读取。"""
    locked = await load(conn, change_id, lock=True)
    await refresh(conn, ctx)
    change = require_publisher(ctx, locked)
    approved = await approved_version(conn, ctx, change, expected)
    current = await ontology.current_release(conn, ctx)
    candidate = await health.publication_input(conn, current, change.id, functions)
    check = await matching_check(conn, approved, current, candidate, requested, action_data)
    if check is None:
        run = await health.start_check(
            conn,
            ctx.trace,
            release=current,
            stage="publish",
            change_id=change.id,
            revision=expected,
            source_run=approved.run,
            functions=functions,
            commits=commits,
        )
        check = await matching_check(conn, approved, current, candidate, run, action_data)
        if check is None:
            # 来源在两次读取之间又有变化，仍返回实际启动的运行，下一次发布会重验输入。
            return DomainError("checks_outdated", step="checks", run_id=run)
    if check.state == "complete":
        blockers(ctx, candidate, check.blockers, check.run_id)
    return DomainError("checks_outdated", step="checks", run_id=check.run_id)


async def failed_attempt(
    engine: AsyncEngine,
    ctx: RequestContext,
    change_id: UUID,
    expected: int,
    requested: UUID,
    error: DomainError,
    functions: health.FunctionChecks | None,
    action_data: health.ActionDataSummary | None,
    commits: health.CommitSeqSource | None,
) -> DomainError:
    """阻断问题也要连同重查一起保留。拒绝访问由协议入口单独审计。"""
    async with engine.begin() as conn:
        if error.code == "checks_outdated" and error.run_id is None:
            try:
                error = await recheck(
                    conn, ctx, change_id, expected, requested, functions, action_data, commits
                )
            except DomainError as conflict:
                if conflict.code in {"unauthenticated", "forbidden", "not_found"}:
                    raise
                error = conflict
                error.step = error.step or "checks"
        await conn.execute(
            text("""
                INSERT INTO platform.publish_attempt
                    (request_id,change_id,actor_id,step,code,retryable,run_id)
                VALUES (:request,:change,:actor,:step,:code,:retryable,:run)
            """),
            {
                "request": UUID(ctx.trace.request_id),
                "change": change_id,
                "actor": ctx.actor,
                "step": error.step,
                "code": error.code,
                "retryable": CATALOG[error.code]["retryable"],
                "run": error.run_id,
            },
        )
    return error


async def publish_change(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    expected: int,
    run_id: UUID,
    functions: health.FunctionChecks | None = None,
    action_data: health.ActionDataSummary | None = None,
    commits: health.CommitSeqSource | None = None,
) -> Result:
    """预检只缩短持锁时间。所有会影响结果的条件都在提交事务内复核。"""
    params = {"changeId": str(change_id), "expected": expected, "runId": str(run_id)}
    locked: DraftContext | None = None
    current: int
    generation: int | None = None
    step = "permission"

    async def lock(conn: AsyncConnection, caller: RequestContext) -> None:
        nonlocal current, locked, step
        step = "lock"
        current = await ontology.lock_head(conn)
        locked = await load(conn, change_id, lock=True)
        await refresh(conn, caller)

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        require_publisher(caller, locked or await load(conn, change_id))

    async def apply(conn: AsyncConnection, caller: RequestContext, data: Data) -> Reference:
        nonlocal step, generation
        assert locked is not None
        step = "base"
        approved = await approved_version(conn, caller, locked, expected)
        step = "checks"
        candidate: health.CheckInput
        if current != locked.base_release:
            candidate = await health.candidate(conn, current, change_id, functions)
        else:
            candidate = await health.publication_input(conn, current, change_id, functions)
        used, manifest = await checked_manifest(
            conn, caller, approved, current, candidate, run_id, action_data
        )
        step = "dependencies"
        await verify_dependencies(conn, candidate, action_data)
        step = "approvals"
        await verify_approvals(conn, caller, approved, current, candidate)
        if isinstance(candidate, health.Candidate):
            blockers(caller, candidate, candidate.issues, used)
        step = "definitions"
        result = await ontology.apply_release(
            conn,
            current,
            candidate.before,
            candidate.graph,
            trace=caller.trace,
            run_id=used,
            manifest=manifest,
        )
        await sync_notices(conn, candidate.before, candidate.graph)
        step = "record"
        ref = await record_release(conn, caller, approved, result, used, current)
        step = "consumers"
        await consumers.record_release(conn, result, candidate.graph)
        if security_changed(candidate):
            generation = await access.bump_generation(conn, "release.model_access")
        step = "audit"
        await audit.append(
            conn,
            caller,
            operation="change.publish",
            object_ref=str(change_id),
            decision="allow",
            reason="authorized",
        )
        if locked.author_id != caller.actor:
            step = "notification"
            await outbox.send(
                conn,
                outbox.Message(
                    topic="change.published",
                    event=str(result.release),
                    recipient=locked.author_id,
                    payload={"changeId": str(change_id), "release": result.release},
                ),
                caller.trace,
            )
        step = "commit"
        return Reference(ref, 200, result.release)

    operation = idempotency.Operation("change.publish", authorize, apply, receipt, lock)
    try:
        async with review_snapshot(engine, ctx) as (conn, viewer):
            prior = await operation.replay(conn, viewer, key, params)
            if prior:
                ctx.release = viewer.release
                ctx.authz_generation = viewer.authz_generation
                return prior
            change = require_publisher(viewer, await load(conn, change_id))
            step = "base"
            approved = await approved_version(conn, viewer, change, expected)
            head = await ontology.current_release(conn, viewer)
            step = "checks"
            candidate = await health.publication_input(conn, head, change.id, functions)
            await checked_manifest(conn, viewer, approved, head, candidate, run_id, action_data)

        result = await operation.run(engine, ctx, key, params)
    except DomainError as conflict:
        if step == "permission" or conflict.code in {"unauthenticated", "forbidden", "not_found"}:
            raise
        conflict.step = conflict.step or step
        raise await failed_attempt(
            engine, ctx, change_id, expected, run_id, conflict, functions, action_data, commits
        )
    except Exception as exc:
        if step == "permission":
            raise
        failure = DomainError("internal_error", step=step)
        await failed_attempt(
            engine, ctx, change_id, expected, run_id, failure, functions, action_data, commits
        )
        raise failure from exc
    if generation is not None:
        ctx.authz_generation = generation
    return result
