"""工作台站内消息和行动投递。重试只操作待发消息对应的任务。"""

from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import inbox, jobs, outbox
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from ..ontology import api as ontology
from .visibility import VISIBLE, visible_scope

NOTIFY_JOB = "deliver.action.notify"

# 各业务主题先按当前权限筛选，列表、计数和标记已读复用同一个范围。
_OWN = f"""
    i.recipient=:member
    AND (i.topic<>ALL(CAST(:scoped_topics AS text[])) OR i.id=ANY(CAST(:visible_messages AS uuid[])))
    AND (i.topic!='action.notify' OR EXISTS (
        SELECT 1 FROM platform.action_operation o
        WHERE o.id=CAST(CASE WHEN i.topic='action.notify' THEN i.event END AS uuid)
          AND {VISIBLE}
    ))
"""


async def eligible(tx: AsyncConnection, message: outbox.Message) -> bool:
    if message.topic != "action.notify":
        return False
    release = await ontology.lock_head_shared(tx)
    await access.lock_generation_shared(tx)
    ctx = await access.member_context(tx, message.recipient)
    if not ctx.actor:
        return False
    ctx.release = release
    graph = await ontology.definition_graph(tx, release)
    return bool(
        await tx.scalar(
            text(f"""
        SELECT 1 FROM platform.action_operation o
        WHERE o.id=:id AND o.status='applied' AND {VISIBLE}
    """),
            {**visible_scope(ctx, graph), "id": UUID(message.event)},
        )
    )


async def send(tx: AsyncConnection, message: outbox.Message) -> None:
    await inbox.deliver(tx, message, message.payload["body"], message.payload["link"])


async def deliver_notification(job: jobs.Job) -> jobs.Write:
    deliver = await outbox.Delivery(eligible, send).prepare(job)

    async def write(tx: AsyncConnection) -> Data:
        try:
            return await deliver(tx)
        except jobs.LostLease, jobs.TemporaryFailure:
            raise
        except Exception as error:
            # 限次重试后交由管理员补发，避免消息长期显示待发。
            raise jobs.TemporaryFailure from error

    return write


async def messages(
    tx: AsyncConnection,
    ctx: RequestContext,
    scope: Data,
    cursor: Cursor,
    size: int | None,
    token: str | None,
) -> Data:
    limit = page_size(size)
    args = {**scope, "member": ctx.actor, "size": limit + 1}
    after = ""
    if token:
        when, ref = await cursor.read(token)
        args.update(when=datetime.fromisoformat(when), ref=UUID(ref))
        after = "AND (i.delivered_at,i.id)<(:when,:ref)"
    rows = await tx.execute(
        text(f"""
        SELECT i.id,i.body,i.link,i.delivered_at,i.read_at
        FROM platform.inbox_message i WHERE {_OWN} {after}
        ORDER BY i.delivered_at DESC,i.id DESC LIMIT :size
    """),
        args,
    )
    items = [
        {
            "id": str(r.id),
            "body": r.body,
            "link": r.link,
            "deliveredAt": r.delivered_at.isoformat(),
            **({"readAt": r.read_at.isoformat()} if r.read_at else {}),
        }
        for r in rows
    ]
    result = cursor.page(items, limit, ["deliveredAt", "id"])
    result["unread"] = await tx.scalar(
        text(f"""
        SELECT count(*) FROM platform.inbox_message i WHERE i.read_at IS NULL AND {_OWN}
    """),
        args,
    )
    return result


async def mark(tx: AsyncConnection, ctx: RequestContext, scope: Data, message: UUID | None) -> int:
    args = {**scope, "member": ctx.actor, "id": message}
    only = "AND i.id=:id" if message else ""
    rows = await tx.execute(
        text(f"""
        UPDATE platform.inbox_message i SET read_at=clock_timestamp()
        WHERE i.read_at IS NULL AND {_OWN} {only}
    """),
        args,
    )
    if (
        message
        and not rows.rowcount
        and not await tx.scalar(
            text(f"""
        SELECT 1 FROM platform.inbox_message i WHERE i.id=:id AND {_OWN}
    """),
            args,
        )
    ):
        raise DomainError("not_found")
    return rows.rowcount


async def deliveries(
    tx: AsyncConnection, ids: list[str], *, detail: bool = False
) -> dict[str, Data]:
    """状态从待发消息、任务和收件箱联合计算。列表只取每种状态的数量。"""
    results: dict[str, Data] = {
        k: {
            "progress": {
                "total": 0,
                "pending": 0,
                "delivered": 0,
                "read": 0,
                "failed": 0,
                "cancelled": 0,
            },
            "notifications": [],
        }
        for k in ids
    }
    if not ids:
        return results
    state = """
        SELECT o.event,o.recipient,i.delivered_at,i.read_at,
          CASE WHEN o.skipped_at IS NOT NULL THEN 'cancelled'
               WHEN i.read_at IS NOT NULL THEN 'read'
               WHEN i.id IS NOT NULL THEN 'delivered'
               WHEN EXISTS(SELECT 1 FROM platform.job j WHERE j.kind=:kind
                           AND j.dedup_key=CAST(o.id AS text) AND j.state='manual') THEN 'failed'
               ELSE 'pending' END AS status
        FROM platform.outbox o
        LEFT JOIN platform.inbox_message i USING (topic,event,recipient)
        WHERE o.topic='action.notify' AND o.event=ANY(CAST(:ids AS text[]))
    """
    statement = (
        f"""SELECT t.*,m.name,1 AS amount FROM ({state}) t
        JOIN platform.member m ON m.id=t.recipient ORDER BY m.name,t.recipient"""
        if detail
        else f"SELECT event,status,count(*) AS amount FROM ({state}) t GROUP BY event,status"
    )
    rows = await tx.execute(text(statement), {"ids": ids, "kind": NOTIFY_JOB})
    for row in rows:
        result = results[row.event]
        result["progress"]["total"] += row.amount
        result["progress"][row.status] += row.amount
        if detail:
            notification = {"recipient": row.name, "status": row.status}
            if row.delivered_at:
                notification["deliveredAt"] = row.delivered_at.isoformat()
            if row.read_at:
                notification["readAt"] = row.read_at.isoformat()
            result["notifications"].append(notification)
    return results
