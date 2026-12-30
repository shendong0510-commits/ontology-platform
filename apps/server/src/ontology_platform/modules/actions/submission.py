"""确认后的提交与查证。发布、授权、意图和对象按固定次序串行化。"""

from dataclasses import replace
from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import canonical, idempotency
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data, Reference
from ..access import api as access
from ..ontology import api as ontology
from ..query import api as query
from . import operations
from .apply import apply_action


class Submissions:
    def __init__(self, reader: query.ObjectReader, resolver: access.ApplicationResolver):
        self.reader = reader
        self.resolver = resolver

    async def authorize(self, tx: AsyncConnection, ctx: RequestContext) -> RequestContext:
        if not ctx.actor:
            raise DomainError("unauthenticated")
        ctx.release = await ontology.lock_head_shared(tx)
        ctx.authz_generation = await access.lock_generation_shared(tx)
        if ctx.application is None:
            actor = ctx.actor
            await access.read_access(tx, ctx)
            access.web_only(ctx)
            if actor != ctx.actor:
                raise DomainError("forbidden")
            return ctx
        if (
            not ctx.client_id
            or not ctx.authorization
            or not {"platform:read", "platform:submit"} <= ctx.scopes
        ):
            raise DomainError("forbidden")
        member = await access.member_context(tx, ctx.actor, trace=ctx.trace)
        app = await self.resolver(tx, ctx.client_id)
        if (
            not member.actor
            or not app
            or app.id != ctx.application
            or not app.active
            or app.valid_after != ctx.authorization.valid_after
            or app.purpose != "submit"
            or ctx.authorization.purpose != "submit"
            or not any("submit" in grant.operations for grant in app.resources.values())
        ):
            raise DomainError("forbidden")
        return replace(
            member,
            release=ctx.release,
            clock=ctx.clock,
            authorization=app,
            application=ctx.application,
            client_id=ctx.client_id,
            scopes=ctx.scopes,
        )

    def check_ontology(self, request: Data) -> None:
        if not self.reader.ontology_id:
            raise DomainError("dependency_unavailable")
        if request["ontology"] != self.reader.ontology_id:
            raise DomainError("invalid_input", "请核对本体 ID。")

    async def submit(
        self, ctx: RequestContext, request: Data, key: str, *, agent: bool = False
    ) -> idempotency.Result:
        if (
            not key.strip()
            or type(request["version"]) not in (int, str)
            or type(request["object"]) not in (int, str)
        ):
            raise DomainError("invalid_input")
        if (
            ("run" in request) != ("evidence" in request)
            or agent
            and "run" not in request
            or ctx.application is None
            and "run" in request
        ):
            raise DomainError("invalid_input", "Agent 提交请同时提供运行编号和依据的回执。")
        business = {k: v for k, v in request.items() if k != "attemptId"}
        call = Attempt(self, request, "agent" if agent else query.origin(ctx))
        operation = idempotency.Operation(
            "action.submit", call.authorize, call.apply, call.render, call.lock
        )
        try:
            result = await operation.run(self.reader.engine, ctx, key, business)
        except SQLAlchemyError as exc:
            raise DomainError("dependency_unavailable") from exc
        return replace(result, replayed=call.result is None)

    async def lock_intent(
        self, tx: AsyncConnection, ctx: RequestContext, intent: str
    ) -> RequestContext:
        """提交与查证共用锁序。即使尚无操作行，也须等同一成员、应用的原意图事务结束。"""
        actor = await self.authorize(tx, ctx)
        identity = canonical.digest([str(actor.actor), str(actor.application), intent])
        await tx.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:value,0))"),
            {"value": "action-intent:" + identity},
        )
        return actor

    async def check(self, ctx: RequestContext, request: Data) -> Data:
        """在提交所用的主库查原意图。查不到时只证明本次锁后核实时刻尚无记录。"""
        async with self.reader.engine.begin() as tx:
            await tx.execute(text("SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ WRITE"))
            actor = await self.lock_intent(tx, ctx, request["intentId"])
            self.check_ontology(request)
            # 锁等待前的事务时钟和语句快照都可能过时。先取数据库实时时钟，再另起语句查记录。
            checked_at = await tx.scalar(text("SELECT clock_timestamp()"))
            row = await operations.find(tx, actor, request["intentId"])
            if not row:
                return {"status": "unknown", "checkedAt": checked_at.isoformat()}
            result = await operations.replay(tx, actor, self.reader, row)
            attempts = await tx.scalars(
                text("""
                SELECT attempt_id FROM platform.action_attempt WHERE operation_id=:id
                ORDER BY received_at,attempt_id
            """),
                {"id": row["id"]},
            )
            ctx.release = row["release"]
            return {**result, "attempts": list(attempts)}


class Attempt:
    """只属于本次请求。共享幂等表中只写操作号，不缓存含有业务值的回包。"""

    def __init__(self, service: Submissions, request: Data, source: str):
        self.service = service
        self.request = request
        self.source = source
        self.result: Data | None = None
        self.expiry: datetime | None = None
        self.actor: RequestContext

    async def lock(self, tx: AsyncConnection, ctx: RequestContext) -> None:
        self.actor = await self.service.lock_intent(tx, ctx, self.request["intentId"])

    async def authorize(self, tx: AsyncConnection, ctx: RequestContext) -> None:
        self.service.check_ontology(self.request)

    async def apply(self, tx: AsyncConnection, ctx: RequestContext, params: Data) -> Reference:
        digest = canonical.digest(params)
        row = await operations.find(tx, self.actor, self.request["intentId"])
        if row:
            if row["digest"] != digest:
                raise DomainError("state_conflict")
            return Reference({"operationId": str(row["id"])}, 200, row["release"])
        self.result, self.expiry = await apply_action(
            tx, self.actor, self.service.reader, self.request, self.source, digest
        )
        return Reference({"operationId": self.result["operationId"]}, 200, ctx.release)

    async def render(self, tx: AsyncConnection, ctx: RequestContext, ref: Data) -> Data:
        operation = UUID(ref["operationId"])
        result = self.result
        if result is None:
            row = await operations.find(tx, self.actor, self.request["intentId"])
            if not row or row["id"] != operation:
                raise DomainError("not_found")
            result = await operations.replay(tx, self.actor, self.service.reader, row)
        await operations.attempt(
            tx, self.actor, operation, self.request["attemptId"], self.result is None
        )
        if self.expiry is not None and not await tx.scalar(
            text("SELECT clock_timestamp() < :expires"), {"expires": self.expiry}
        ):
            raise DomainError("confirmation_invalid")
        return result
