"""审批任务只保存责任域。查看、决定和沿用批准时按同一规则选取当前处理人。"""

from typing import Literal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data, Reference, Result
from ..access import api as access
from .changes import DraftContext, load
from .notifications import decision_message
from .review_queue import Reviewer
from .writes import receipt, refresh, transition


async def decide_task(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    task_id: UUID,
    decision: Literal["approve", "reject"],
    comment: str = "",
) -> Result:
    """任务标识绑定唯一送审版。不同任务可以并行请求，在单据锁内依次归并结果。"""
    access.web_only(ctx)
    if decision not in {"approve", "reject"} or "\x00" in comment:
        raise DomainError("invalid_input")
    comment = comment.strip()
    if decision == "reject" and not comment:
        raise DomainError("invalid_input", fields=[field_error(["comment"], "请填写驳回理由。")])
    change: DraftContext
    version: int
    domain: UUID
    owner: UUID

    async def lock(conn: AsyncConnection, caller: RequestContext) -> None:
        nonlocal change, version, domain, owner
        # 先定位不可变的任务键。可变状态一律等单据锁到手后另起语句读取。
        task = (
            await conn.execute(
                text("SELECT change_id,version,domain_id FROM platform.approval_task WHERE id=:id"),
                {"id": task_id},
            )
        ).first()
        if task is None:
            raise DomainError("not_found")
        locked = await load(conn, task.change_id, lock=True)
        if not locked:
            raise DomainError("not_found")
        change, version, domain = locked, task.version, task.domain_id
        # 改负责人先锁授权代次再锁域。审批也按这个顺序，等锁后读会话。
        await refresh(conn, caller)
        owner = await access.domain_owner(conn, domain, lock=True)

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        evidence = (
            await conn.execute(
                text("""
                SELECT s.submitted_by,i.read_domains
                FROM platform.approval_task t
                JOIN platform.change_submission s USING (change_id,version)
                JOIN platform.change_submission_item i USING (change_id,version,stable_id)
                WHERE t.id=:task AND s.revision=:revision AND s.version=(
                    SELECT max(version) FROM platform.change_submission WHERE change_id=:change
                )
            """),
                {"task": task_id, "change": change.id, "revision": change.revision},
            )
        ).first()
        if evidence is None or change.status not in {"in_review", "approved", "rejected"}:
            raise DomainError("state_conflict", "该版审批已结束，请查看最新改动单。")
        current = (
            caller
            if caller.actor == owner
            else await access.member_context(conn, owner, trace=caller.trace)
        )
        reviewer = Reviewer.from_context(current)
        if not reviewer.accepts(evidence.submitted_by, evidence.read_domains, caller):
            raise access.Denied(
                access.Operation.APPROVE,
                access.ResourceRef(domain, task_id),
                access.Decision(False, "not_current_reviewer"),
            )

    async def apply(conn: AsyncConnection, caller: RequestContext, params: Data) -> Reference:
        if change.status != "in_review":
            raise DomainError("state_conflict", "该版审批已结束。")
        status = "approved" if decision == "approve" else "rejected"
        saved = await conn.scalar(
            text("""
                UPDATE platform.approval_task SET status=:status,comment=:comment,
                    decided_by=:actor,decided_at=clock_timestamp()
                WHERE id=:id AND status='pending' RETURNING id
            """),
            {"id": task_id, "status": status, "comment": comment or None, "actor": caller.actor},
        )
        if not saved:
            raise DomainError("state_conflict", "该任务已处理，请刷新待办。")
        if status == "rejected" or not await conn.scalar(
            text("""
                SELECT true FROM platform.approval_task
                WHERE change_id=:id AND version=:version AND status='pending' LIMIT 1
            """),
            {"id": change.id, "version": version},
        ):
            await transition(conn, change, status)
            await decision_message(conn, caller, change, version, status)
        await audit.append(
            conn,
            caller,
            operation="task." + decision,
            object_ref=str(task_id),
            decision="allow",
            reason="authorized",
        )
        return Reference(
            {"id": str(task_id), "changeId": str(change.id), "version": version},
            200,
            caller.release,
        )

    return await idempotency.Operation("task." + decision, authorize, apply, receipt, lock).run(
        engine, ctx, key, {"task": str(task_id), "comment": comment}
    )
