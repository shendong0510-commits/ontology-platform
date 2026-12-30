"""在调用方的读取清单事务内按表和核验摘要批量解析读取点，不访问湖。"""

import json
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .catalog import check_sources
from .discovery import Location


@dataclass(frozen=True)
class ColumnAt:
    name: str
    native_type: str
    field_id: int | None
    doris_type: str


@dataclass(frozen=True)
class Coverage:
    covered_until: datetime | None = None
    declared_at: datetime | None = None
    reason: str | None = None


@dataclass(frozen=True)
class Behind:
    snapshot: int | None
    reason: str
    state: str
    checked_at: datetime | None


@dataclass(frozen=True)
class ReadPoint:
    table: UUID
    location: Location | None
    state: Literal["ok", "not_ready", "unavailable"]
    reason: str | None
    snapshot: int | None
    schema_id: str | None
    columns: Mapping[int | str, ColumnAt]
    coverage: Coverage
    stale_after: timedelta
    zone: ZoneInfo | None
    behind: Behind | None
    committed_at: datetime | None = None
    empty: bool | None = None


@dataclass(frozen=True)
class CheckedSnapshot:
    """整单检查中按候选用途完成全量扫描的表，只用于本轮视图对照。"""

    digest: str
    snapshot: int
    schema_id: str
    table: Data


def column_map(columns: list[Data]) -> dict[int | str, ColumnAt]:
    return {
        c["fieldId"] if c.get("fieldId") is not None else c["name"]: ColumnAt(
            c["name"], c["nativeType"], c.get("fieldId"), c["dorisType"]
        )
        for c in columns
    }


async def verified_snapshot(tx: AsyncConnection, table: UUID, snapshot: int, digest: str) -> bool:
    """已有回执的来源还须保留与原表规则一致的核验结果。"""
    ok = await tx.scalar(
        text("""
            SELECT EXISTS (
                SELECT FROM platform.data_verification
                WHERE table_id=:table AND snapshot_id=:snapshot AND digest=:digest AND state='verified'
            )
        """),
        {"table": table, "snapshot": snapshot, "digest": digest},
    )
    if not ok:
        return False
    try:
        await schema_at(tx, table, snapshot)
    except DomainError as error:
        if error.code == "data_unavailable":
            return False
        raise
    return True


async def schema_at(
    tx: AsyncConnection, table: UUID, snapshot: int
) -> Mapping[int | str, ColumnAt]:
    """重读指定快照时只用它自己的结构。"""
    cols = await tx.scalar(
        text("""
            SELECT d.columns FROM platform.data_snapshot s JOIN platform.data_schema d
            USING(table_id,schema_id) JOIN platform.data_table t ON t.id=s.table_id
            JOIN platform.data_connection c ON c.id=t.connection_id
            WHERE s.table_id=:table AND s.snapshot_id=:snapshot AND NOT s.expired
              AND t.status='listed' AND c.status='enabled' AND c.synced_at IS NOT NULL
              AND (cardinality(c.namespaces)=0 OR t.namespace=ANY(c.namespaces))
              AND (t.schema_id=s.schema_id OR c.report->'checks' @>
                '[{"key":"schemaHistory","status":"passed"}]'::jsonb)
        """),
        {"table": table, "snapshot": snapshot},
    )
    if not cols:
        raise DomainError("data_unavailable", "指定快照已过期或结构无法确认。")
    return column_map(cols)


# 先按指针顺序选中最近的好快照，之后才判定它是否过期或已无法读取。
_POINTS = """
SELECT w.key::uuid AS id,t.namespace,t.name,c.catalog,t.status,t.identity_state,t.main_snapshot,
    t.schema_id AS current_schema,t.stale_after_minutes,t.settings_revision,t.watermark,
    coalesce(t.source_timezone,c.source_timezone) AS zone,
    c.status='enabled' AND c.synced_at IS NOT NULL AND
        (cardinality(c.namespaces)=0 OR t.namespace=ANY(c.namespaces)) AS enabled,
    c.report->'checks' @> '[{"key":"schemaHistory","status":"passed"}]'::jsonb AS history,
    best.snapshot_id,best.empty,s.committed_at,s.schema_id,s.expired,s.covered_until,s.declared_at,s.coverage_reason,
    s.coverage_revision,d.columns,v.state,v.reason,v.checked_at,
    EXISTS (SELECT 1 FROM platform.data_verification a
            WHERE a.table_id=t.id AND a.digest=w.value) AS started,
    (v.state='queued' OR EXISTS (
        SELECT 1 FROM platform.job j WHERE j.kind='data.table_uses_changed'
          AND j.state IN ('queued','running') AND j.payload->'tables' @>
              jsonb_build_array(jsonb_build_object('tableId',w.key,'digest',w.value))
    )) AS waiting
FROM jsonb_each_text(CAST(:wanted AS jsonb)) w
LEFT JOIN platform.data_table t ON t.id=w.key::uuid
LEFT JOIN platform.data_connection c ON c.id=t.connection_id
LEFT JOIN platform.data_verification v ON v.table_id=t.id AND v.snapshot_id=t.main_snapshot
    AND v.digest=w.value
LEFT JOIN LATERAL (
    SELECT p.snapshot_id,h.evidence->>'rows'='0' AS empty FROM platform.data_main_change p
    JOIN platform.data_verification h USING(table_id,snapshot_id)
    WHERE p.table_id=t.id AND p.seq<=t.confirmed_seq AND h.digest=w.value AND h.state='verified'
    ORDER BY p.seq DESC LIMIT 1
) best ON true
LEFT JOIN platform.data_snapshot s ON s.table_id=t.id AND s.snapshot_id=best.snapshot_id
LEFT JOIN platform.data_schema d ON d.table_id=t.id AND d.schema_id=s.schema_id
"""


def _point(row: Data) -> ReadPoint:
    location = Location(row["catalog"], row["namespace"], row["name"]) if row["name"] else None
    stale = timedelta(minutes=row["stale_after_minutes"] or 30)
    zone = ZoneInfo(row["zone"]) if row["zone"] else None
    pending = row["identity_state"] == "pending"
    snapshot = row["snapshot_id"]
    reason = row["reason"] or "最新快照正在等待核验。"
    state: Literal["ok", "not_ready", "unavailable"] = "unavailable"
    if not row["enabled"]:
        reason = "连接未启用或表不在可用范围内。"
    elif row["status"] != "listed":
        reason = "原表已消失或被替换，请核对来源和映射。"
    elif snapshot is None:
        if pending:
            reason = "表身份待确认，确认边界内没有可用快照。"
        elif row["main_snapshot"] is None and not row["waiting"]:
            reason = "来源还没有主分支快照，写入后自动核验。"
        elif row["waiting"] or not row["started"]:
            state, reason = "not_ready", "当前发布的核验尚未完成。"
    elif row["expired"]:
        reason = "最近的已验证快照已过期或文件缺失。"
    elif not row["columns"] or (not row["history"] and row["schema_id"] != row["current_schema"]):
        reason = "当前连接无法读取该快照的历史结构。"
    else:
        state = "ok"
    if state != "ok":
        return ReadPoint(
            row["id"],
            location,
            state,
            reason,
            None,
            None,
            {},
            Coverage(reason=reason),
            stale,
            zone,
            None,
        )
    behind = None
    if pending or snapshot != row["main_snapshot"]:
        behind = Behind(
            row["main_snapshot"],
            "表身份待确认。" if pending else reason,
            "pending" if pending else row["state"] or "queued",
            row["checked_at"],
        )
    if row["watermark"]["kind"] == "none":
        coverage = Coverage(reason="未设置业务水位。")
    elif row["settings_revision"] != row["coverage_revision"]:
        coverage = Coverage(reason="等待按当前设置核对业务水位。")
    else:
        coverage = Coverage(row["covered_until"], row["declared_at"], row["coverage_reason"])
    return ReadPoint(
        row["id"],
        location,
        state,
        None,
        snapshot,
        row["schema_id"],
        column_map(row["columns"]),
        coverage,
        stale,
        zone,
        behind,
        row["committed_at"],
        row["empty"],
    )


async def read_points(tx: AsyncConnection, wanted: Mapping[UUID, str]) -> dict[UUID, ReadPoint]:
    """每张表只匹配传入的摘要。尚未核验的用途不会借用旧发布的证据。"""
    return await comparison_points(tx, wanted, {})


async def comparison_points(
    tx: AsyncConnection,
    wanted: Mapping[UUID, str],
    checked: Mapping[UUID, CheckedSnapshot],
) -> dict[UUID, ReadPoint]:
    """新用途在发布前没有闸门记录。已排队、失败或滞后的核验不能由检查结果替代。"""
    if not wanted:
        return {}
    result = await tx.execute(
        text(_POINTS), {"wanted": json.dumps({str(k): v for k, v in wanted.items()})}
    )
    points = {}
    pending = set()
    for row in result.mappings():
        key = row["id"]
        point = _point(dict(row))
        points[key] = point
        if (
            key in checked
            and point.state == "not_ready"
            and not row["started"]
            and not row["waiting"]
        ):
            pending.add(key)
    if not pending:
        return points
    # check_sources 只为未过期且可追溯结构的主快照返回列，不能回退到当前表的列。
    for key, source in (await check_sources(tx, pending)).items():
        candidate = checked[key]
        if (
            candidate.digest != wanted[key]
            or candidate.snapshot != source["snapshotId"]
            or candidate.schema_id != source["snapshotSchemaId"]
            or not source["snapshotColumns"]
            or source["identity"] != "confirmed"
            or source["status"] != "listed"
            or not source["enabled"]
            or any(source[k] != v for k, v in candidate.table.items() if k != "columns")
        ):
            continue
        points[key] = replace(
            points[key],
            state="ok",
            reason=None,
            snapshot=candidate.snapshot,
            schema_id=candidate.schema_id,
            columns=column_map(source["snapshotColumns"]),
        )
    return points
