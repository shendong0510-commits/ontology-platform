"""按任务和当前责任人登记消息。投递、列表、计数和标记已读共用资格判定。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import inbox, jobs, outbox
from ...infra.context import RequestContext
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .changes import DraftContext
from .reminders import NOTICE, recipients
from .review_queue import reviewers

TASK = "change.review"
APPROVED = "change.approved"
REJECTED = "change.rejected"
PUBLISHED = "change.published"
TOPICS = (TASK, APPROVED, REJECTED, PUBLISHED, NOTICE)


async def pending_messages(
    tx: AsyncConnection, ctx: RequestContext, change: UUID, version: int
) -> None:
    rows = (
        await tx.execute(
            text("""
        SELECT t.id,t.domain_id,i.read_domains,s.submitted_by
        FROM platform.approval_task t
        JOIN platform.change_submission s USING (change_id,version)
        JOIN platform.change_submission_item i USING (change_id,version,stable_id)
        WHERE t.change_id=:id AND t.version=:version AND t.status='pending'
    """),
            {"id": change, "version": version},
        )
    ).all()
    routes, _ = await reviewers(tx, ctx, {row.domain_id for row in rows}, set())
    admins = None
    for row in rows:
        owner = routes[row.domain_id].assigned(row.submitted_by, row.read_domains)
        if owner:
            selected = {owner}
        else:
            if admins is None:
                admins = await access.active_admins(tx)
            selected = admins - {row.submitted_by}
        for member in sorted(selected):
            await outbox.send(
                tx,
                outbox.Message(
                    TASK,
                    str(row.id),
                    member,
                    {"changeId": str(change), "version": version, "taskId": str(row.id)},
                ),
                ctx.trace,
            )


async def decision_message(
    tx: AsyncConnection, ctx: RequestContext, change: DraftContext, version: int, status: str
) -> None:
    if ctx.actor != change.author_id:
        await outbox.send(
            tx,
            outbox.Message(
                APPROVED if status == "approved" else REJECTED,
                f"{change.id}/{version}",
                change.author_id,
                {"changeId": str(change.id), "version": version},
            ),
            ctx.trace,
        )


async def _visible(
    tx: AsyncConnection, ctx: RequestContext, message: outbox.Message | None = None
) -> set[UUID]:
    """查一条在途事件或批量查本人的已投递事件。消息内不保存人员名单和资源正文。"""
    if not ctx.actor:
        return set()
    # 消息只认同一收件人、同一事件的原始登记。未落箱的用待发标识。
    selector = "o.topic=:topic AND o.event=:event" if message else "i.id IS NOT NULL"
    rows = (
        await tx.execute(
            text(f"""
        SELECT coalesce(i.id,o.id) AS id,o.topic,
               t.domain_id AS task_domain,s.submitted_by,b.read_domains,
               n.domain_id AS notice_domain,n.stable_id
        FROM platform.outbox o
        LEFT JOIN platform.inbox_message i USING (recipient,topic,event)
        LEFT JOIN platform.change_set c ON c.id=CAST(o.payload->>'changeId' AS uuid)
        LEFT JOIN platform.approval_task t ON t.id=CAST(o.payload->>'taskId' AS uuid)
            AND t.change_id=c.id AND t.status='pending'
        LEFT JOIN platform.change_submission s ON s.change_id=t.change_id
            AND s.version=t.version AND s.revision=c.revision
        LEFT JOIN platform.change_submission_item b ON b.change_id=s.change_id
            AND b.version=s.version AND b.stable_id=t.stable_id
        LEFT JOIN platform.deprecation_notice n ON n.stable_id=CAST(o.payload->>'stableId' AS uuid)
            AND n.deadline=CAST(o.payload->>'deadline' AS date)
        WHERE o.recipient=:member AND o.topic=ANY(CAST(:topics AS text[])) AND {selector}
        AND (
            (o.topic=:task AND c.status='in_review' AND b.stable_id IS NOT NULL)
            OR (o.topic=:notice AND n.stable_id IS NOT NULL)
            OR (o.topic=ANY(CAST(:results AS text[])) AND c.author_id=:member AND
                (c.item_domains && CAST(:domains AS uuid[]) OR :admin)
                AND ((o.topic=:published AND c.published_release=CAST(o.payload->>'release' AS bigint))
                     OR (o.topic<>:published AND c.status IN ('approved','rejected','published')
                         AND EXISTS (SELECT FROM platform.change_submission v WHERE v.change_id=c.id
                         AND v.version=CAST(o.payload->>'version' AS int) AND v.revision=c.revision))))
        )
    """),
            {
                "member": ctx.actor,
                "topics": list(TOPICS),
                "topic": message.topic if message else None,
                "event": message.event if message else None,
                "task": TASK,
                "notice": NOTICE,
                "results": [APPROVED, REJECTED, PUBLISHED],
                "published": PUBLISHED,
                "domains": list(access.permitted_domains(ctx, access.Operation.OPEN)),
                "admin": ctx.is_admin,
            },
        )
    ).all()
    domains = {r.task_domain for r in rows if r.topic == TASK}
    routes, _ = await reviewers(tx, ctx, domains, set()) if domains else ({}, {})
    owners = await recipients(tx, {r.stable_id: r.notice_domain for r in rows if r.topic == NOTICE})
    result: set[UUID] = set()
    for row in rows:
        if row.topic == TASK and not routes[row.task_domain].accepts(
            row.submitted_by, row.read_domains, ctx
        ):
            continue
        if row.topic == NOTICE and ctx.actor not in owners[row.stable_id]:
            continue
        result.add(row.id)
    return result


async def inbox_scope(tx: AsyncConnection, ctx: RequestContext) -> Data:
    return {"scoped_topics": list(TOPICS), "visible_messages": list(await _visible(tx, ctx))}


async def eligible(tx: AsyncConnection, message: outbox.Message) -> bool:
    if message.topic not in TOPICS:
        return False
    release = await ontology.lock_head_shared(tx)
    if change := message.payload.get("changeId"):
        await tx.execute(
            text("SELECT id FROM platform.change_set WHERE id=:id FOR SHARE"), {"id": UUID(change)}
        )
    await access.lock_generation_shared(tx)
    ctx = await access.member_context(tx, message.recipient)
    ctx.release = release
    return bool(await _visible(tx, ctx, message))


async def send(tx: AsyncConnection, message: outbox.Message) -> None:
    data = message.payload
    if message.topic == NOTICE:
        number = data["round"]
        status = "即将到期" if number < 0 else "今日到期" if not number else "已过期"
        parent = await tx.scalar(
            text("""
            SELECT parent_id FROM platform.def_release_item
            WHERE stable_id=:id AND end_release IS NULL
        """),
            {"id": UUID(data["stableId"])},
        )
        subject = "属性" if parent else "定义"
        body = f"停用{subject}{status}（{data['deadline']}）。"
        link = (
            f"definitions/{parent}?property={data['stableId']}"
            if parent
            else f"definitions/{data['stableId']}"
        )
    else:
        title = await tx.scalar(
            text("SELECT title FROM platform.change_set WHERE id=:id"),
            {"id": UUID(data["changeId"])},
        )
        if message.topic == PUBLISHED:
            body = f"《{title}》已生效，发布号 {data['release']}。"
            link = f"releases/{data['release']}"
        else:
            outcome = {TASK: "待你审批", APPROVED: "已批准", REJECTED: "已驳回"}[message.topic]
            body = f"《{title}》{outcome}。"
            link = f"changes/{data['changeId']}/submissions/{data['version']}"
            if message.topic == TASK:
                link += f"?task={data['taskId']}"
    await inbox.deliver(tx, message, body, link)


async def deliver_notification(job: jobs.Job) -> jobs.Write:
    deliver = await outbox.Delivery(eligible, send).prepare(job)

    async def write(tx: AsyncConnection) -> Data:
        try:
            return await deliver(tx)
        except jobs.LostLease, jobs.TemporaryFailure:
            raise
        except Exception as exc:
            raise jobs.TemporaryFailure from exc

    return write
