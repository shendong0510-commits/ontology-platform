"""在任务领取和结果事务之间读取固定快照，进程重启后可按运行号恢复。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..data import api as data
from ..ontology import api as ontology
from .candidates import resume_candidate
from .evidence import finish_run
from .function_checks import FunctionChecks
from .lake_checks import check_edited_keys, scan_lake
from .rechecks import reuse_batches
from .runs import FULL_JOB, start_check
from .view_checks import candidate_batches, compare_views, previous_comparisons

TABLE_CHANGED = "health.table_changed"
DAILY_JOB = "health.daily"


def _failure(run_id: UUID, state: str, reason: str) -> jobs.Write:
    """未查完的运行单独保留，不能关闭之前的问题。"""

    async def write(conn: AsyncConnection) -> Data:
        await conn.execute(
            text("""
                UPDATE platform.check_run SET state=:state,finished_at=clock_timestamp()
                WHERE id=:id AND state IN ('queued','running')
            """),
            {"state": state, "id": run_id},
        )
        return {"runId": str(run_id), "state": state, "reason": reason}

    return write


@dataclass(frozen=True)
class CheckTasks:
    catalog: data.Catalog
    functions: FunctionChecks | None = None

    async def prepare(self, job: jobs.Job) -> jobs.Write:
        if job.kind in {DAILY_JOB, TABLE_CHANGED}:
            return self._schedule(job)
        if job.kind != FULL_JOB:
            raise ValueError("未知的健康检查任务")
        run_id = UUID(job.payload["runId"])
        try:
            return await self._execute(run_id, job)
        except TimeoutError:
            return _failure(run_id, "timeout", "检查超时，请稍后重试。")
        except DomainError as exc:
            return _failure(run_id, "failed", exc.detail or "无法完成检查，请核对来源后重试。")

    async def _execute(self, run_id: UUID, job: jobs.Job) -> jobs.Write:
        async with self.catalog.engine.connect() as conn:
            row = (
                await conn.execute(
                    text("""
                    SELECT release,change_id,manifest,source_run FROM platform.check_run
                    WHERE id=:id AND job_id=:job AND state IN ('queued','running')
                """),
                    {"id": run_id, "job": job.id},
                )
            ).one()
            task = await resume_candidate(
                conn, row.release, row.change_id is None, row.manifest, self.functions
            )
            previous: Data = {}
            batches = candidate_batches(task) if row.change_id is not None else None
            if row.change_id is None and job.payload.get("snapshotOnly"):
                previous = await previous_comparisons(conn, row.source_run, row.release, task)
            if row.source_run:
                task.issues.extend(
                    await reuse_batches(conn, row.source_run, task.lake, task.manifest)
                )
        if task.lake.other_links and not any(o.severity == "blocking" for o in task.issues):
            return _failure(run_id, "failed", "有跨连接或行动供数的链接尚未核验。")
        ctx = RequestContext(
            job.trace, release=row.release, system_operation=access.Operation.CHECK
        )
        task.issues.extend(await scan_lake(self.catalog, ctx, task.lake, task.manifest))
        keys = await check_edited_keys(self.catalog, ctx, task.lake, task.manifest, task.issues)
        comparisons = await compare_views(
            self.catalog, ctx, task, previous, job.attempt, batches=batches
        )

        async def write(conn: AsyncConnection) -> Data:
            await finish_run(conn, run_id, task.manifest["rules"], task.issues)
            return {
                "runId": str(run_id),
                "state": "complete",
                **({"editedKeys": keys} if keys else {}),
                **({"viewComparisons": comparisons} if comparisons else {}),
            }

        return write

    def _schedule(self, job: jobs.Job) -> jobs.Write:
        """合格快照变化时只查受影响的批次。每天再从整份当前发布重建检查。"""

        async def write(conn: AsyncConnection) -> Data:
            release = await ontology.current_release(conn, RequestContext(job.trace))
            if not release:
                return {}
            prior = None
            if job.kind == TABLE_CHANGED:
                specs = await self.catalog.published(conn, release)
                if UUID(job.payload["tableId"]) not in specs:
                    return {}
                prior = await conn.scalar(
                    text("""
                        SELECT id FROM platform.check_run WHERE change_id IS NULL
                            AND state='complete' AND release=:release
                        ORDER BY ordinal DESC LIMIT 1
                    """),
                    {"release": release},
                )
            run_id = await start_check(
                conn,
                job.trace,
                release=release,
                stage="published",
                source_run=prior,
                snapshot_only=job.kind == TABLE_CHANGED,
                functions=self.functions,
            )
            return {"runId": str(run_id)}

        return write
