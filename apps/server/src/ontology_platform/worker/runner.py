"""在事务外运行处理函数，最后才开启提交业务结果的事务。"""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import psycopg
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine

from ..infra import jobs
from ..infra.clock import now
from ..infra.config import ServiceSettings
from ..infra.tracing import current_trace

logger = logging.getLogger(__name__)
POLL_SECONDS = 5


@dataclass(frozen=True)
class Handler:
    prepare: Callable[[jobs.Job], Awaitable[jobs.Write]]
    heavy: bool = False


def _disconnected(error: BaseException | None) -> bool:
    """连接池会包装驱动异常。断开套接字时可能收不到 PostgreSQL 错误码。"""
    if isinstance(error, DBAPIError):
        if error.connection_invalidated:
            return True
        error = error.orig
    if not isinstance(error, psycopg.OperationalError):
        return False
    code = error.sqlstate
    return code is None or code.startswith("08") or code in {"57P01", "57P02", "57P03"}


async def _heartbeat(engine: AsyncEngine, job: jobs.Job) -> None:
    """在独立连接上续租，失败时由执行进程放弃工作。"""
    while True:
        await asyncio.sleep(20)
        await jobs.renew(engine, job)


async def execute(engine: AsyncEngine, job: jobs.Job, handler: Handler) -> None:
    """业务错误按失败策略落库。取消和租约丢失不改队列，留给下一次领取。"""
    token = current_trace.set(job.trace)

    async def work() -> None:
        try:
            write = await handler.prepare(job)
            await jobs.finish(engine, job, write)
        except jobs.LostLease:
            raise
        except Exception as error:
            # 提交结果可能已生效。重新领取只看库里的状态和租约。
            if _disconnected(error):
                raise
            logger.exception("任务执行失败 %s", job.id)
            await jobs.fail(engine, job, error)

    tasks = [asyncio.create_task(work()), asyncio.create_task(_heartbeat(engine, job))]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except jobs.LostLease:
        logger.warning("任务租约已失效 %s", job.id)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        current_trace.reset(token)


async def run(
    engine: AsyncEngine,
    settings: ServiceSettings,
    handlers: dict[str, Handler],
    schedules: list[jobs.Schedule],
) -> None:
    """专用连接接收事务提交后的通知，空闲每五秒重新扫描一次。"""
    heavy = {kind for kind, handler in handlers.items() if handler.heavy}

    async def poll(listener: psycopg.AsyncConnection) -> None:
        while True:
            await jobs.schedule(engine, schedules, now())
            job = await jobs.claim(engine, set(handlers), heavy, settings.heavy_limit)
            if job:
                await execute(engine, job, handlers[job.kind])
            else:
                async for _ in listener.notifies(timeout=POLL_SECONDS, stop_after=1):
                    pass

    started = False
    while True:
        try:
            async with await psycopg.AsyncConnection.connect(
                host=settings.host,
                port=settings.port,
                user=settings.user,
                dbname=settings.name,
                password=settings.password_file.get_secret_value(),
                autocommit=True,
            ) as listener:
                await listener.execute("LISTEN platform_job")
                started = True
                await poll(listener)
        except (psycopg.OperationalError, DBAPIError) as error:
            # 首次连接和订阅失败仍在启动时报告，运行中断线后才重连。
            if not started or not _disconnected(error):
                raise
            logger.warning("平台库连接中断，%s 秒后重新监听并扫描任务", POLL_SECONDS)
            await asyncio.sleep(POLL_SECONDS)
