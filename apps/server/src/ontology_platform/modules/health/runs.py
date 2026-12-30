"""入口汇总定义、来源与登记元数据。全表扫描和视图对照在重查询队列执行。"""

from typing import Literal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from ..query import api as query
from .candidates import candidate
from .evidence import begin_run, finish_run
from .function_checks import FunctionChecks

FULL_JOB = "check.full"


async def start_check(
    conn: AsyncConnection,
    trace: Trace,
    *,
    release: int,
    stage: Literal["draft", "submit", "publish", "published"],
    change_id: UUID | None = None,
    revision: int | None = None,
    source_run: UUID | None = None,
    snapshot_only: bool = False,
    functions: FunctionChecks | None = None,
    commits: query.CommitSeqSource | None = None,
) -> UUID:
    """调用方负责授权、锁定改动单和核对基线。已发布范围不带改动单。"""
    work = await candidate(conn, release, change_id, functions)
    if work.manifest.get("reboundTypes"):
        if commits is None:
            raise DomainError("data_not_ready", "无法取得行动写入的提交序号。")
        work.manifest["actionSequence"] = await commits(conn)
    run_id = await begin_run(
        conn,
        release=release,
        stage=stage,
        change_id=change_id,
        revision=revision,
        manifest=work.manifest,
        source_run=source_run,
    )
    if (
        not work.manifest.get("views")
        and not work.lake.groups
        and not work.lake.unavailable
        and (not work.lake.other_links or any(o.severity == "blocking" for o in work.issues))
    ):
        await finish_run(conn, run_id, work.manifest["rules"], work.issues)
        return run_id
    payload: Data = {"runId": str(run_id)}
    if snapshot_only and work.manifest.get("views"):
        payload["snapshotOnly"] = True
    task = await jobs.enqueue(conn, FULL_JOB, str(run_id), payload, trace)
    if task is None:
        raise RuntimeError("新运行未能创建对应的检查任务")
    await conn.execute(
        text("UPDATE platform.check_run SET job_id=:job WHERE id=:id"),
        {"id": run_id, "job": task},
    )
    return run_id


async def rerun(
    conn: AsyncConnection,
    ctx: RequestContext,
    *,
    release: int,
    change_id: UUID | None = None,
    revision: int | None = None,
    functions: FunctionChecks | None = None,
    commits: query.CommitSeqSource | None = None,
) -> Data:
    """工作台只收首次启动的运行引用。状态和证据按运行号另查。"""
    stage: Literal["draft", "published"] = "draft" if change_id else "published"
    run = await start_check(
        conn,
        ctx.trace,
        release=release,
        stage=stage,
        change_id=change_id,
        revision=revision,
        functions=functions,
        commits=commits,
    )
    state = await conn.scalar(
        text("SELECT state FROM platform.check_run WHERE id=:id"), {"id": run}
    )
    return {
        "runId": str(run),
        "stage": stage,
        "state": state,
        "release": release,
        **({"revision": revision} if revision is not None else {}),
    }
