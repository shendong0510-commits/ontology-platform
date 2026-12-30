"""按当前权限取待审任务和指定送审版。不可见的项不进入结果或分页位置。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..consumers import api as consumers
from ..ontology import api as ontology
from .changes import read_context, review_domains
from .impact import frozen_view
from .review_plan import Items, changes_since
from .review_queue import review_snapshot, reviewers
from .submissions import frozen_items


async def get_submission(
    engine: AsyncEngine,
    ctx: RequestContext,
    change_id: UUID,
    version: int | None,
    *,
    tasks_only: bool = False,
    usage: consumers.UsageReader | None = None,
) -> Data:
    """只暴露可读项的稳定标识、差异类别和逐域意见。原始正文及依赖不直接返回。"""
    async with review_snapshot(engine, ctx) as (conn, current):
        change = await read_context(conn, current, change_id)
        if not change:
            raise DomainError("not_found")
        if version is None:
            version = change.latest_submission
        if version is None:
            if tasks_only:
                return {"changeId": str(change_id), "version": None, "items": []}
            raise DomainError("not_found")
        params = {"id": change_id, "version": version}
        submission = (
            await conn.execute(
                text("""
                SELECT s.revision,s.base_release,s.run_id,s.submitted_by,s.submitted_at,s.direct_reason,
                       p.base_release AS prior_base,p.revision AS prior_revision
                FROM platform.change_submission s
                LEFT JOIN platform.change_submission p ON p.change_id=s.change_id
                    AND p.version=s.version-1
                WHERE s.change_id=:id AND s.version=:version
            """),
                params,
            )
        ).first()
        if not submission:
            raise DomainError("not_found")
        items = await frozen_items(conn, change_id, version)
        readable = review_domains(current, {item.domain_id for item in items.values()})
        visible = {k: item for k, item in items.items() if item.read_domains <= readable}
        decisions, author_name = await read_tasks(
            conn,
            current,
            change_id,
            version,
            visible,
            submission.submitted_by,
            current_version=change.status == "in_review" and change.revision == submission.revision,
            author_domain=None if tasks_only else change.main_domain_id,
        )
        if tasks_only:
            return {"changeId": str(change_id), "version": version, "items": decisions}
        before = await ontology.definition_graph(conn, submission.base_release)
        view = await frozen_view(conn, before, items, readable)
        impact = await view.impact(
            conn, current, change_id, submission.revision, submission.base_release, usage=usage
        )
        impact_changed = None
        differences: dict[UUID, list[str]] = {}
        if version > 1:
            previous = await frozen_items(conn, change_id, version - 1)
            if submission.prior_base != submission.base_release:
                before = await ontology.definition_graph(conn, submission.prior_base)
            prior_domains = review_domains(current, {item.domain_id for item in previous.values()})
            previous_view = await frozen_view(conn, before, previous, prior_domains)
            earlier = await previous_view.impact(
                conn, current, change_id, submission.prior_revision, submission.prior_base
            )
            impact_changed = (
                earlier["definitions"] != impact["definitions"]
                or earlier["domains"] != impact["domains"]
                or earlier.get("applications") != impact.get("applications")
            )
            differences = changes_since(
                previous_view.comparable(previous),
                view.comparable(visible),
            )
        return {
            "changeId": str(change_id),
            "impact": impact,
            "impactChangedSincePrevious": impact_changed,
            "version": version,
            "revision": submission.revision,
            "baseRelease": submission.base_release,
            "runId": str(submission.run_id),
            "submittedBy": str(submission.submitted_by),
            "submittedAt": submission.submitted_at.isoformat(),
            "submittedByName": author_name,
            "directReason": submission.direct_reason,
            "items": [
                {
                    "stableId": str(key),
                    "kind": item.kind,
                    "name": view.document(str(key)).get("name", ""),
                    **ontology.review_fields(view.before, view.after, str(key)),
                    "domainId": str(item.domain_id),
                    "contentId": str(item.content_id) if item.content_id else None,
                    "difference": item.difference,
                    **({"automatic": True} if item.automatic else {}),
                    "changesSincePrevious": differences.get(key, []),
                }
                for key, item in sorted(visible.items())
            ],
            "tasks": decisions,
        }


async def read_tasks(
    conn: AsyncConnection,
    current: RequestContext,
    change_id: UUID,
    version: int,
    visible: Items,
    submitter: UUID,
    *,
    current_version: bool = False,
    author_domain: UUID | None = None,
) -> tuple[list[Data], str | None]:
    """送审详情和发布历史只展示可见项在可见责任域的任务。历史任务不能再操作。"""
    params = {"id": change_id, "version": version}
    readable = ontology.model_domains(current)
    tasks = (
        await conn.execute(
            text("""
            SELECT id,stable_id,domain_id,status,decided_by,decided_at,comment,reused_from
            FROM platform.approval_task WHERE change_id=:id AND version=:version
                AND stable_id=ANY(CAST(:items AS uuid[]))
                AND domain_id=ANY(CAST(:domains AS uuid[]))
            ORDER BY stable_id,domain_id
        """),
            {**params, "items": list(visible), "domains": list(readable)},
        )
    ).all()
    domains = {row.domain_id for row in tasks if row.status == "pending"}
    routes, actors = await reviewers(conn, current, domains, set()) if domains else ({}, {})
    participants = {(row.decided_by, row.domain_id) for row in tasks if row.decided_by}
    if author_domain:
        participants.add((submitter, author_domain))
    names = await access.authors(conn, participants)
    decisions: list[Data] = []
    for row in tasks:
        active = current_version and row.status == "pending"
        owner = routes[row.domain_id] if active else None
        item = visible[row.stable_id]
        assigned = owner.assigned(submitter, item.read_domains) if owner else None
        decisions.append(
            {
                "id": str(row.id),
                "stableId": str(row.stable_id),
                "domainId": str(row.domain_id),
                "domainName": current.domains[row.domain_id].name,
                "status": row.status,
                "comment": row.comment,
                "decidedBy": str(row.decided_by) if row.decided_by else None,
                "decidedByName": names[row.decided_by, row.domain_id].name
                if row.decided_by
                else None,
                "decidedAt": row.decided_at.isoformat() if row.decided_at else None,
                "reusedFrom": str(row.reused_from) if row.reused_from else None,
                "reviewerId": str(assigned) if assigned else None,
                "reviewerName": actors[assigned].member_name if assigned else None,
                "adminReview": active and assigned is None,
                "canDecide": bool(owner and owner.accepts(submitter, item.read_domains, current)),
            }
        )
    return decisions, names[submitter, author_domain].name if author_domain else None
