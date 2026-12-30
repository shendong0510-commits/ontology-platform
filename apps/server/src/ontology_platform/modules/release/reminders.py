"""停用期限跟随正式发布。每日只登记已到期的最近一轮，避免恢复时补发积压提醒。"""

from datetime import date, datetime, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs, outbox
from ...infra.idempotency import Data
from ..access import api as access
from ..consumers import api as consumers
from ..ontology import api as ontology

REMINDERS = "release.deprecation_reminders"
NOTICE = "release.deprecation"


def _deadlines(graph: ontology.DefinitionGraph) -> dict[UUID, tuple[UUID, date]]:
    return {
        UUID(item["stableId"]): (
            UUID(doc["domainId"]),
            date.fromisoformat(item["deprecation"]["deadline"]),
        )
        for doc in graph.documents.values()
        for item in (doc, *doc.get("properties", []))
        if item.get("status") == "deprecated"
    }


async def sync_notices(
    conn: AsyncConnection, before: ontology.DefinitionGraph, after: ontology.DefinitionGraph
) -> None:
    old, current = _deadlines(before), _deadlines(after)
    if removed := old.keys() - current.keys():
        await conn.execute(
            text(
                "DELETE FROM platform.deprecation_notice WHERE stable_id=ANY(CAST(:ids AS uuid[]))"
            ),
            {"ids": sorted(removed)},
        )
    changed = [
        {"id": key, "domain": domain, "deadline": deadline, "next": deadline - timedelta(days=7)}
        for key, (domain, deadline) in current.items()
        if old.get(key) != (domain, deadline)
    ]
    if changed:
        await conn.execute(
            text("""
            INSERT INTO platform.deprecation_notice(stable_id,domain_id,deadline,next_round,next_on)
            VALUES (:id,:domain,:deadline,-1,:next)
            ON CONFLICT (stable_id) DO UPDATE SET domain_id=excluded.domain_id,deadline=excluded.deadline,
                next_round=-1,next_on=excluded.next_on
        """),
            changed,
        )


async def recipients(conn: AsyncConnection, items: dict[UUID, UUID]) -> dict[UUID, set[UUID]]:
    """同一人可能同时负责多个应用及业务域。"""
    recipients = await consumers.opened_owners(conn, set(items))
    if items:
        owners = await access.domain_owners(conn, set(items.values()))
        for item, domain in items.items():
            recipients.setdefault(item, set()).add(owners[domain])
    return recipients


async def reminders(job: jobs.Job) -> jobs.Write:
    async def write(conn: AsyncConnection) -> Data:
        await ontology.lock_head_shared(conn)
        await access.lock_generation_shared(conn)
        zone = ZoneInfo(await access.business_timezone(conn) or "UTC")
        today = datetime.fromisoformat(job.payload["due"]).astimezone(zone).date()
        rows = (
            await conn.execute(
                text("""
            SELECT stable_id,domain_id,deadline,next_round FROM platform.deprecation_notice
            WHERE next_on<=:today ORDER BY next_on,stable_id FOR UPDATE
        """),
                {"today": today},
            )
        ).all()
        targets = await recipients(conn, {row.stable_id: row.domain_id for row in rows})
        updates = []
        for row in rows:
            number = max(row.next_round, (today - row.deadline).days // 7)
            event = f"{row.stable_id}/{row.deadline}/{number}"
            payload = {
                "stableId": str(row.stable_id),
                "deadline": row.deadline.isoformat(),
                "round": number,
            }
            for member in sorted(targets[row.stable_id]):
                await outbox.send(conn, outbox.Message(NOTICE, event, member, payload), job.trace)
            updates.append(
                {
                    "id": row.stable_id,
                    "round": number + 1,
                    "next": row.deadline + timedelta(weeks=number + 1),
                }
            )
        if updates:
            await conn.execute(
                text("""
                UPDATE platform.deprecation_notice SET next_round=:round,next_on=:next WHERE stable_id=:id
            """),
                updates,
            )
        return {"definitions": len(rows)}

    return write
