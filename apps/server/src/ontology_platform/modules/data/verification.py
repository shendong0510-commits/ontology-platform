"""核验结论只属于一张表的一个快照和一份用途。任务事务之外完成湖表扫描。"""

import json
from dataclasses import dataclass, field
from datetime import UTC
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from ..access import api as access
from .catalog import _FROM, _SOURCE, _VISIBLE, Catalog
from .connections import enqueue_task
from .discovery import Location
from .events import GATE_JOB, changed
from .full_scan import constraints
from .identity import lock_table
from .points import Coverage
from .probe import UNAVAILABLE
from .profiling import scan
from .scan_checks import Counted, FullCheck, MaxCheck, Maximum
from .watermarks import column_check, declaration, instant, save_coverage


async def queue_latest(
    conn: AsyncConnection,
    table: UUID,
    release: int,
    digest: str,
    trace: Trace,
    *,
    manual: bool = False,
) -> str | None:
    """持表锁核对最新指针，队列与核验记录一起提交，重复请求合并到在途任务。"""
    await lock_table(conn, table)
    row = (
        await conn.execute(
            text(
                "SELECT t.main_snapshot,t.metadata_version "
                + _SOURCE
                + " AND t.id=:id AND t.status='listed' AND t.identity_state='confirmed' AND t.main_snapshot IS NOT NULL"
            ),
            {"id": table},
        )
    ).first()
    if not row:
        return None
    snap = row.main_snapshot
    params = {
        "table": table,
        "snapshot": snap,
        "digest": digest,
        "version": row.metadata_version,
        "manual": manual,
    }
    queued = await conn.scalar(
        text("""
        INSERT INTO platform.data_verification AS old(table_id,snapshot_id,digest,metadata_version,state)
        VALUES(:table,:snapshot,:digest,:version,'queued')
        ON CONFLICT(table_id,snapshot_id,digest) DO UPDATE SET
          state='queued',metadata_version=:version,reason=NULL,retry_at=NULL
        WHERE old.state IN ('queued','skipped') OR
          (old.state='incomplete' AND old.retry_at<=clock_timestamp()) OR
          (old.state='unknown_schema' AND old.metadata_version<>:version) OR
          (:manual AND old.state<>'verified')
        RETURNING true
    """),
        params,
    )
    if not queued and not manual:
        return None
    return await enqueue_task(
        conn,
        GATE_JOB,
        f"{table}:{snap}:{digest}",
        {
            "tableId": str(table),
            "snapshotId": str(snap),
            "digest": digest,
            "release": release,
            "manual": manual,
        },
        trace,
    )


async def source_at(conn: AsyncConnection, table: UUID, snapshot: int) -> Data | None:
    row = (
        (
            await conn.execute(
                text(
                    """SELECT t.id,t.connection_id,t.table_uuid,t.namespace,t.name,t.metadata_version,
            t.watermark,t.settings_revision,coalesce(t.source_timezone,c.source_timezone) AS zone,
            c.catalog,t.main_snapshot,t.schema_id AS current_schema,s.schema_id,s.snapshot_id,
            s.committed_at,s.expired,d.columns,c.report->'checks' @>
            '[{"key":"schemaHistory","status":"passed"}]'::jsonb AS history """
                    + _FROM
                    + """
        JOIN platform.data_snapshot s ON s.table_id=t.id AND s.snapshot_id=:snapshot
        LEFT JOIN platform.data_schema d ON d.table_id=t.id AND d.schema_id=s.schema_id
        """
                    + _VISIBLE
                    + """
        AND t.id=:id AND t.status='listed' AND t.identity_state='confirmed'
        """
                ),
                {"id": table, "snapshot": snapshot},
            )
        )
        .mappings()
        .first()
    )
    return dict(row) if row else None


@dataclass(frozen=True)
class Outcome:
    source: Data
    digest: str
    state: str
    reason: str | None = None
    evidence: Data = field(default_factory=dict)
    coverage: Coverage | None = None


async def aggregate(
    catalog: Catalog, trace: Trace, source: Data, spec: Data | None
) -> tuple[Data, Coverage | None]:
    """同一扫描汇总所有键与可用的水位列。水位未知不阻止读取已核验事实。"""
    checks: list[FullCheck] = []
    if spec:
        checks.extend(constraints(spec, source["columns"]))
    water = source["watermark"]
    value = None
    if water["kind"] == "column":
        try:
            checks.append(column_check(water, source["columns"], source["zone"]))
        except DomainError as exc:
            value = Coverage(reason=exc.detail)
    ctx = RequestContext(trace, system_operation=access.Operation.VERIFY)
    result = (
        await scan(
            catalog,
            ctx,
            source["id"],
            source["snapshot_id"],
            checks,
            rule_version=spec["ruleVersion"] if spec else 1,
        )
        if checks
        else {}
    )
    evidence: Data = {}
    for check, out in result.items():
        if isinstance(out, Counted):
            evidence["rows"] = out.denominator
            evidence.setdefault("keys", []).append(dict(out.problems))
        elif isinstance(check, MaxCheck) and isinstance(out, Maximum):
            zone = source["zone"] if water["column"]["nativeType"] == "timestamp" else None
            stamp = instant(out.value, zone) if out.value else None
            value = (
                Coverage(stamp, source["committed_at"].astimezone(UTC))
                if stamp
                else Coverage(reason="水位列为空或本地时间不能唯一确定。")
            )
    if water["kind"] == "control":
        value = await declaration(catalog, trace, source)
    return evidence, value


async def verify(
    catalog: Catalog, job: jobs.Job, source: Data, spec: Data, *, pinned: bool
) -> Outcome:
    """最新任务避开积压。送审指定的快照即便 main 前进也按原版本核验。"""
    key = spec["digest"]
    snap = source["snapshot_id"]
    loc = Location(source["catalog"], source["namespace"], source["name"])
    try:
        if spec["tableId"] != str(source["id"]) or (
            spec.get("tableUuid") and spec["tableUuid"] != str(source["table_uuid"])
        ):
            return Outcome(source, key, "failed", "表身份与发布的映射不符。")
        if not pinned and (
            source["main_snapshot"] != snap or await loc.main(catalog.probe, job.trace) != snap
        ):
            return Outcome(source, key, "skipped", "主分支已变化，等待核验最新快照。")
        if (source["expired"] and not job.payload.get("manual")) or not await catalog.probe.query(
            job.trace,
            f"SELECT snapshot_id FROM {loc.sql('$snapshots')} WHERE snapshot_id={int(snap)}",
        ):
            return Outcome(source, key, "failed", "指定快照已过期。", {"expired": True})
        if not source["columns"] or (
            not source["history"] and source["schema_id"] != source["current_schema"]
        ):
            return Outcome(
                source, key, "unknown_schema", "无法核对快照结构，请同步元数据后重新检查。"
            )
        evidence, value = await aggregate(catalog, job.trace, source, spec)
        errors = {k for counts in evidence["keys"] for k, n in counts.items() if n}
        if errors:
            labels = {"null": "空值", "blank": "空白", "duplicate": "重复"}
            reasons = "、".join(v for k, v in labels.items() if k in errors)
            return Outcome(
                source, key, "failed", f"键存在{reasons}，请修复来源后重新检查。", evidence
            )
        return Outcome(source, key, "verified", evidence=evidence, coverage=value)
    except DomainError as exc:
        if exc.code != "dependency_unavailable":
            return Outcome(
                source, key, "failed", exc.detail, {"expired": exc.code == "data_unavailable"}
            )
    except UNAVAILABLE:
        pass
    if job.attempt <= 3:
        raise jobs.TemporaryFailure("湖表核验暂时不可用")
    return Outcome(source, key, "incomplete", "核验未完成，稍后自动重试。")


async def record(
    conn: AsyncConnection, job: jobs.Job, out: Outcome, *, pinned: bool = False
) -> None:
    """晚到的普通任务只能完成仍在排队的记录。指定任务可以接手跳过或未完成的记录。"""
    src = out.source
    table = src["id"]
    await lock_table(conn, table)
    params = {
        "id": table,
        "snapshot": src["snapshot_id"],
        "digest": out.digest,
        "state": out.state,
        "reason": out.reason,
        "version": src["metadata_version"],
        "evidence": json.dumps(out.evidence),
        "rechecked": bool(job.payload.get("manual") and out.state == "verified"),
    }
    active = await conn.scalar(
        text(
            "SELECT 1 "
            + _SOURCE
            + """ AND t.id=:id AND t.status='listed' AND t.identity_state='confirmed'
              AND EXISTS (SELECT 1 FROM platform.data_snapshot s
                WHERE s.table_id=t.id AND s.snapshot_id=:snapshot
                AND s.schema_id IS NOT DISTINCT FROM :schema)"""
        ),
        params | {"schema": src["schema_id"]},
    )
    if not active:
        return
    if pinned:
        await conn.execute(
            text("""
            INSERT INTO platform.data_verification AS old(table_id,snapshot_id,digest,metadata_version,state)
            VALUES(:id,:snapshot,:digest,:version,'queued')
            ON CONFLICT(table_id,snapshot_id,digest) DO UPDATE SET state='queued'
            WHERE old.state IN ('skipped','incomplete')
        """),
            params,
        )
    saved = await conn.scalar(
        text("""
        UPDATE platform.data_verification SET state=:state,reason=:reason,metadata_version=:version,
            checked_at=clock_timestamp(),evidence=CAST(:evidence AS jsonb),attempts=attempts+1,
            retry_at=CASE WHEN :state='incomplete' THEN clock_timestamp()+
                make_interval(mins=>least(360,30*(1<<least(attempts,4)))) END
        WHERE table_id=:id AND snapshot_id=:snapshot AND digest=:digest
          AND (state='queued' OR (:rechecked AND state='verified'))
        RETURNING true
    """),
        params,
    )
    availability_changed = False
    if out.evidence.get("expired"):
        availability_changed = bool(
            await conn.scalar(
                text("""
            UPDATE platform.data_snapshot SET expired=true
            WHERE table_id=:id AND snapshot_id=:snapshot AND NOT expired RETURNING true
        """),
                params,
            )
        )
    elif src["expired"] and job.payload.get("manual") and out.state == "verified":
        # 文件恢复后须在同一主分支上实扫成功，不能仅凭历史缓存恢复可读性。
        availability_changed = bool(
            await conn.scalar(
                text("""
            UPDATE platform.data_snapshot s SET expired=false FROM platform.data_table t
            WHERE s.table_id=:id AND s.snapshot_id=:snapshot AND t.id=s.table_id
              AND t.main_snapshot=s.snapshot_id AND t.metadata_version=:version AND s.expired
            RETURNING true
        """),
                params,
            )
        )
    if saved or availability_changed:
        coverage = await save_coverage(conn, src, out.coverage) if out.coverage else None
        await changed(
            conn,
            job.trace,
            table,
            snapshotId=str(src["snapshot_id"]),
            digest=out.digest,
            state=out.state,
            reason=out.reason or (coverage.reason if coverage else None),
        )
