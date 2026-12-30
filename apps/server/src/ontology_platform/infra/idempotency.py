"""共享写操作的去重与结果引用。业务模块只传契约指定的参数。"""

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from .canonical import digest
from .context import RequestContext
from .errors import DomainError

type Data = dict[str, Any]
type Check = Callable[[AsyncConnection, RequestContext], Awaitable[None]]


@dataclass(frozen=True)
class Reference:
    ref: Data
    status: int
    release: int


@dataclass(frozen=True)
class Result:
    body: Data
    status: int
    replayed: bool


@dataclass(frozen=True)
class Operation:
    """授权和按引用读取每次都执行。写入只在首次占键成功后执行。"""

    name: str
    authorize: Check
    apply: Callable[[AsyncConnection, RequestContext, Data], Awaitable[Reference]]
    render: Callable[[AsyncConnection, RequestContext, Data], Awaitable[Data]]
    lock: Check | None = None

    def identity(self, ctx: RequestContext, key: str, params: Data) -> Data:
        if ctx.actor is None:
            raise DomainError("unauthenticated")
        if not 1 <= len(key) <= 256:
            raise DomainError("invalid_input", "请提供有效的幂等键。")
        return {
            "actor": ctx.actor,
            "application": ctx.application,
            "operation": self.name,
            "key": key,
            "digest": digest(params),
        }

    async def _existing(
        self, conn: AsyncConnection, ctx: RequestContext, identity: Data
    ) -> Reference | None:
        row = (
            await conn.execute(
                text("""
                SELECT digest,ref,status,release FROM platform.idempotency
                WHERE actor=:actor AND application IS NOT DISTINCT FROM :application
                AND operation=:operation AND key=:key
            """),
                identity,
            )
        ).one_or_none()
        if row is None:
            return None
        if row.digest != identity["digest"]:
            raise DomainError("idempotency_key_reused")
        await self.authorize(conn, ctx)
        return Reference(row.ref, row.status, row.release)

    async def replay(
        self, conn: AsyncConnection, ctx: RequestContext, key: str, params: Data
    ) -> Result | None:
        """耗时预检前按当前权限读取已提交的结果。只适用于能在只读快照内独立授权的操作。"""
        prior = await self._existing(conn, ctx, self.identity(ctx, key, params))
        if prior is None:
            return None
        body = await self.render(conn, ctx, prior.ref)
        ctx.release = prior.release
        return Result(body, prior.status, True)

    async def run(self, engine: AsyncEngine, ctx: RequestContext, key: str, params: Data) -> Result:
        """需要固定次序拿锁的操作先锁资源。提交成功后才改写响应版本。"""
        identity = self.identity(ctx, key, params)
        async with engine.connect() as conn:
            await conn.execution_options(isolation_level="READ COMMITTED")
            async with conn.begin():
                if self.lock:
                    await self.lock(conn, ctx)
                item = await conn.scalar(
                    text("""
                    INSERT INTO platform.idempotency(actor,application,operation,key,digest)
                    VALUES (:actor,:application,:operation,:key,:digest)
                    ON CONFLICT (actor,application,operation,key) DO NOTHING RETURNING id
                """),
                    identity,
                )
                if item is None:
                    # 等待占键者提交后另起语句，读已提交的结果引用。
                    previous = await self._existing(conn, ctx, identity)
                    if previous is None:
                        raise DomainError("state_conflict")
                    reference = previous
                else:
                    await self.authorize(conn, ctx)
                    reference = await self.apply(conn, ctx, params)
                    await conn.execute(
                        text("""
                        UPDATE platform.idempotency SET ref=CAST(:ref AS jsonb),
                            status=:status,release=:release WHERE id=:id
                    """),
                        {
                            "id": item,
                            "ref": json.dumps(reference.ref),
                            "status": reference.status,
                            "release": reference.release,
                        },
                    )
                body = await self.render(conn, ctx, reference.ref)
        ctx.release = reference.release
        return Result(body, reference.status, item is None)


async def expire(conn: AsyncConnection) -> Data:
    """清理超过三十天的记录，使用任务的结果事务。"""
    result = await conn.execute(
        text("""
        DELETE FROM platform.idempotency WHERE created_at<clock_timestamp()-interval '30 days'
    """)
    )
    return {"removed": result.rowcount}
