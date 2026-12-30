"""Doris 只读连接池。查询和取消各用一个连接，取消确认前不归还查询连接。"""

import asyncio
import logging
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any, Literal
from uuid import UUID

from asyncmy.connection import Connection, connect
from asyncmy.cursors import SSCursor
from asyncmy.errors import Error
from asyncmy.pool import Pool, create_pool
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from .config import PasswordFile
from .tracing import Trace

logger = logging.getLogger(__name__)
type Rows = list[tuple[Any, ...]]


class DorisSettings(BaseSettings):
    """按用途配置读取池，写测试表的凭据不进入服务。"""

    model_config = SettingsConfigDict(
        env_prefix="OP_DORIS_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        hide_input_in_errors=True,
    )
    host: str = Field(min_length=1)
    port: int = Field(ge=1, le=65535)
    user: Literal["op_reader"]
    password_file: PasswordFile
    pool_size: int = Field(16, ge=1)
    parallel_pipeline_task_num: int = Field(1, ge=0)
    query_timeout: int = Field(30, ge=1)
    row_limit: int = Field(10_000, ge=1)

    def options(self) -> dict[str, Any]:
        return {
            "host": self.host,
            "port": self.port,
            "user": self.user,
            "password": self.password_file.get_secret_value(),
            "autocommit": True,
            "connect_timeout": 5,
            "init_command": (
                f"SET time_zone='UTC', query_timeout={self.query_timeout}, "
                f"parallel_pipeline_task_num={self.parallel_pipeline_task_num}"
            ),
        }


class RowLimitExceeded(Exception):
    """调用方应缩小查询范围，不能把截断的结果当成完整数据。"""


def trace_comment(trace: Trace) -> str:
    if not re.fullmatch("[a-f0-9]{32}", trace.trace_id):
        raise ValueError("trace_id 格式有误")
    return f"/* trace_id={trace.trace_id}, request_id={UUID(trace.request_id)} */ "


async def _read(
    conn: Connection, sql: str, params: tuple[object, ...], limit: int, describe: bool
) -> Rows:
    # 服务端流式游标读取，最多多看一行以区分恰好达到上限和结果不完整。
    cursor = conn.cursor(SSCursor)
    rows: Rows = []
    try:
        await cursor.execute(sql, params or None)
        if describe:
            # 零行快照查询只取协议列描述，不取业务值。
            return list(cursor.description or ())
        while batch := await cursor.fetchmany(min(512, limit - len(rows) + 1)):
            if len(rows) + len(batch) > limit:
                # SSCursor.close 会先读完剩余数据。超过上限后断开，避免继续拉取。
                conn.close()
                raise RowLimitExceeded(limit)
            rows.extend(batch)
        return rows
    finally:
        if conn.connected:
            await cursor.close()


class DorisReader:
    def __init__(self, pool: Pool, settings: DorisSettings) -> None:
        self._pool = pool
        self._settings = settings

    async def _kill(self, connection_id: int, comment: str) -> None:
        # 独立连接避免池满时所有查询互等取消。
        async with connect(**self._settings.options()) as control, control.cursor() as cursor:
            await cursor.execute(f"{comment}KILL QUERY {connection_id}")

    async def _cancel(self, conn: Connection, task: asyncio.Task[Rows], comment: str) -> None:
        confirmed = False
        try:
            async with asyncio.timeout(3):
                await self._kill(conn.thread_id(), comment)
                # FE 确认 KILL 后还要消费原查询的终态包，下一条查询才能安全复用连接。
                # 等待超时时由 finally 先断开套接字，再取消读任务，避免游标继续排空结果。
                await asyncio.shield(asyncio.gather(task, return_exceptions=True))
                confirmed = True
        except OSError, Error, EOFError:
            logger.warning("Doris 查询取消未确认，已丢弃原连接")
        finally:
            if not confirmed:
                conn.close()
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def query(
        self,
        sql: str,
        params: tuple[object, ...] = (),
        *,
        trace: Trace,
        timeout: float | None = None,
        max_rows: int | None = None,
        describe: bool = False,
    ) -> Rows:
        """从参数化 SQL 读取有限行。调用方可以进一步收紧池的时间和行数上限。"""
        seconds = self._settings.query_timeout if timeout is None else timeout
        limit = self._settings.row_limit if max_rows is None else max_rows
        if (
            not 0 < seconds <= self._settings.query_timeout
            or not 0 < limit <= self._settings.row_limit
        ):
            raise ValueError("Doris 查询时限或行数超出连接池配置")
        comment = trace_comment(trace)
        async with self._pool.acquire() as conn:
            task = asyncio.create_task(_read(conn, comment + sql, params, limit, describe))
            try:
                async with asyncio.timeout(seconds):
                    return await asyncio.shield(task)
            except TimeoutError, asyncio.CancelledError:
                await self._cancel(conn, task, comment)
                raise


@asynccontextmanager
async def open_doris(settings: DorisSettings) -> AsyncIterator[DorisReader]:
    async with create_pool(minsize=1, maxsize=settings.pool_size, **settings.options()) as pool:
        yield DorisReader(pool, settings)
