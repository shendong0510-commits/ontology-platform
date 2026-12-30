"""目录、设置和核验共用同一组任务名。观察和通知都随业务事务提交。"""

from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.tracing import Trace

POLL_JOB = "data.poll_main"
OBSERVE_JOB = "data.observe_table"
GATE_JOB = "data.gate_table"
USES_JOB = "data.table_uses_changed"
COVERAGE_JOB = "data.refresh_coverage"
COUNT_JOB = "data.exact_count"


async def request_poll(conn: AsyncConnection, trace: Trace) -> None:
    """合并在途轮询，提交请求无需等待下次定时调度。"""
    await jobs.enqueue(conn, POLL_JOB, "current", {}, trace)


async def changed(conn: AsyncConnection, trace: Trace, table: UUID, **payload: object) -> None:
    """只传观察与结论，定义、样例和通知权限留给健康检查。"""
    await jobs.enqueue(
        conn,
        "health.table_changed",
        f"{table}:{payload.get('snapshotId')}:{payload.get('digest')}:{payload['state']}",
        {"tableId": str(table), **payload},
        trace,
    )
