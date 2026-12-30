"""按工具调用计数。读取哪些资源由回执单独记账。"""

import logging
from datetime import UTC

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine

from ...infra.context import RequestContext

logger = logging.getLogger(__name__)


async def record_call(engine: AsyncEngine, ctx: RequestContext, tool: str, result: str) -> None:
    """一次有效应用请求计一次。失败的业务事务已经结束，计数用独立事务。"""
    if ctx.application is None:
        return
    try:
        async with engine.begin() as tx:
            await tx.execute(
                text("""
                    INSERT INTO platform.call_daily (application,day,tool,result,calls)
                    VALUES (:app,:day,:tool,:result,1)
                    ON CONFLICT (application,day,tool,result)
                    DO UPDATE SET calls = call_daily.calls + 1
                """),
                {
                    "app": ctx.application,
                    "day": ctx.clock().astimezone(UTC).date(),
                    "tool": tool,
                    "result": result,
                },
            )
    except SQLAlchemyError as exc:
        # 计数失败不能把已提交的调用报告为失败，特别是行动提交。
        logger.error("工具调用计数失败 %s %s", tool, type(exc).__name__)
