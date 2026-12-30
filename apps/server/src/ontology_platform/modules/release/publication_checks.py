"""预检和锁内复核使用相同的单据范围。发布不得从任意一次通过的检查倒推审批。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..access import api as access
from ..consumers import api as consumers
from ..health import api as health
from ..ontology import api as ontology
from .changes import DraftContext
from .review_plan import Items, freeze
from .review_queue import reviewers
from .submissions import frozen_items, review_inputs


@dataclass(frozen=True)
class Approved:
    change: DraftContext
    version: int
    run: UUID
    direct: bool
    items: Items


def require_publisher(ctx: RequestContext, change: DraftContext | None) -> DraftContext:
    """重放也要有当前主域的发布权。作者和审批人资格仅在首次执行时复核。"""
    if not change or not change.visible(ctx):
        raise DomainError("not_found")
    access.require(
        ctx, access.Operation.PUBLISH, access.ResourceRef(change.main_domain_id, change.id)
    )
    return change


async def approved_version(
    conn: AsyncConnection, ctx: RequestContext, change: DraftContext, expected: int
) -> Approved:
    if change.revision != expected:
        raise DomainError("precondition_failed", revision=change.revision, step="revision")
    if change.status != "approved":
        raise DomainError("state_conflict", "请先完成当前版本的审批。", step="status")
    row = (
        await conn.execute(
            text("""
                SELECT version,run_id,direct_reason FROM platform.change_submission
                WHERE change_id=:id AND revision=:revision AND submitted_by=:author AND base_release=:base
            """),
            {
                "id": change.id,
                "revision": expected,
                "author": change.author_id,
                "base": change.base_release,
            },
        )
    ).one_or_none()
    if not row:
        raise DomainError(
            "state_conflict", "找不到本次审批的送审依据，请重新送审。", step="submission"
        )
    author = await access.member_context(conn, change.author_id, trace=ctx.trace)
    if row.direct_reason and not author.is_admin:
        raise DomainError("approvals_outdated", step="approvals")
    if not change.eligible(author):
        raise DomainError("state_conflict", "作者已失去编辑资格，请先转交。", step="author")
    items = await frozen_items(conn, change.id, row.version)
    author_models = ontology.model_domains(author)
    if any(
        item.kind == "linkType"
        and item.content_id is not None
        and not item.automatic
        and not item.read_domains <= author_models
        for item in items.values()
    ):
        raise DomainError(
            "state_conflict", "作者已失去链接引用权限，请重新授权或转交。", step="author"
        )
    changed = await ontology.changed_since(conn, items, change.base_release)
    if changed:
        readable = ontology.model_domains(ctx)
        conflicts = [
            field_error(["definitions", k], "此定义已由其他发布修改。")
            for k in sorted(changed)
            if items[k].read_domains <= readable
        ]
        raise DomainError("base_outdated", step="base", fields=conflicts or None)
    if not items:
        raise DomainError("publication_blocked", step="dependencies")
    linked = await ontology.automatic_links(
        conn, change.id, await ontology.current_release(conn, ctx)
    )
    if set(linked) != {key for key, item in items.items() if item.automatic}:
        raise DomainError("base_outdated", "关联链接已变化，请更新基线后重新送审。", step="base")
    return Approved(change, row.version, row.run_id, bool(row.direct_reason), items)


async def matching_check(
    conn: AsyncConnection,
    approved: Approved,
    current: int,
    candidate: health.CheckInput,
    requested: UUID,
    action_data: health.ActionDataSummary | None,
) -> health.PublicationCheck | None:
    return await health.publication_check(
        conn,
        change_id=approved.change.id,
        revision=approved.change.revision,
        release=current,
        submission_run=approved.run,
        requested=requested,
        current=candidate.manifest,
        action_data=action_data,
    )


def blockers(
    ctx: RequestContext,
    candidate: health.CheckInput,
    issues: tuple[health.Observation, ...] | list[health.Observation],
    run_id: UUID,
) -> None:
    """只给出当前成员能看到的定义和字段位置。不能根据错误详情推算其他域的定义数。"""
    blocking = [i for i in issues if i.severity == "blocking"]
    if not blocking:
        return
    graph = ontology.review_view(candidate.graph, ontology.model_domains(ctx))
    fields = []
    for item in blocking:
        if str(item.definition_id) in graph.documents:
            error = field_error(["definitions", item.definition_id], health.blocking_reason(item))
            fields.append(error.model_copy(update={"pointer": error.pointer + item.pointer}))
    raise DomainError("publication_blocked", step="checks", run_id=run_id, fields=fields or None)


async def checked_manifest(
    conn: AsyncConnection,
    ctx: RequestContext,
    approved: Approved,
    current: int,
    candidate: health.CheckInput,
    requested: UUID,
    action_data: health.ActionDataSummary | None,
) -> tuple[UUID, Data]:
    check = await matching_check(conn, approved, current, candidate, requested, action_data)
    if check is None:
        raise DomainError("checks_outdated", step="checks")
    if check.state != "complete":
        raise DomainError(
            "checks_outdated", "发布重查正在进行。", step="checks", run_id=check.run_id
        )
    blockers(ctx, candidate, check.blockers, check.run_id)
    manifest = await health.verified_manifest(
        conn,
        check.run_id,
        change_id=approved.change.id,
        revision=approved.change.revision,
        base_release=current,
        current=candidate.manifest,
        for_publish=True,
    )
    return check.run_id, manifest


async def verify_approvals(
    conn: AsyncConnection,
    ctx: RequestContext,
    approved: Approved,
    current: int,
    candidate: health.CheckInput,
) -> None:
    """按当前发布重算影响域。已有决定只能满足同项同域的责任，不能代替新增任务。"""
    change = approved.change
    sources = await ontology.review_sources(conn, change.id, current)
    inputs = await review_inputs(conn, change, sources, candidate)
    if inputs.merge_pending:
        raise DomainError("state_conflict", "请先完成合并。", step="base")
    items, tasks = freeze(sources, inputs)
    if items.keys() != approved.items.keys() or any(
        item.content_id != approved.items[k].content_id
        or item.body_digest != approved.items[k].body_digest
        or item.domain_id != approved.items[k].domain_id
        or item.read_domains != approved.items[k].read_domains
        for k, item in items.items()
    ):
        raise DomainError("base_outdated", step="base")
    if approved.direct:
        return
    rows = await conn.execute(
        text("""
            SELECT stable_id, domain_id, decided_by FROM platform.approval_task
            WHERE change_id=:id AND version=:version AND status IN ('approved','reused')
        """),
        {"id": change.id, "version": approved.version},
    )
    decisions = {(r.stable_id, r.domain_id): r.decided_by for r in rows}
    routes, actors = await reviewers(conn, ctx, {d for _, d in tasks}, set(decisions.values()))
    missing = {
        (key, d)
        for key, d in tasks
        if (key, d) not in decisions
        or not routes[d].accepts(
            change.author_id, items[key].read_domains, actors.get(decisions[key, d])
        )
    }
    if missing:
        readable = ontology.model_domains(ctx)
        fields = [
            field_error(["definitions", key], "请核对当前责任域的审批。")
            for key in sorted({k for k, d in missing if d in readable})
            if items[key].read_domains <= readable
        ]
        raise DomainError("approvals_outdated", step="approvals", fields=fields or None)


async def verify_dependencies(
    conn: AsyncConnection,
    candidate: health.CheckInput,
    action_data: health.ActionDataSummary | None,
) -> None:
    """应用授权与发布串行核对。移除和行动数据仍需独立的完整性检查。"""
    await consumers.check_dependencies(conn, candidate.before, candidate.graph)
    await health.check_structure(conn, candidate.before, candidate.graph, action_data)


def security_changed(candidate: health.CheckInput) -> bool:
    """移除或改变访问边界后，旧授权快照不再适用。"""
    if ontology.removed_ids(candidate.before, candidate.graph):
        return True

    def access_fields(doc: Data) -> tuple[object, ...]:
        return (
            doc.get("dataScope"),
            doc.get("plantPropertyId"),
            frozenset(p["stableId"] for p in doc.get("properties", []) if p.get("sensitive")),
        )

    return any(
        doc["kind"] == "objectType"
        and access_fields(candidate.before.documents.get(k, {})) != access_fields(doc)
        for k, doc in candidate.documents.items()
    )
