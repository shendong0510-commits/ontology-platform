"""只记录操作和摘要，不保存业务正文。"""

from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from .context import RequestContext
from .errors import DomainError


async def append(
    conn: AsyncConnection,
    context: RequestContext,
    *,
    operation: str,
    object_ref: str,
    decision: str,
    reason: str,
    system_actor: str | None = None,
    effective_actor: UUID | None = None,
    before_digest: str | None = None,
    after_digest: str | None = None,
) -> tuple[datetime, UUID]:
    """加入调用方事务，返回包含分区键的完整引用。"""
    row = (
        await conn.execute(
            text("""
            INSERT INTO audit.record (
                actor, effective_actor, application, operation, object_ref,
                before_digest, after_digest, decision, reason, request_id, trace_id
            ) VALUES (
                :actor, :effective_actor, :application, :operation, :object_ref,
                :before_digest, :after_digest, :decision, :reason, :request_id, :trace_id
            ) RETURNING occurred_at, id
        """),
            {
                "actor": system_actor or (str(context.actor) if context.actor else None),
                "effective_actor": effective_actor or context.actor,
                "application": context.application,
                "operation": operation,
                "object_ref": object_ref,
                "before_digest": before_digest,
                "after_digest": after_digest,
                "decision": decision,
                "reason": reason,
                "request_id": UUID(context.trace.request_id),
                "trace_id": context.trace.trace_id,
            },
        )
    ).one()
    return row.occurred_at, row.id


async def check_partitions(engine: AsyncEngine) -> None:
    """验证下月表已挂到审计父表，单纯存在同名表不能算就绪。"""
    async with engine.connect() as conn:
        ready = await conn.scalar(
            text("""
            SELECT EXISTS (
                SELECT 1 FROM pg_inherits
                WHERE inhparent='audit.record'::regclass
                AND inhrelid=to_regclass('audit.record_' || to_char(
                    clock_timestamp() AT TIME ZONE 'UTC' + interval '1 month','YYYYMM'))
            )
        """)
        )
        if not ready:
            raise DomainError("dependency_unavailable", "下月审计分区尚未就绪，请检查维护任务。")
