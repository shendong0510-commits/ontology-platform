"""站内收件箱。投递资格由各主题在同一结果事务中复核。"""

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from .outbox import Message


async def deliver(tx: AsyncConnection, message: Message, body: str, link: str) -> None:
    """事件身份来自待发消息。重复投递不能更新正文、送达时间或已读状态。"""
    if not body.strip() or not link or link.startswith("/") or ":" in link or "\\" in link:
        raise ValueError("请提供通知正文和站内相对路径。")
    await tx.execute(
        text("""
        INSERT INTO platform.inbox_message(topic,event,recipient,body,link)
        VALUES (:topic,:event,:recipient,:body,:link)
        ON CONFLICT (topic,event,recipient) DO NOTHING
    """),
        {
            "topic": message.topic,
            "event": message.event,
            "recipient": message.recipient,
            "body": body,
            "link": link,
        },
    )
