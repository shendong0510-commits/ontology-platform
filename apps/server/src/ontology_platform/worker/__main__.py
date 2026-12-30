"""与服务进程共用配置和追踪格式，按种类登记业务处理函数。"""

import asyncio
from datetime import time, timedelta
from functools import partial

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ..infra.config import ServiceSettings, startup
from ..infra.context import RequestContext
from ..infra.database import create_pool
from ..infra.idempotency import expire
from ..infra.jobs import Data, Job, Schedule, Write
from ..modules.access import api as access
from ..modules.actions import api as actions
from ..modules.consumers import api as consumers
from ..modules.data import api as data
from ..modules.health import api as health
from ..modules.logic import api as logic
from ..modules.ontology import api as ontology
from ..modules.query import api as query
from ..modules.release import api as release
from .runner import Handler, run


async def maintain_partitions(job: Job) -> Write:
    """任务进程只通过受限函数建分区。"""

    async def write(conn: AsyncConnection) -> Data:
        await conn.execute(text("SELECT audit.ensure_partitions()"))
        await query.maintain_partitions(conn)
        return job.payload

    return write


async def cleanup(job: Job) -> Write:
    """每日按数据库时间清理幂等引用。"""
    return expire


async def rollup(job: Job) -> Write:
    return query.rollup


async def cleanup_access(job: Job) -> Write:
    """每天清理到期的待加入成员、登录尝试和会话。"""

    async def write(conn: AsyncConnection) -> Data:
        await consumers.expire_changes(conn)
        return await access.expire_pending(conn, RequestContext(job.trace))

    return write


async def serve(settings: ServiceSettings, probe: data.Probe) -> None:
    """任务进程独立持有平台库和湖表读取池。"""
    engine = create_pool(settings)
    uses = ontology.PublishedTableUses()
    connections = data.Connections(engine, probe, uses=uses)
    catalog = data.Catalog(engine, probe, uses, specs=ontology.PublishedTableSpecs())
    gate = data.SnapshotGate(catalog, ontology.current_release)
    functions = logic.Registration(
        logic.Repository(settings.function_repository, settings.function_artifacts),
        partial(query.describe_view, probe),
    )
    checks = health.CheckTasks(catalog, functions.check_function)
    handlers = {
        actions.NOTIFY_JOB: Handler(actions.deliver_notification),
        **{"deliver." + topic: Handler(release.deliver_notification) for topic in release.TOPICS},
        release.REMINDERS: Handler(release.reminders),
        data.SYNC_JOB: Handler(data.Synchronizer(engine, probe, uses=uses).prepare),
        data.SCHEDULE_JOB: Handler(data.schedule_catalogs),
        data.PROBE_JOB: Handler(connections.prepare_probe),
        data.POLL_JOB: Handler(gate.prepare),
        data.OBSERVE_JOB: Handler(gate.prepare),
        data.GATE_JOB: Handler(gate.prepare, heavy=True),
        data.USES_JOB: Handler(gate.prepare, heavy=True),
        data.COVERAGE_JOB: Handler(gate.prepare, heavy=True),
        data.COUNT_JOB: Handler(gate.prepare, heavy=True),
        health.FULL_JOB: Handler(checks.prepare, heavy=True),
        health.TABLE_CHANGED: Handler(checks.prepare),
        health.DAILY_JOB: Handler(checks.prepare),
        "audit.partitions": Handler(maintain_partitions),
        "idempotency.expire": Handler(cleanup),
        "access.expire": Handler(cleanup_access),
        query.ROLLUP_JOB: Handler(rollup),
    }
    schedules = [
        Schedule(data.SCHEDULE_JOB, "enabled", timedelta(minutes=10)),
        Schedule(data.POLL_JOB, "current", timedelta(minutes=1)),
        Schedule(query.ROLLUP_JOB, "closed", timedelta(minutes=5)),
        Schedule("audit.partitions", "daily", time(0)),
        Schedule("idempotency.expire", "daily", time(1)),
        Schedule("access.expire", "daily", time(2)),
        Schedule(health.DAILY_JOB, "daily", time(3)),
        Schedule(release.REMINDERS, "daily", time(9), zone=access.business_timezone),
    ]
    try:
        async with probe.stack:
            await run(engine, settings, handlers, schedules)
    finally:
        await engine.dispose()


async def main() -> None:
    """配置不完整时在建立连接和领取任务前退出。"""
    await serve(startup(), data.Probe())


if __name__ == "__main__":
    asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop)
