"""更新整单基线。合并选择只改批次，完成时才一起更新草稿、领域和整单修订。"""

import json
from dataclasses import dataclass
from uuid import UUID, uuid7

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data, Result
from ..ontology import api as ontology
from .changes import DraftContext, load, require_author
from .review_queue import review_snapshot
from .writes import on_change


@dataclass(frozen=True)
class Batch:
    id: UUID
    source_revision: int
    target_release: int
    kind: str
    status: str
    revision: int

    def state(self, change: DraftContext, head: int) -> str:
        if self.status == "pending" and (
            change.revision != self.source_revision or head != self.target_release
        ):
            return "stale"
        return self.status


async def _batch(conn: AsyncConnection, change: DraftContext, batch: UUID) -> Batch:
    row = (
        (
            await conn.execute(
                text("""
                    SELECT id,source_revision,target_release,kind,status,revision
                    FROM platform.merge_batch WHERE change_id=:change AND id=:batch
                """),
                {"change": change.id, "batch": batch},
            )
        )
        .mappings()
        .first()
    )
    if not row:
        raise DomainError("not_found")
    return Batch(**row)


async def _conflicts(conn: AsyncConnection, batch: UUID) -> dict[UUID, Data]:
    rows = await conn.execute(
        text("""
            SELECT id,stable_id::text AS item,pointer,base_id::text,current_id::text,draft_id::text,
                   decision,chosen_by FROM platform.merge_conflict
            WHERE batch_id=:batch ORDER BY stable_id,pointer
        """),
        {"batch": batch},
    )
    return {r["id"]: dict(r) for r in rows.mappings()}


def _ids(row: Data) -> tuple[str | None, str | None, str | None]:
    return row["base_id"], row["current_id"], row["draft_id"]


def _receipt(change: DraftContext) -> Data:
    return {"id": str(change.id), "revision": change.revision, "baseRelease": change.base_release}


async def _apply(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: DraftContext,
    plan: ontology.MergePlan,
    decisions: ontology.Decisions,
) -> Data:
    domains = await ontology.write_merge(conn, ctx, change.id, ctx.release, plan, decisions)
    revision = await conn.scalar(
        text("""
            UPDATE platform.change_set SET revision=revision+1,base_release=:head,
                item_domains=CAST(:domains AS uuid[]),updated_at=clock_timestamp()
            WHERE id=:id RETURNING revision
        """),
        {"id": change.id, "head": ctx.release, "domains": domains},
    )
    return {"id": str(change.id), "revision": revision, "baseRelease": ctx.release}


async def start_merge(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: DraftContext,
    plan: ontology.MergePlan,
    *,
    rollback: bool,
) -> Data:
    """上一批只有同一作者、资源、路径和三份原文均未变化的选择可以沿用。"""
    prior: dict[tuple[str, str], Data] = {}
    if change.merge_batch_id:
        old = await _conflicts(conn, change.merge_batch_id)
        prior = {(c["item"], c["pointer"]): c for c in old.values() if c["chosen_by"] == ctx.actor}
        await conn.execute(
            text("""
                UPDATE platform.merge_batch SET status='superseded' WHERE id=:id
            """),
            {"id": change.merge_batch_id},
        )
    if not plan.conflicts:
        return await _apply(conn, ctx, change, plan, {})
    batch = uuid7()
    await conn.execute(
        text("""
            INSERT INTO platform.merge_batch(id,change_id,source_revision,target_release,kind)
            VALUES (:id,:change,:rev,:head,:kind)
        """),
        {
            "id": batch,
            "change": change.id,
            "rev": change.revision,
            "head": ctx.release,
            "kind": "rollback" if rollback else "rebase",
        },
    )
    rows = []
    for loc in plan.conflicts:
        key, path = loc
        ids = plan.items[key].ids
        previous = prior.get(loc)
        choice = previous["decision"] if previous and ids == _ids(previous) else None
        rows.append(
            {
                "batch": batch,
                "item": UUID(key),
                "path": path,
                "base": ids[0],
                "current": ids[1],
                "draft": ids[2],
                "decision": json.dumps(choice) if choice else None,
                "actor": ctx.actor if choice else None,
            }
        )
    await conn.execute(
        text("""
            INSERT INTO platform.merge_conflict
                (batch_id,stable_id,pointer,base_id,current_id,draft_id,decision,chosen_by)
            VALUES (:batch,:item,:path,:base,:current,:draft,CAST(:decision AS jsonb),:actor)
        """),
        rows,
    )
    return {**_receipt(change), "mergeBatchId": str(batch)}


async def rebase_change(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    expected: int,
) -> Result:
    """同一个输入已有可用批次时直接返回，避免另一个标签页废掉已选结果。"""

    async def mutate(conn: AsyncConnection, caller: RequestContext, change: DraftContext) -> Data:
        if expected != change.revision:
            raise DomainError("precondition_failed", revision=change.revision)
        rollback = None
        if change.merge_batch_id:
            batch = await _batch(conn, change, change.merge_batch_id)
            if batch.state(change, caller.release) == "pending":
                return {**_receipt(change), "mergeBatchId": str(batch.id)}
            if batch.kind == "rollback":
                rollback = change.rollback_of
        elif change.base_release == caller.release:
            return _receipt(change)
        plan = await ontology.merge_plan(
            conn, caller, caller.release, change=change.id, rollback=rollback
        )
        return await start_merge(conn, caller, change, plan, rollback=rollback is not None)

    return await on_change(
        engine,
        ctx,
        key,
        change_id,
        "change.rebase",
        {"expected": expected},
        mutate,
        pin_release=True,
    )


async def _active_plan(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: DraftContext,
    batch: Batch,
    *,
    complete: bool = False,
) -> tuple[ontology.MergePlan, dict[UUID, Data]]:
    """重新核对输入指针和访问范围。读写都不能用开批次时的权限。"""
    rows = await _conflicts(conn, batch.id)
    if complete or any(r["pointer"].endswith("/apiName") for r in rows.values()):
        plan = await ontology.merge_plan(
            conn,
            ctx,
            batch.target_release,
            change=change.id,
            rollback=change.rollback_of if batch.kind == "rollback" else None,
        )
    else:
        plan = await ontology.conflict_plan(conn, ctx, {r["item"]: _ids(r) for r in rows.values()})
    if set(plan.conflicts) != {(r["item"], r["pointer"]) for r in rows.values()} or any(
        plan.items[r["item"]].ids != _ids(r) for r in rows.values()
    ):
        raise DomainError("state_conflict", "合并输入已变化，请更新基线。")
    return plan, rows


async def get_merge(
    engine: AsyncEngine,
    ctx: RequestContext,
    change_id: UUID,
    batch_id: UUID,
) -> Data:
    """只有仍有整单编辑权的作者能处理冲突。过期批次不再返回原文。"""
    async with review_snapshot(engine, ctx) as (conn, current):
        change = await load(conn, change_id)
        if not change or not change.visible(current):
            raise DomainError("not_found")
        await require_author(conn, current, change)
        batch = await _batch(conn, change, batch_id)
        head = await ontology.current_release(conn, current)
        status = batch.state(change, head)
        conflicts = []
        if status == "pending":
            change.require_draft()
            plan, rows = await _active_plan(conn, current, change, batch)
            for ident, row in rows.items():
                item, path = row["item"], row["pointer"]
                doc = plan.items[item].identity
                conflicts.append(
                    {
                        "id": str(ident),
                        "stableId": item,
                        "pointer": path,
                        "name": doc.get("name", ""),
                        "kind": doc["kind"],
                        **plan.conflicts[item, path],
                        **({"decision": row["decision"]} if row["decision"] else {}),
                    }
                )
        return {
            "id": str(batch.id),
            "changeId": str(change.id),
            "kind": batch.kind,
            "revision": batch.revision,
            "sourceRevision": batch.source_revision,
            "targetRelease": batch.target_release,
            "status": status,
            "conflicts": conflicts,
        }


async def update_merge(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    batch_id: UUID,
    expected: int,
    *,
    conflict_id: UUID | None = None,
    choice: Data | None = None,
) -> Result:
    """选择与完成串行。整单已变或目标发布过期返回冲突，旧批次修订不能覆盖新选择。"""

    async def mutate(conn: AsyncConnection, caller: RequestContext, change: DraftContext) -> Data:
        batch = await _batch(conn, change, batch_id)
        if batch.state(change, caller.release) != "pending":
            raise DomainError("state_conflict", "改动单、批次或发布已变化，请重新更新基线。")
        if expected != batch.revision:
            raise DomainError("precondition_failed", revision=batch.revision)
        plan, rows = await _active_plan(conn, caller, change, batch, complete=conflict_id is None)
        decisions = {
            (r["item"], r["pointer"]): r["decision"] for r in rows.values() if r["decision"]
        }
        if conflict_id is None:
            result = await _apply(conn, caller, change, plan, decisions)
            await conn.execute(
                text("""
                    UPDATE platform.merge_batch SET status='completed',revision=revision+1 WHERE id=:id
                """),
                {"id": batch_id},
            )
            return result

        row = rows.get(conflict_id)
        if not row or choice is None:
            raise DomainError("not_found")
        if choice["pointer"] != row["pointer"]:
            raise DomainError(
                "invalid_input", fields=[field_error(["pointer"], "请选择本项冲突字段。")]
            )
        manual = choice["choice"] == "manual"
        if manual != ("value" in choice) or (manual and choice["value"] is None):
            raise DomainError(
                "invalid_input", fields=[field_error(["value"], "仅手动修改时填写新值。")]
            )
        decisions[row["item"], row["pointer"]] = choice
        plan.resolve(decisions, complete=False)
        await conn.execute(
            text("""
                UPDATE platform.merge_conflict SET decision=CAST(:choice AS jsonb),chosen_by=:actor
                WHERE id=:id AND batch_id=:batch
            """),
            {
                "id": conflict_id,
                "batch": batch_id,
                "choice": json.dumps(choice),
                "actor": caller.actor,
            },
        )
        revision = await conn.scalar(
            text("""
                UPDATE platform.merge_batch SET revision=revision+1 WHERE id=:id RETURNING revision
            """),
            {"id": batch_id},
        )
        return {"id": str(batch_id), "revision": revision}

    params = {
        "batch": str(batch_id),
        "expected": expected,
        "choice": choice,
        "conflict": str(conflict_id) if conflict_id else None,
    }
    operation = "change.choose" if conflict_id else "change.complete"
    return await on_change(engine, ctx, key, change_id, operation, params, mutate, pin_release=True)
