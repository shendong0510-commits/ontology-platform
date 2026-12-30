"""管理写入按同一顺序锁授权、复核调用方、核对修订号并记录结果引用。"""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from .directory import web_only
from .facts import read_access
from .identity import bump_generation, lock_generation
from .policy import Operation, ResourceRef, require


def check_revision(expected: int | None, current: int) -> None:
    if expected != current:
        raise DomainError("precondition_failed", revision=current)


def required(value: str, field: str) -> str:
    if not value.strip() or "\x00" in value:
        raise DomainError("invalid_input", fields=[field_error([field], "请填写有效内容。")])
    return value.strip()


@dataclass(frozen=True)
class Change:
    key: UUID | str
    revision: int
    affects_access: bool = True


type Apply = Callable[[AsyncConnection, RequestContext, Data], Awaitable[Change]]


@dataclass(frozen=True)
class Command:
    name: str
    permission: Operation
    apply: Apply

    async def run(
        self, engine: AsyncEngine, ctx: RequestContext, key: str, params: Data
    ) -> idempotency.Result:
        web_only(ctx)
        generation = ctx.authz_generation
        domain = UUID(params["id"]) if self.permission == Operation.MEMBERS else None

        async def lock(conn: AsyncConnection, caller: RequestContext) -> None:
            nonlocal generation
            generation = await lock_generation(conn)

        async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
            # 等待期间可能已被停用、解绑或退出，不能沿用请求开始时的权限。
            current = RequestContext(
                caller.trace, session_digest=caller.session_digest, clock=caller.clock
            )
            current.authz_generation = await read_access(conn, current)
            if not current.actor or current.actor != caller.actor:
                raise DomainError("unauthenticated")
            require(current, self.permission, ResourceRef(domain))

        async def apply(
            conn: AsyncConnection, caller: RequestContext, data: Data
        ) -> idempotency.Reference:
            nonlocal generation
            result = await self.apply(conn, caller, data)
            ref = {"id": str(result.key), "revision": result.revision}
            await audit.append(
                conn,
                caller,
                operation=self.name,
                object_ref=str(result.key),
                decision="allow",
                reason="authorized",
            )
            if result.affects_access:
                generation = await bump_generation(conn, self.name)
            return idempotency.Reference(ref, 200, caller.release)

        async def render(conn: AsyncConnection, caller: RequestContext, ref: Data) -> Data:
            return {"id": ref["id"], "revision": ref["revision"]}

        op = idempotency.Operation(self.name, authorize, apply, render, lock)
        result = await op.run(engine, ctx, key, params)
        ctx.authz_generation = generation
        return result


async def active(conn: AsyncConnection, member: str) -> None:
    if not await conn.scalar(
        text("SELECT 1 FROM platform.member WHERE id=:id AND status='active'"), {"id": member}
    ):
        raise DomainError("state_conflict", "请选择在用成员。")
