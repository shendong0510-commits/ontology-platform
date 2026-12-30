"""同一主题、事件和收件方只排一次投递任务，失败只重试投递。"""

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from .jobs import Data, Job, Write, enqueue
from .tracing import Trace


@dataclass(frozen=True)
class Message:
    topic: str
    event: str
    recipient: UUID
    payload: Data


async def send(conn: AsyncConnection, message: Message, trace: Trace) -> None:
    """由业务事务写入消息和对应的投递任务。"""
    ref = await conn.scalar(
        text("""
        INSERT INTO platform.outbox(topic,event,recipient,payload)
        VALUES (:topic,:event,:recipient,CAST(:payload AS jsonb))
        ON CONFLICT (topic,event,recipient) DO NOTHING RETURNING id
    """),
        {
            "topic": message.topic,
            "event": message.event,
            "recipient": message.recipient,
            "payload": json.dumps(message.payload),
        },
    )
    if ref:
        await enqueue(conn, "deliver." + message.topic, str(ref), {"id": str(ref)}, trace)


async def requeue(conn: AsyncConnection, topic: str, event: str, trace: Trace) -> int:
    """只重新排队重试已耗尽、仍未投递或取消的任务，保留原事件和领取代号。"""
    result = await conn.execute(
        text("""
        UPDATE platform.job j SET state='queued',attempts=0,error=NULL,
            run_at=clock_timestamp(),request_id=:request_id,trace_id=:trace_id
        FROM platform.outbox o WHERE o.topic=:topic AND o.event=:event
            AND o.delivered_at IS NULL AND o.skipped_at IS NULL
            AND j.kind=:kind AND j.dedup_key=CAST(o.id AS text) AND j.state='manual'
    """),
        {
            "topic": topic,
            "event": event,
            "kind": "deliver." + topic,
            "request_id": trace.request_id,
            "trace_id": trace.trace_id,
        },
    )
    if result.rowcount:
        await conn.execute(text("NOTIFY platform_job"))
    return result.rowcount


@dataclass(frozen=True)
class Delivery:
    """投递前重查收件资格，失去资格时只标跳过。"""

    eligible: Callable[[AsyncConnection, Message], Awaitable[bool]]
    deliver: Callable[[AsyncConnection, Message], Awaitable[None]]

    async def prepare(self, job: Job) -> Write:
        """收件箱和投递标记在 finish 的事务里一起生效。"""

        async def write(conn: AsyncConnection) -> Data:
            row = (
                await conn.execute(
                    text("""
                SELECT topic,event,recipient,payload FROM platform.outbox
                WHERE id=:id AND delivered_at IS NULL AND skipped_at IS NULL
                FOR UPDATE
            """),
                    job.payload,
                )
            ).one()
            message = Message(*row)
            allowed = await self.eligible(conn, message)
            if allowed:
                await self.deliver(conn, message)
            await conn.execute(
                text("""
                UPDATE platform.outbox SET
                delivered_at=CASE WHEN :allowed THEN clock_timestamp() END,
                skipped_at=CASE WHEN NOT :allowed THEN clock_timestamp() END WHERE id=:id
            """),
                {**job.payload, "allowed": allowed},
            )
            return {"delivered": allowed}

        return write
