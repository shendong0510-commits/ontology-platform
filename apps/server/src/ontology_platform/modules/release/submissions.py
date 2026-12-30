"""送审事务固定检查运行和正文指针，沿用范围只比较紧邻的上一版。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data, Result
from ..access import api as access
from ..consumers import api as consumers
from ..health import api as health
from ..ontology import api as ontology
from .changes import DraftContext
from .notifications import pending_messages
from .review_plan import (
    FrozenItem,
    ItemEvidence,
    Items,
    PrepareReview,
    ReviewInputs,
    TaskKey,
    freeze,
    unchanged_items,
)
from .review_queue import reviewers
from .writes import on_change, transition


async def frozen_items(conn: AsyncConnection, change: UUID, version: int) -> Items:
    """仅取指定版本，不沿当前草稿指针回查。调用方在返回前还需按项裁剪。"""
    rows = await conn.execute(
        text("""
            SELECT stable_id, kind, domain_id, content_id, body_digest, base_digest,
                   effective_digest, dependencies, read_domains, automatic
            FROM platform.change_submission_item WHERE change_id=:id AND version=:version
        """),
        {"id": change, "version": version},
    )
    return {
        row.stable_id: FrozenItem(
            row.stable_id,
            row.kind,
            row.domain_id,
            row.content_id,
            row.body_digest,
            row.base_digest,
            row.effective_digest,
            frozenset(row.dependencies),
            frozenset(row.read_domains),
            row.automatic,
        )
        for row in rows
    }


async def carry_forward(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID,
    version: int,
    items: Items,
    tasks: set[TaskKey],
) -> dict[TaskKey, tuple[UUID, UUID]]:
    """同一稳定标识和责任域下，原处理人仍具资格才可沿用。每一跳指向前版任务。"""
    if version == 1:
        return {}
    before = await frozen_items(conn, change, version - 1)
    same = unchanged_items(before, items)
    rows = await conn.execute(
        text("""
            SELECT id,stable_id,domain_id,decided_by FROM platform.approval_task
            WHERE change_id=:id AND version=:previous AND status IN ('approved','reused')
        """),
        {"id": change, "previous": version - 1},
    )
    candidates = {
        (row.stable_id, row.domain_id): (row.id, row.decided_by)
        for row in rows
        if row.stable_id in same and (row.stable_id, row.domain_id) in tasks
    }
    if not candidates:
        return {}
    routes, actors = await reviewers(
        conn, ctx, {d for _, d in candidates}, {actor for _, actor in candidates.values()}
    )
    assert ctx.actor is not None
    return {
        (stable, domain): (prior, actor)
        for (stable, domain), (prior, actor) in candidates.items()
        if routes[domain].accepts(ctx.actor, items[stable].read_domains, actors.get(actor))
    }


async def insert_items(conn: AsyncConnection, change: UUID, version: int, items: Items) -> None:
    """批量写入送审依据，正文仍由本体模块保管。"""
    await conn.execute(
        text("""
            INSERT INTO platform.change_submission_item
              (change_id,version,stable_id,kind,domain_id,content_id,body_digest,
               base_digest,effective_digest,dependencies,read_domains,automatic)
            VALUES (:id,:version,:stable,:kind,:domain,:content,:digest,:base,:effective,
                    :dependencies,:read_domains,:automatic)
        """),
        [
            {
                "id": change,
                "version": version,
                "stable": item.stable_id,
                "kind": item.kind,
                "domain": item.domain_id,
                "content": item.content_id,
                "digest": item.body_digest,
                "base": item.base_digest,
                "effective": item.effective_digest,
                "dependencies": sorted(item.dependencies),
                "read_domains": sorted(item.read_domains),
                "automatic": item.automatic,
            }
            for item in items.values()
        ],
    )


async def insert_tasks(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID,
    version: int,
    items: Items,
    tasks: set[TaskKey],
) -> bool:
    """为每个责任域单独留痕。返回本版是否已全部沿用。"""
    reused = await carry_forward(conn, ctx, change, version, items, tasks)
    await conn.execute(
        text("""
            INSERT INTO platform.approval_task
                (change_id,version,stable_id,domain_id,status,decided_by,decided_at,reused_from)
            VALUES (:id,:version,:stable,:domain,:status,:actor,
                    CASE WHEN CAST(:prior AS uuid) IS NULL THEN NULL ELSE clock_timestamp() END,
                    :prior)
        """),
        [
            {
                "id": change,
                "version": version,
                "stable": stable,
                "domain": domain,
                "status": "reused" if (stable, domain) in reused else "pending",
                "prior": reused.get((stable, domain), (None, None))[0],
                "actor": reused.get((stable, domain), (None, None))[1],
            }
            for stable, domain in sorted(tasks)
        ],
    )
    return len(reused) == len(tasks)


async def review_sources(
    conn: AsyncConnection, caller: RequestContext, change: DraftContext, expected: int
) -> tuple[ontology.ReviewSource, ...]:
    """检查与提交共用同一个范围。锁内复核整单修订、基线和每项的提交资格。"""
    if expected != change.revision:
        raise DomainError("precondition_failed", revision=change.revision)
    if change.merge_batch_id:
        raise DomainError("state_conflict", "请先完成合并，再重新检查和送审。")
    if change.base_release != await ontology.current_release(conn, caller):
        raise DomainError("state_conflict", "基线已落后，请更新到最新发布并重新检查。")
    sources = await ontology.review_sources(conn, change.id, change.base_release)
    # 兼容旧草稿和仅选择了正式版的合并结果。整单只有原文相同的对象时没有待审内容。
    if not sources or all(
        source.kind == "objectType"
        and source.content_id
        and source.body_digest == source.base_digest
        for source in sources
    ):
        raise DomainError("state_conflict", "请先保存要送审的定义。")
    for source in sources:
        if not source.automatic:
            access.require(caller, access.Operation.SUBMIT, access.ResourceRef(source.domain_id))
            if source.kind == "linkType" and source.content_id is not None:
                for domain in source.endpoints | source.via_domains:
                    access.require(caller, access.Operation.READ_MODEL, access.ResourceRef(domain))
    return sources


async def start_change_check(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    expected: int,
    functions: health.FunctionChecks | None = None,
    commits: health.CommitSeqSource | None = None,
) -> Result:
    """只在首次执行时启动检查，重试沿用运行号，不重复入队。"""

    async def mutate(conn: AsyncConnection, caller: RequestContext, change: DraftContext) -> Data:
        await review_sources(conn, caller, change, expected)
        run = await health.start_check(
            conn,
            caller.trace,
            release=change.base_release,
            stage="submit",
            functions=functions,
            commits=commits,
            change_id=change.id,
            revision=change.revision,
        )
        return {"runId": str(run), "revision": change.revision}

    return await on_change(
        engine, ctx, key, change_id, "change.check", {"expected": expected}, mutate
    )


def item_evidence(
    candidate: health.CheckInput, sources: tuple[ontology.ReviewSource, ...]
) -> dict[UUID, ItemEvidence]:
    """送审和发布共用同一份按有效内容派审的依据。"""
    graph = candidate.graph
    evidence: dict[UUID, ItemEvidence] = {}
    for source in sources:
        key = str(source.stable_id)
        if source.content_id is None:
            if key in graph.documents or key not in candidate.before.documents:
                raise DomainError("state_conflict", "移除目标已变化，请更新基线。")
            evidence[source.stable_id] = ItemEvidence(
                None,
                ontology.review_dependencies(candidate.before, key),
                frozenset(),
                ontology.input_read_domains(candidate.before, key),
            )
            continue
        if key not in graph.content_ids:
            raise DomainError("state_conflict", "送审项与候选定义不一致，请重新检查。")
        evidence[source.stable_id] = ItemEvidence(
            UUID(graph.content_ids[key]),
            ontology.review_dependencies(graph, key),
            ontology.affected_review_domains(
                candidate.before,
                graph,
                key,
                candidate.manifest["definitions"],
                only_change=len(sources) == 1,
            ),
            ontology.input_read_domains(graph, key),
        )
    return evidence


async def prepare_review(
    conn: AsyncConnection,
    change: DraftContext,
    sources: tuple[ontology.ReviewSource, ...],
    functions: health.FunctionChecks | None = None,
    action_data: health.ActionDataSummary | None = None,
) -> ReviewInputs:
    """从平台库重建检查输入，派发使用未按查看人过滤的完整图。"""
    candidate = await health.candidate(conn, change.base_release, change.id, functions)
    await health.check_structure(conn, candidate.before, candidate.graph, action_data)
    await consumers.check_dependencies(conn, candidate.before, candidate.graph)
    return await review_inputs(conn, change, sources, candidate)


async def review_inputs(
    conn: AsyncConnection,
    change: DraftContext,
    sources: tuple[ontology.ReviewSource, ...],
    candidate: health.CheckInput,
) -> ReviewInputs:
    return ReviewInputs(
        candidate.manifest,
        item_evidence(candidate, sources),
        merge_pending=change.merge_batch_id is not None,
    )


async def submit_change(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    expected: int,
    run_id: UUID,
    *,
    prepare: PrepareReview | None = None,
    functions: health.FunctionChecks | None = None,
    action_data: health.ActionDataSummary | None = None,
    direct_reason: str = "",
) -> Result:
    """仅核验平台库中的当前输入和运行证据，不在送审事务内查询湖表。"""
    reason = direct_reason.strip()

    async def mutate(conn: AsyncConnection, caller: RequestContext, change: DraftContext) -> Data:
        sources = await review_sources(conn, caller, change, expected)
        if caller.is_admin != bool(reason) or "\x00" in reason:
            raise DomainError(
                "invalid_input",
                fields=[field_error(["directReason"], "管理员直接发布须填写理由，普通送审不填。")],
            )
        inputs = (
            await prepare(conn, change, sources)
            if prepare
            else await prepare_review(conn, change, sources, functions, action_data)
        )
        if inputs.merge_pending:
            raise DomainError("state_conflict", "请先解决合并冲突。")
        await health.verified_manifest(
            conn,
            run_id,
            change_id=change.id,
            revision=expected,
            base_release=change.base_release,
            current=inputs.manifest,
        )
        items, tasks = freeze(sources, inputs)
        version = (
            await conn.execute(
                text("""
                INSERT INTO platform.change_submission
                  (change_id,version,revision,base_release,run_id,submitted_by,direct_reason)
                SELECT :id,coalesce(max(version),0)+1,:revision,:base,:run,:actor,:reason
                FROM platform.change_submission WHERE change_id=:id RETURNING version
            """),
                {
                    "id": change.id,
                    "revision": expected,
                    "base": change.base_release,
                    "run": run_id,
                    "actor": caller.actor,
                    "reason": reason or None,
                },
            )
        ).scalar_one()
        await insert_items(conn, change.id, version, items)
        approved = caller.is_admin or await insert_tasks(
            conn, caller, change.id, version, items, tasks
        )
        result = await transition(conn, change, "approved" if approved else "in_review")
        if not approved:
            await pending_messages(conn, caller, change.id, version)
        return {**result, "version": version}

    return await on_change(
        engine,
        ctx,
        key,
        change_id,
        "change.submit",
        {"expected": expected, "runId": str(run_id), "directReason": reason},
        mutate,
    )
