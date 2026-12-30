"""平台库中的任务队列。调用方控制入队事务，领取和续租使用短事务。"""

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from typing import Any
from uuid import UUID, uuid7
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ..generated.models import JobBacklog
from .tracing import Trace, trace_id

type Data = dict[str, Any]
type Write = Callable[[AsyncConnection], Awaitable[Data]]


class LostLease(Exception):
    """调用方必须回滚业务效果。"""


class TemporaryFailure(Exception):
    """依赖暂时不可用，可按队列的退避规则重试。"""


@dataclass(frozen=True)
class Job:
    id: UUID
    kind: str
    payload: Data
    attempt: int
    claim_id: int
    trace: Trace


async def enqueue(
    conn: AsyncConnection, kind: str, key: str, payload: Data, trace: Trace
) -> UUID | None:
    """只在实际插入时唤醒任务进程。已存在同键在途任务时返回空。"""
    job_id: UUID | None = await conn.scalar(
        text("""
        INSERT INTO platform.job (kind,dedup_key,payload,request_id,trace_id)
        VALUES (:kind,:key,CAST(:payload AS jsonb),:request_id,:trace_id)
        ON CONFLICT (kind,dedup_key) WHERE state IN ('queued','running')
        DO NOTHING RETURNING id
    """),
        {
            "kind": kind,
            "key": key,
            "payload": json.dumps(payload),
            "request_id": trace.request_id,
            "trace_id": trace.trace_id,
        },
    )
    if job_id:
        await conn.execute(text("NOTIFY platform_job"))
    return job_id


async def claim(engine: AsyncEngine, kinds: set[str], heavy: set[str], limit: int) -> Job | None:
    """只选当前进程能处理的种类。重查询的余量检查和占用在同一把事务锁内。"""
    async with engine.begin() as conn:
        if heavy:
            gate = await conn.scalar(text("SELECT pg_try_advisory_xact_lock(9321, 1)"))
            if (
                not gate
                or (
                    await conn.scalar(
                        text("""
                SELECT count(*) FROM platform.job WHERE kind=ANY(:heavy)
                AND state='running' AND lease_until>clock_timestamp()
            """),
                        {"heavy": list(heavy)},
                    )
                )
                >= limit
            ):
                kinds = kinds - heavy
        if not kinds:
            return None
        row = (
            await conn.execute(
                text("""
            WITH candidate AS (
                SELECT id FROM platform.job
                WHERE kind=ANY(:kinds) AND (
                    (state='queued' AND run_at<=clock_timestamp()) OR
                    (state='running' AND lease_until<=clock_timestamp()))
                ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE platform.job j SET state='running', claim_id=claim_id+1,
                attempts=attempts+1, lease_until=clock_timestamp()+interval '60 seconds'
            FROM candidate WHERE j.id=candidate.id
            RETURNING j.id,kind,payload,attempts,claim_id,request_id,trace_id
        """),
                {"kinds": list(kinds)},
            )
        ).one_or_none()
    if not row:
        return None
    return Job(
        row.id,
        row.kind,
        row.payload,
        row.attempts,
        row.claim_id,
        Trace(str(row.request_id), row.trace_id),
    )


# 所有权检查与更新必须是同一条语句，不能用事务开始时刻代替数据库实时时钟。
_OWNED = """
    WHERE id=:id AND state='running' AND claim_id=:claim_id AND lease_until>clock_timestamp()
    RETURNING id
"""


async def _update(conn: AsyncConnection, job: Job, assignment: str, **values: Any) -> None:
    """assignment 只由下方的固定语句提供，所有业务值使用绑定参数。"""
    updated = await conn.scalar(
        text("UPDATE platform.job SET " + assignment + _OWNED),
        {"id": job.id, "claim_id": job.claim_id, **values},
    )
    if updated is None:
        raise LostLease(job.id)


async def renew(engine: AsyncEngine, job: Job) -> None:
    """一次续租延续 60 秒，已经过期的持有者不能复活自己。"""
    async with engine.begin() as conn:
        await _update(conn, job, "lease_until=clock_timestamp()+interval '60 seconds'")


async def finish(engine: AsyncEngine, job: Job, write: Write) -> None:
    """业务写完再检查领取代号和租期，失去租约时撤销整个事务。"""
    async with engine.begin() as conn:
        result = await write(conn)
        await _update(
            conn,
            job,
            """
            state='succeeded', result=CAST(:result AS jsonb), lease_until=NULL, error=NULL
        """,
            result=json.dumps(result),
        )


async def fail(engine: AsyncEngine, job: Job, error: Exception) -> None:
    """只保存错误种类，调用栈留在带追踪号的日志中。"""
    delays = (10, 60, 300)
    state, delay = "failed", 0
    if isinstance(error, TemporaryFailure):
        if job.attempt <= len(delays):
            state, delay = "queued", delays[job.attempt - 1]
        else:
            state = "manual"
    async with engine.begin() as conn:
        await _update(
            conn,
            job,
            """
            state=:state, lease_until=NULL, error=:error,
            run_at=clock_timestamp()+make_interval(secs=>:delay)
        """,
            state=state,
            delay=delay,
            error=type(error).__name__,
        )


async def backlog(engine: AsyncEngine) -> list[JobBacklog]:
    """排队等待时间自首次入队算起，重试只统计未处理完的任务。"""
    async with engine.connect() as conn:
        rows = await conn.execute(
            text("""
            SELECT kind, count(*) FILTER (WHERE state='queued') AS queued,
                greatest(0,floor(extract(epoch FROM clock_timestamp() -
                    min(created_at) FILTER (WHERE state='queued')))) AS "oldestSeconds",
                sum(greatest(0,attempts-1)) AS retries,
                count(*) FILTER (WHERE state='manual') AS manual
            FROM platform.job WHERE state IN ('queued','running','manual')
            GROUP BY kind ORDER BY kind
        """)
        )
        return [JobBacklog.model_validate(row) for row in rows.mappings()]


@dataclass(frozen=True)
class Schedule:
    """每日时刻默认 UTC，需要业务日的任务按当前设置换算。固定间隔从 Unix 纪元起算。"""

    kind: str
    key: str
    every: timedelta | time
    zone: Callable[[AsyncConnection], Awaitable[str | None]] | None = None

    def latest(self, now: datetime, zone: str | None = None) -> datetime:
        if isinstance(self.every, time):
            local = now.astimezone(ZoneInfo(zone) if zone else UTC)
            due = datetime.combine(local.date(), self.every, local.tzinfo)
            return (due if due <= local else due - timedelta(days=1)).astimezone(UTC)
        start = datetime(1970, 1, 1, tzinfo=UTC)
        return now - (now - start) % self.every


async def schedule(engine: AsyncEngine, entries: list[Schedule], now: datetime) -> None:
    """先推进最近到点时刻。旧任务还在途时也提交进度，避免之后补跑。"""
    for entry in entries:
        async with engine.begin() as conn:
            due = entry.latest(now, await entry.zone(conn) if entry.zone else None)
            params = {"kind": entry.kind, "key": entry.key, "due": due}
            advanced = await conn.scalar(
                text("""
                INSERT INTO platform.job_schedule AS s (kind,dedup_key,last_due)
                VALUES (:kind,:key,:due)
                ON CONFLICT(kind,dedup_key) DO UPDATE SET last_due=excluded.last_due
                WHERE s.last_due IS NULL OR s.last_due<excluded.last_due
                RETURNING id
            """),
                params,
            )
            if advanced:
                await enqueue(
                    conn,
                    entry.kind,
                    entry.key,
                    {"due": due.isoformat()},
                    Trace(str(uuid7()), trace_id("")),
                )
