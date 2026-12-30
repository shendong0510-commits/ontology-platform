"""工作台按当前权限查看检查。未完成的运行只返回进度，历史证据按冻结的正文定位。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from ..ontology import api as ontology
from .rules import RULES
from .run_state import RUN_STATE

# 轮询只取运行头。队列在任务结果事务之外失败时，检查记录可能仍是 queued。
_RUN = f"""
    SELECT r.id, r.change_id, r.revision, r.release, r.stage, r.job_id, r.created_at, r.finished_at,
        j.result->'viewComparisons' AS comparisons, {RUN_STATE} AS state
    FROM platform.check_run r LEFT JOIN platform.job j ON j.id=r.job_id
"""
_FINDINGS = """
    FROM platform.check_run_finding rf
    JOIN platform.finding f ON f.id=rf.finding_id
    LEFT JOIN platform.finding_snooze s ON s.finding_id=f.id AND s.until_at>current_timestamp
    WHERE rf.run_id=:run AND f.definition_id=ANY(CAST(:visible AS uuid[]))
"""
# 一次暂缓只会创建和删除。用创建时刻的完整微秒作这个实例的条件版本。
SNOOZE_REVISION = "(extract(epoch FROM created_at)*1000000)::bigint"


async def authorize(conn: AsyncConnection, ctx: RequestContext, *, write: bool = False) -> None:
    """按当前会话恢复权限，读取和展示用同一快照，写入持授权锁到事务结束。"""
    access.web_only(ctx)
    actor = ctx.actor
    if write:
        await access.lock_generation_shared(conn)
    ctx.authz_generation = await access.read_access(conn, ctx)
    if not actor or actor != ctx.actor:
        raise DomainError("unauthenticated")
    if not any(
        access.can(ctx, access.Operation.HEALTH, access.ResourceRef(d)) for d in ctx.domains
    ):
        raise DomainError("forbidden")
    ctx.release = await ontology.current_release(conn, ctx)


async def revision_of(
    conn: AsyncConnection,
    ctx: RequestContext,
    definitions: ontology.Definitions,
    change: UUID | None,
    *,
    draft: bool,
) -> int | None:
    if not change:
        return None
    item = await definitions.read_change(conn, ctx, change)
    if item is None or draft and item.status != "draft":
        raise DomainError("not_found")
    return item.revision


async def _run(
    conn: AsyncConnection, change: UUID | None, *, run: UUID | None = None, complete: bool = False
) -> Data | None:
    if run is not None:
        where = "WHERE r.id=:run"
    else:
        where = "WHERE r.change_id=:change" if change else "WHERE r.change_id IS NULL"
        if complete:
            where += " AND r.state='complete'"
        version = "r.revision" if change else "r.release"
        where += f" ORDER BY {version} DESC, r.ordinal DESC LIMIT 1"
    result = await conn.execute(text(_RUN + where), {"change": change, "run": run})
    row = result.mappings().one_or_none()
    return dict(row) if row is not None else None


def _status(row: Data, current: bool) -> Data:
    status = {
        "runId": str(row["id"]),
        "stage": row["stage"],
        "state": row["state"],
        "release": row["release"],
        "createdAt": row["created_at"].isoformat(),
        "current": current,
    }
    if row["change_id"]:
        status.update(changeId=str(row["change_id"]), revision=row["revision"])
    if row["job_id"]:
        status["jobId"] = str(row["job_id"])
    if row["finished_at"]:
        status["finishedAt"] = row["finished_at"].isoformat()
    if row["state"] == "timeout":
        status["message"] = "检查超时，请稍后重新检查。"
    elif row["state"] == "failed":
        status["message"] = "检查未完成，请核对来源和快照是否可用后重试。"
    return status


async def visible_models(
    conn: AsyncConnection, ctx: RequestContext, run: UUID
) -> dict[UUID, ontology.FrozenModel]:
    contents = await conn.scalar(
        text("SELECT manifest->'contents' FROM platform.check_run WHERE id=:id"), {"id": run}
    )
    models = await ontology.frozen_models(conn, ctx, contents or {})
    allowed = access.permitted_domains(ctx, access.Operation.HEALTH)
    return {key: model for key, model in models.items() if model.domain_id in allowed}


def _finding(row: Data, model: ontology.FrozenModel, names: dict[UUID, str]) -> Data:
    rule = RULES.get(row["rule"], {})
    raw = row["evidence"]
    evidence = {
        k: raw[k]
        for k in (
            "tableId",
            "tableName",
            "namespace",
            "columns",
            "snapshotId",
            "targetSnapshots",
            "rows",
            "denominator",
            "problems",
        )
        if k in raw
    }
    evidence["scope"] = raw.get("scope", "static")
    result = {
        "definitionId": str(row["definition_id"]),
        "domainId": str(model.domain_id),
        "kind": model.kind,
        "name": names[model.content_id],
        "key": str(row["id"]),
        "severity": row["severity"],
        "rule": row["rule"],
        "version": row["version"],
        "title": rule.get("title", row["rule"]),
        "resolution": rule.get("resolution", "请按当前规则重新检查。"),
        "stableId": str(row["stable_id"]),
        "pointer": row["pointer"],
        "evidence": evidence,
    }
    if (
        row["rule"] in {"DEF-001", "DEF-002", "DEF-005", "DEF-006", "LIVE-001"}
        or row["rule"].startswith(("LOG-", "ACT-"))
    ) and "detail" in raw:
        result["detail"] = raw["detail"]
    if row["until_at"]:
        result["snooze"] = {
            "revision": row["snooze_revision"],
            "reason": row["reason"],
            "createdAt": row["created_at"].isoformat(),
            "until": row["until_at"].isoformat(),
        }
    return result


async def _page(
    conn: AsyncConnection,
    run: UUID,
    models: dict[UUID, ontology.FrozenModel],
    paging: Cursor,
    severity: str | None,
    include_snoozed: bool,
    size: int,
    cursor: str | None,
) -> Data:
    args: Data = {"run": run, "visible": list(models), "limit": size + 1}
    where = _FINDINGS
    if severity:
        where += " AND f.severity=:severity"
        args["severity"] = severity
    if not include_snoozed:
        where += " AND s.finding_id IS NULL"
    if cursor:
        level, definition, key = await paging.read(cursor)
        where += " AND (f.severity,f.definition_id,f.id)>(:level,:definition,:key)"
        args.update(level=level, definition=UUID(definition), key=UUID(key))
    counts = await conn.execute(
        text(
            """
            SELECT count(*) FILTER (WHERE f.severity='blocking') AS blocking,
                count(*) FILTER (WHERE f.severity='warning' AND s.finding_id IS NULL) AS warning,
                count(s.finding_id) AS snoozed
        """
            + _FINDINGS
        ),
        args,
    )
    rows = await conn.execute(
        text(f"""
            SELECT f.id,f.definition_id,f.stable_id,f.rule,f.version,f.pointer,f.severity,
                rf.evidence,s.reason,s.created_at,s.until_at,{SNOOZE_REVISION} AS snooze_revision
            {where}
            ORDER BY f.severity,f.definition_id,f.id LIMIT :limit
        """),
        args,
    )
    page = rows.mappings().all()
    names = await ontology.review_names(conn, {models[r["definition_id"]].content_id for r in page})
    items = [_finding(dict(row), models[row["definition_id"]], names) for row in page]
    return paging.page(items, size, ("severity", "definitionId", "key")) | {
        "counts": dict(counts.mappings().one())
    }


async def report(
    definitions: ontology.Definitions,
    ctx: RequestContext,
    *,
    run: UUID | None = None,
    change: UUID | None = None,
    domain: UUID | None = None,
    definition: UUID | None = None,
    severity: str | None = None,
    include_snoozed: bool = False,
    size: int | None = None,
    cursor: str | None = None,
) -> Data:
    """按编号可回看旧运行。当前清单只采用本版本最近完成的证据，单列更新的尝试。"""
    limit = page_size(size)
    async with definitions.engine.begin() as conn:
        await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        await authorize(conn, ctx)
        if domain and not access.can(ctx, access.Operation.HEALTH, access.ResourceRef(domain)):
            raise DomainError("not_found")
        selected = None
        if run:
            selected = await _run(conn, None, run=run)
            if not selected:
                raise DomainError("not_found")
            change = selected["change_id"]
            include_snoozed = True
        revision = await revision_of(conn, ctx, definitions, change, draft=run is None)
        latest = await _run(conn, change)
        result: Data = {"items": []}
        if latest:
            current = latest["release"] == ctx.release and latest["revision"] == revision
            if not run:
                if current and latest["state"] == "complete":
                    selected = latest
                else:
                    result["latest"] = _status(latest, current)
                    if current:
                        prior = await _run(conn, change, complete=True)
                        if (
                            prior
                            and prior["release"] == ctx.release
                            and prior["revision"] == revision
                        ):
                            selected = prior
            if selected:
                result["run"] = _status(selected, current and selected["id"] == latest["id"])
        if not selected or selected["state"] != "complete":
            if cursor:
                raise DomainError("invalid_cursor", "检查范围已变化，请从第一页重新查询。")
            return result
        models = await visible_models(conn, ctx, selected["id"])
        visible = {
            k: m
            for k, m in models.items()
            if (not domain or m.domain_id == domain) and (not definition or k == definition)
        }
        comparisons = [
            {
                "definitionId": key,
                **{k: item[k] for k in ("onlyInView", "onlyInRequest", "duplicateKeys")},
            }
            for key, item in sorted((selected["comparisons"] or {}).items())
            if UUID(key) in visible
        ]
        if comparisons:
            result["viewComparisons"] = comparisons
        paging = Cursor(
            ctx,
            definitions.keys,
            {
                "run": str(selected["id"]),
                "domain": str(domain),
                "definition": str(definition),
                "severity": severity,
                "includeSnoozed": include_snoozed,
            },
        )
        return result | await _page(
            conn, selected["id"], visible, paging, severity, include_snoozed, limit, cursor
        )
