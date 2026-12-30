"""水位来自控制表声明或专用时间列。快照提交时刻仅用于校验，不能替代声明。"""

from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from .catalog import _FROM, _VISIBLE, Catalog
from .discovery import Location
from .full_scan import resolve
from .points import Coverage
from .probe import UNAVAILABLE
from .scan_checks import MaxCheck

_CONTROL = {
    "table_ref": "string",
    "snapshot_id": "long",
    "covered_until": "timestamptz",
    "declared_at": "timestamptz",
}


def instant(value: datetime | str, zone: str | None) -> datetime | None:
    """Doris 可能按文本返回带偏移的时间。本地时间必须能唯一往返 UTC。"""
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return None
    if value.tzinfo is not None:
        return value.astimezone(UTC)
    tz = ZoneInfo(zone) if zone else UTC
    candidates = {value.replace(tzinfo=tz, fold=f).astimezone(UTC) for f in (0, 1)}
    valid = [d for d in candidates if d.astimezone(tz).replace(tzinfo=None) == value]
    return valid[0] if len(valid) == 1 else None


def column_check(setting: Data, columns: list[Data], zone: str | None) -> MaxCheck:
    ref = setting["column"]
    if ref["nativeType"] == "timestamp" and not zone:
        raise DomainError("invalid_input", "请先为不带时区的水位列声明源端时区。")
    if ref["nativeType"] not in {"timestamp", "timestamptz"}:
        raise DomainError("invalid_input", "水位列须为时间列。")
    return MaxCheck(resolve(ref, columns))


async def control_table(
    conn: AsyncConnection, connection: UUID, control: UUID, *, editing: bool = False
) -> Data:
    """配置时核对当前结构，读取声明时核对控制表自己的快照结构。"""
    row = (
        (
            await conn.execute(
                text(
                    "SELECT c.catalog,t.namespace,t.name,t.main_snapshot,s.columns "
                    + _FROM
                    + """
        LEFT JOIN platform.data_snapshot p ON p.table_id=t.id AND p.snapshot_id=t.main_snapshot
        JOIN platform.data_schema s ON s.table_id=t.id AND
            s.schema_id=CASE WHEN :editing THEN t.schema_id ELSE p.schema_id END
        """
                    + _VISIBLE
                    + """
        AND t.id=:id AND t.connection_id=:connection AND t.status='listed'
        AND t.identity_state='confirmed' AND c.sync_error IS NULL AND (:editing OR NOT p.expired)
        """
                ),
                {"id": control, "connection": connection, "editing": editing},
            )
        )
        .mappings()
        .first()
    )
    if not row or not _CONTROL.items() <= {
        (c["name"], c["nativeType"]) for c in row["columns"] if c["supported"]
    }:
        raise DomainError("invalid_input", "请核对同一连接内控制表的身份、快照和声明列。")
    return dict(row)


async def declaration(catalog: Catalog, trace: Trace, source: Data) -> Coverage:
    """只允许沿连续的 replace 指针回溯，优先选最近一层，再取最新声明。"""
    try:
        async with catalog.engine.connect() as conn:
            control = await control_table(
                conn, source["connection_id"], UUID(source["watermark"]["table"])
            )
            chain = list(
                await conn.scalars(
                    text("""
                WITH RECURSIVE chain(seq,snapshot_id) AS (
                    SELECT max(seq),snapshot_id FROM platform.data_main_change
                    WHERE table_id=:id AND snapshot_id=:snapshot GROUP BY snapshot_id
                    UNION ALL
                    SELECT m.seq,m.snapshot_id FROM chain x
                    JOIN platform.data_snapshot s ON s.table_id=:id AND s.snapshot_id=x.snapshot_id
                    JOIN platform.data_main_change m ON m.table_id=:id AND m.seq=x.seq-1
                    WHERE s.operation='replace' AND m.snapshot_id=s.parent_id
                ) SELECT snapshot_id FROM chain ORDER BY seq DESC
            """),
                    {"id": source["id"], "snapshot": source["snapshot_id"]},
                )
            )
        if not chain:
            return Coverage(reason="未登记这个快照的主分支记录。")
        loc = Location(control["catalog"], control["namespace"], control["name"])
        snap = int(control["main_snapshot"])
        if await loc.main(catalog.probe, trace) != snap:
            return Coverage(reason="控制表已更新，等待同步。")
        ids = ",".join(str(int(n)) for n in chain)
        rows = await catalog.probe.query(
            trace,
            f"SELECT covered_until,declared_at FROM {loc.sql()} FOR VERSION AS OF {snap} "
            f"WHERE table_ref=%s AND snapshot_id IN ({ids}) "
            f"ORDER BY FIELD(snapshot_id,{ids}),declared_at DESC LIMIT 1",
            f"{source['namespace']}.{source['name']}",
        )
        if rows and rows[0][0] and rows[0][1]:
            covered, declared = (instant(value, None) for value in rows[0])
            if covered is None or declared is None:
                return Coverage(reason="控制表的覆盖时间或声明时间无法确认。")
            return Coverage(covered, declared)
        return Coverage(reason="控制表没有对应快照的声明。")
    except (*UNAVAILABLE, DomainError):
        return Coverage(reason="暂时无法核对控制表声明。")


async def save_coverage(conn: AsyncConnection, source: Data, value: Coverage) -> Coverage:
    """只比较已验证的水位。锁定设置修订，拒绝旧任务及迟到的旧声明。"""
    params: dict[str, Any] = {
        "id": source["id"],
        "snapshot": source["snapshot_id"],
        "revision": source["settings_revision"],
        "covered": value.covered_until,
        "declared": value.declared_at,
    }
    row = (
        await conn.execute(
            text("""
        SELECT t.highest_coverage,s.coverage_revision,s.declared_at
        FROM platform.data_table t JOIN platform.data_snapshot s ON t.id=s.table_id
        WHERE t.id=:id AND t.settings_revision=:revision AND s.snapshot_id=:snapshot
        FOR UPDATE OF t,s
    """),
            params,
        )
    ).first()
    if not row or (
        row.coverage_revision == source["settings_revision"]
        and row.declared_at
        and value.declared_at
        and value.declared_at < row.declared_at
    ):
        return value
    if value.covered_until and value.declared_at:
        if value.covered_until > value.declared_at + timedelta(minutes=1):
            value = Coverage(None, value.declared_at, "覆盖时间超前于声明时间超过一分钟。")
        elif row.highest_coverage and value.covered_until < row.highest_coverage:
            value = Coverage(None, value.declared_at, "覆盖时间早于已确认的最高水位。")
        else:
            await conn.execute(
                text("""
                UPDATE platform.data_table SET highest_coverage=:covered,
                  highest_declared=:declared,highest_snapshot=:snapshot WHERE id=:id
            """),
                params,
            )
    await conn.execute(
        text("""
        UPDATE platform.data_snapshot SET covered_until=:covered,declared_at=:declared,
            coverage_reason=:reason,coverage_revision=:revision
        WHERE table_id=:id AND snapshot_id=:snapshot
    """),
        params | {"covered": value.covered_until, "reason": value.reason},
    )
    return value
