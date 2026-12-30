"""对照证据随检查任务的结果落库，不改写已经冻结的检查清单。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology
from ..query import api as query
from .candidates import Candidate
from .evidence import Observation, fingerprint
from .rechecks import record_batches
from .source_inputs import unique_keys


def candidate_batches(task: Candidate) -> set[str]:
    """在复用历史批次前核对本轮的表、快照和全量检查项。"""
    if not task.manifest.get("views"):
        return set()
    points = task.manifest["snapshots"]
    expected = {
        key: {k: v for k, v in point.items() if k != "checksDigest"}
        for key, point in points.items()
    }
    record_batches(task.lake, {**task.manifest, "snapshots": expected})
    return {
        key
        for key in task.lake.groups
        if points[key].get("checksDigest") == expected[key]["checksDigest"]
    }


async def previous_comparisons(
    conn: AsyncConnection, run: UUID | None, release: int, task: Candidate
) -> Data:
    """仅发布后的局部重查可沿用上次对照。核验失败或结构变化时重新比较。"""
    # 新发布还没有日检时，只接受同一基线、同一份内容和设置的完整送审或发布证据。
    row = await conn.scalar(
        text("""
        SELECT j.result->'viewComparisons' FROM platform.check_run r
        JOIN platform.job j ON j.id=r.job_id AND j.state='succeeded'
        WHERE r.state='complete' AND r.fingerprint=:digest
          AND ((r.id=:id AND r.stage='published' AND r.release=:release)
            OR (CAST(:id AS uuid) IS NULL AND r.stage IN ('submit','publish') AND r.release=:base))
        ORDER BY r.ordinal DESC LIMIT 1
    """),
        {"id": run, "release": release, "base": release - 1, "digest": fingerprint(task.manifest)},
    )
    return dict(row or {})


def issue(key: str, detail: str, field: str = "/view") -> Observation:
    return Observation(
        "LOG-006", UUID(key), UUID(key), field, "blocking", {"scope": "full", "detail": detail}
    )


async def compare_views(
    catalog: data.Catalog,
    ctx: RequestContext,
    task: Candidate,
    prior: Data,
    attempt: int,
    *,
    batches: set[str] | None = None,
) -> Data:
    """只在重查询队列运行。对照中换快照时丢弃整轮，下次重新取已验证的读取点。"""
    views = task.manifest.get("views", {})
    if not views:
        return {}
    blocked = {str(o.definition_id) for o in task.issues if o.severity == "blocking"}
    docs = task.documents.values()
    specs = ontology.declared_tables(docs, set(unique_keys(docs)))
    checked = None
    if batches is not None:
        failed = {o.evidence.get("tableId") for o in task.issues if o.severity == "blocking"}
        checked = {}
        for key in batches - failed:
            point = task.manifest["snapshots"][key]
            table = UUID(key)
            checked[table] = data.CheckedSnapshot(
                specs[table]["digest"], point["id"], point["schemaId"], task.manifest["tables"][key]
            )
    results: Data = {}
    for key, digest in views.items():
        if key in blocked or task.documents[key]["objectType"] in blocked:
            continue
        if key in prior:
            record = prior[key]
        else:
            try:
                diff = await query.compare_view(
                    catalog, ctx, task.documents[key], task.graph, specs, checked=checked
                )
            except query.SnapshotChanged as exc:
                if attempt <= 3:
                    raise jobs.TemporaryFailure("对照期间快照发生变化，等待核验后重试。") from exc
                raise DomainError("data_not_ready", "等待来源快照稳定并通过核验后重试。") from exc
            except DomainError as error:
                task.issues.append(issue(key, error.detail or "无法完成视图对照，请核对来源。"))
                continue
            record = {
                "createSha256": digest,
                "snapshots": diff.snapshots,
                "onlyInView": diff.only_in_view,
                "onlyInRequest": diff.only_in_request,
                "duplicateKeys": diff.duplicate_keys,
            }
        results[key] = record
        extra, missing, duplicate = (
            record["onlyInView"],
            record["onlyInRequest"],
            record["duplicateKeys"],
        )
        if extra or missing or duplicate:
            detail = f"视图独有 {extra} 行，读法独有 {missing} 行，重复键多出 {duplicate} 行。"
            task.issues.append(issue(key, detail, "/columns"))
    return results
