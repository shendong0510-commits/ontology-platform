"""指定快照的全量扫描。逐项确认身份并缓存统计，定位键只按需在后台读取。"""

import json
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from datetime import datetime
from uuid import UUID

from sqlalchemy import text

from ...infra.canonical import digest
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .catalog import _FROM, _SCHEMA_AVAILABLE, _VISIBLE, Catalog
from .discovery import Location
from .full_matches import match_sql, targets
from .full_values import value_sql, value_zone
from .probe import UNAVAILABLE, identifier
from .scan_checks import (
    BothEndsCheck,
    ColumnRef,
    Counted,
    FullCheck,
    FullResult,
    KeyCheck,
    MatchCheck,
    MaxCheck,
    Maximum,
    PairCheck,
    ScanTable,
    TableAt,
    ValueCheck,
    match,
)

type LocalCheck = KeyCheck | PairCheck | MaxCheck
type Points = dict[tuple[UUID, int], ScanTable]


def resolve(ref: Data, columns: list[Data]) -> ColumnRef:
    """按映射时的完整原生类型核对，不接受放宽或同名重建。"""
    key = ColumnRef(ref.get("fieldId"), ref["name"])
    col = match(key, columns)
    if not col or not col["supported"] or col["nativeType"] != ref["nativeType"]:
        raise DomainError("state_conflict", "映射列缺失、身份或原生类型已变更，请核对映射。")
    return ColumnRef(key.field_id, col["name"])


def constraints(spec: Data, columns: list[Data]) -> list[KeyCheck | PairCheck]:
    """键本身即使不作为属性暴露，也必须在该快照中单独核对。"""
    if not spec["columns"] or bool(spec.get("key")) == bool(spec.get("pair")):
        raise DomainError("state_conflict", "发布的表约束缺少明确的键。")
    for ref in spec["columns"]:
        resolve(ref, columns)
    checks: list[KeyCheck | PairCheck] = []
    if spec.get("key"):
        checks.append(KeyCheck(resolve(spec["key"], columns)))
    else:
        pair = [resolve(col, columns) for col in spec["pair"]]
        if len(pair) != 2 or pair[0] == pair[1]:
            raise DomainError("state_conflict", "关联表需要两个不同的键列。")
        checks.append(PairCheck((pair[0], pair[1])))
    checks.extend(KeyCheck(resolve(c, columns), True) for c in spec.get("uniqueColumns", []))
    return checks


def _sql(
    location: Location, snapshot: int, columns: list[Data], checks: Sequence[LocalCheck]
) -> str:
    """重复数为重复组涉及的总行数。可空外键只查非空值，关联键按列对分组。"""
    select = []
    counts = ["COUNT(*)"]
    for i, check in enumerate(checks):
        refs = check.columns if isinstance(check, PairCheck) else (check.column,)
        names = []
        types = []
        aliases = []
        for j, ref in enumerate(refs):
            col = match(ref, columns)
            if not col or not col["supported"]:
                raise DomainError("state_conflict", "快照中没有可核验的列。")
            name = identifier(col["name"])
            alias = f"v{i}_{j}"
            select.append(f"{name} AS {alias}")
            names.append(name)
            types.append(col["nativeType"])
            aliases.append(alias)
        if isinstance(check, MaxCheck):
            if types[0] not in {"timestamp", "timestamptz"}:
                raise DomainError("invalid_input", "水位列必须是时间列。")
            counts.append(f"MAX({aliases[0]})")
            continue
        select.append(f"COUNT(*) OVER (PARTITION BY {','.join(names)}) AS n{i}")
        valid = " AND ".join(f"{a} IS NOT NULL" for a in aliases)
        nullable = isinstance(check, KeyCheck) and check.nullable
        blanks = (
            f"{aliases[0]} REGEXP '^[[:space:]]*$'"
            if isinstance(check, KeyCheck) and not nullable and types[0] == "string"
            else "FALSE"
        )
        counts.extend(
            [
                "0" if nullable else f"COUNT(IF(NOT ({valid}),1,NULL))",
                f"COUNT(IF({blanks},1,NULL))",
                f"COUNT(IF({valid} AND NOT ({blanks}) AND n{i}>1,1,NULL))",
            ]
        )
    return (
        f"SELECT {','.join(counts)} FROM (SELECT {','.join(select)} FROM "
        f"{location.sql()} FOR VERSION AS OF {int(snapshot)}) checked_rows"
    )


def _encode(row: tuple[object, ...], checks: Sequence[LocalCheck]) -> list[Data]:
    results: list[Data] = []
    offset = 1
    for check in checks:
        if isinstance(check, MaxCheck):
            value = row[offset]
            results.append({"maximum": str(value) if value is not None else None})
            offset += 1
        else:
            results.append(
                {
                    "rows": row[0],
                    "problems": dict(
                        zip(("null", "blank", "duplicate"), row[offset : offset + 3], strict=True)
                    ),
                }
            )
            offset += 3
    return results


async def _tables(
    catalog: Catalog, wanted: set[tuple[UUID, int]], *, allow_expired: bool
) -> Points:
    """一次从目录取得所有参与方，固定版本无法确认结构时不退到当前结构。"""
    ids, snapshots = zip(*wanted, strict=True)
    async with catalog.engine.connect() as conn:
        rows = await conn.execute(
            text(
                """
                SELECT t.id,t.table_uuid,t.connection_id,c.catalog,t.namespace,t.name,
                    s.snapshot_id,s.schema_id,s.expired,d.columns,
                    coalesce(t.source_timezone,c.source_timezone) AS zone
            """
                + _FROM
                + """
                JOIN unnest(CAST(:ids AS uuid[]),CAST(:snapshots AS bigint[])) w(id,snap)
                    ON t.id=w.id
                JOIN platform.data_snapshot s ON s.table_id=w.id AND s.snapshot_id=w.snap
                JOIN platform.data_schema d ON d.table_id=t.id AND d.schema_id=s.schema_id
            """
                + _VISIBLE
                + " AND t.status='listed' AND t.identity_state='confirmed' AND "
                + _SCHEMA_AVAILABLE
            ),
            {"ids": list(ids), "snapshots": list(snapshots)},
        )
    tables = {}
    for row in rows:
        if row.expired and not allow_expired:
            raise DomainError("data_unavailable", "指定快照已过期。")
        tables[row.id, row.snapshot_id] = ScanTable(
            row.id,
            row.snapshot_id,
            row.connection_id,
            row.table_uuid,
            row.schema_id,
            Location(row.catalog, row.namespace, row.name),
            row.columns,
            row.zone,
            row.expired,
        )
    if tables.keys() != wanted:
        raise DomainError("state_conflict", "指定快照、表身份或结构已不可用。")
    return tables


@asynccontextmanager
async def snapshot_key(
    catalog: Catalog, ctx: RequestContext, target: TableAt, table_uuid: str | None
) -> AsyncIterator[tuple[str, str]]:
    """供后台核对跨来源的对象键。列名取自指定快照，扫描前后都要核实表身份。"""
    access.require(ctx, access.Operation.CHECK)
    wanted = {(target.table, target.snapshot)}
    tables = await _tables(catalog, wanted, allow_expired=False)
    point = tables[target.table, target.snapshot]
    if point.table_uuid != (UUID(table_uuid) if table_uuid else None):
        raise DomainError("state_conflict", "主表身份已改变，请重新检查。")
    try:
        yield point.sql(), identifier(point.column(target.column)["name"])
    except UNAVAILABLE:
        raise DomainError("dependency_unavailable", "未能核对行动写入与主表的键。") from None
    if tables != await _tables(catalog, wanted, allow_expired=False):
        raise DomainError("state_conflict", "核对期间主表已变化，请重新检查。")


def _refs(check: FullCheck) -> tuple[ColumnRef, ...]:
    return check.columns if isinstance(check, (PairCheck, BothEndsCheck)) else (check.column,)


def _key(source: ScanTable, tables: Points, check: FullCheck, version: str | int) -> str:
    """共用缓存只记录统计。每个匹配摘要独立包含相应的目标，不能依赖批次顺序。"""
    inputs: list[object] = [
        "full-v2",
        version,
        type(check).__name__,
        source.identity(*_refs(check)),
    ]
    if isinstance(check, (BothEndsCheck, MatchCheck)):
        inputs.extend(tables[t.table, t.snapshot].identity(t.column) for t in targets(check))
    elif isinstance(check, KeyCheck):
        inputs.append(check.nullable)
    elif isinstance(check, ValueCheck):
        zone = value_zone(source, check)
        inputs.extend([check.constraints, zone.key if zone else None])
    return digest(inputs)


async def _compute(
    catalog: Catalog,
    ctx: RequestContext,
    source: ScanTable,
    tables: Points,
    missing: list[FullCheck],
) -> dict[FullCheck, Data]:
    """键和最大值合批，值约束合批，跨表匹配按各自目标单独聚合。"""
    result: dict[FullCheck, Data] = {}
    local = [c for c in missing if isinstance(c, (KeyCheck, PairCheck, MaxCheck))]
    if local:
        sql = _sql(source.location, source.snapshot, source.columns, local)
        raw = (await catalog.probe.query(ctx.trace, sql))[0]
        result.update(zip(local, _encode(raw, local), strict=True))

    values = [c for c in missing if isinstance(c, ValueCheck)]
    if values:
        years: dict[ColumnRef, list[int]] = {}
        for check in values:
            zone = value_zone(source, check)
            if zone and zone.utcoffset(None) is None and check.column not in years:
                # 只取涉及的年份，以服务端时区库计算本地时刻重叠和缺口。
                col = identifier(source.column(check.column)["name"])
                rows = await catalog.probe.query(
                    ctx.trace,
                    f"SELECT DISTINCT YEAR({col}) FROM {source.sql()} WHERE {col} IS NOT NULL",
                )
                years[check.column] = [int(y) for (y,) in rows]
        sql, args = value_sql(source, values, years)
        raw = (await catalog.probe.query(ctx.trace, sql, *args))[0]
        for i, check in enumerate(values):
            nulls, invalid, unknown = raw[1 + 3 * i : 4 + 3 * i]
            if unknown:
                raise DomainError("data_unavailable", "源端本地时间重复或不存在，时间不能确定。")
            result[check] = {"rows": raw[0], "problems": {"null": nulls, "invalid": invalid}}

    for item in missing:
        if isinstance(item, (MatchCheck, BothEndsCheck)):
            others = [tables[t.table, t.snapshot] for t in targets(item)]
            sql, kinds = match_sql(source, item, others)
            raw = (await catalog.probe.query(ctx.trace, sql))[0]
            result[item] = {"rows": raw[0], "problems": dict(zip(kinds, raw[1:], strict=True))}
    return result


async def _locate(
    catalog: Catalog,
    ctx: RequestContext,
    source: ScanTable,
    tables: Points,
    results: dict[FullCheck, FullResult],
) -> None:
    """只以指定发布认可的主表或扩展表键定位。新表、新列、关联表不取键。"""
    if not catalog.specs or not ctx.release:
        return
    async with catalog.engine.connect() as conn:
        specs = await catalog.published(conn, ctx.release)

    def published(point: ScanTable, refs: tuple[ColumnRef, ...]) -> bool:
        spec = specs.get(point.table)
        if not spec or spec["tableId"] != str(point.table):
            return False
        if spec.get("tableUuid") and str(point.table_uuid) != spec["tableUuid"]:
            return False
        columns = [point.column(ref) for ref in refs]
        declared = [
            ColumnRef(r.get("fieldId"), r["name"], r["nativeType"])
            for r in spec["columns"]
            if r.get("tableId", spec["tableId"]) == spec["tableId"]
        ]
        return all(any(match(r, [col]) for r in declared) for col in columns)

    key = specs.get(source.table, {}).get("key")
    if (
        not key
        or key.get("role") not in ("primary", "extension")
        or not key.get("unique")
        or not key.get("nonEmpty")
        or key.get("tableId", str(source.table)) != str(source.table)
    ):
        return
    ref = ColumnRef(key.get("fieldId"), key["name"], key["nativeType"])
    col = match(ref, source.columns)
    if (
        not col
        or not col["supported"]
        or col["nativeType"] not in ("int", "long", "string")
        or not published(source, (ref,))
    ):
        return
    locator = identifier(col["name"])
    valid = "row_key IS NOT NULL"
    if col["nativeType"] == "string":
        valid += " AND NOT (row_key REGEXP '^[[:space:]]*$')"
    for item, out in results.items():
        if not isinstance(out, Counted) or not published(source, _refs(item)):
            continue
        args: list[object] = []
        if isinstance(item, KeyCheck) and out.problems["duplicate"]:
            name = identifier(source.column(item.column)["name"])
            sql = (
                f"SELECT {locator} AS row_key FROM {source.sql()} GROUP BY {locator} HAVING COUNT(*) > 1"
                if name == locator
                else f"SELECT row_key FROM (SELECT {locator} AS row_key,COUNT(*) OVER (PARTITION BY {name}) AS n "
                f"FROM {source.sql()} WHERE {name} IS NOT NULL) d WHERE n > 1"
            )
        elif isinstance(item, ValueCheck) and out.problems["invalid"]:
            sql, args = value_sql(source, [item], {}, locator)
        elif isinstance(item, (MatchCheck, BothEndsCheck)) and out.problems["unmatched"]:
            others = [tables[t.table, t.snapshot] for t in targets(item)]
            if not all(
                published(p, (t.column,)) for p, t in zip(others, targets(item), strict=True)
            ):
                continue
            sql, _ = match_sql(source, item, others, locator)
        else:
            continue
        rows = await catalog.probe.query(
            ctx.trace,
            f"SELECT DISTINCT row_key FROM ({sql}) bad WHERE {valid} ORDER BY row_key LIMIT 20",
            *args,
        )
        results[item] = Counted(out.denominator, out.problems, tuple(row[0] for row in rows))


async def full_scan(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    snapshot: int,
    checks: Sequence[FullCheck],
    rule_version: str | int,
    *,
    include_locators: bool = False,
) -> Mapping[FullCheck, FullResult]:
    """后台按指定快照检查。先核权、核对全部来源，再使用缓存。"""
    health = ctx.system_operation == access.Operation.CHECK
    access.require(
        ctx, access.Operation.CHECK if health or include_locators else access.Operation.VERIFY
    )
    wanted = {(table, snapshot)}
    for item in checks:
        if isinstance(item, (MatchCheck, BothEndsCheck)):
            if item.rows is not None or (
                isinstance(item, BothEndsCheck)
                and (len(item.targets) != 2 or len(item.columns) != 2)
            ):
                raise DomainError("invalid_input", "全量匹配请指定完整的两端，行数设为 None。")
            wanted.update((ref.table, ref.snapshot) for ref in targets(item))
    # 只有核验任务允许在文件恢复后实扫过期版本，不能用缓存恢复读取。
    recovery = not health and all(isinstance(c, (KeyCheck, PairCheck, MaxCheck)) for c in checks)
    tables = await _tables(catalog, wanted, allow_expired=recovery)
    source = tables[table, snapshot]
    keys = {c: _key(source, tables, c, rule_version) for c in checks}
    params = {"id": table, "snapshot": snapshot}
    async with catalog.engine.connect() as conn:
        cached = {
            r.digest: r.result
            for r in await conn.execute(
                text("""
            SELECT digest,result FROM platform.data_scan_result WHERE table_id=:id
            AND snapshot_id=:snapshot AND digest=ANY(:keys)
            AND created_at>clock_timestamp()-interval '30 days'
        """),
                params | {"keys": [] if source.expired else list(keys.values())},
            )
        }
    missing = [c for c, k in keys.items() if k not in cached]
    result: dict[FullCheck, FullResult] = {}
    try:
        computed = await _compute(catalog, ctx, source, tables, missing)
        for check, k in keys.items():
            entry = computed[check] if check in computed else cached[k]
            if isinstance(check, MaxCheck):
                result[check] = Maximum(
                    datetime.fromisoformat(entry["maximum"]) if entry["maximum"] else None
                )
            else:
                result[check] = Counted(entry["rows"], entry["problems"])
        if include_locators:
            await _locate(catalog, ctx, source, tables, result)
    except UNAVAILABLE as error:
        if any(
            hint in str(error).lower()
            for hint in (
                "filenotfound",
                "file not found",
                "no such file",
                "cannot find snapshot",
                "unknown snapshot",
            )
        ):
            raise DomainError("data_unavailable", "快照已过期或数据文件缺失。") from None
        raise DomainError("dependency_unavailable", "未能完成全表核验。") from None
    if (missing or include_locators) and tables != await _tables(
        catalog, wanted, allow_expired=recovery
    ):
        raise DomainError("state_conflict", "扫描期间表身份、结构或时区发生变化，请重新检查。")
    if computed:
        async with catalog.engine.begin() as conn:
            await conn.execute(
                text("""
                INSERT INTO platform.data_scan_result(table_id,snapshot_id,digest,result)
                VALUES(:id,:snapshot,:digest,CAST(:result AS jsonb))
                ON CONFLICT(table_id,snapshot_id,digest) DO UPDATE
                SET result=EXCLUDED.result,created_at=EXCLUDED.created_at
                WHERE data_scan_result.created_at<=clock_timestamp()-interval '30 days'
            """),
                [
                    params | {"digest": keys[c], "result": json.dumps(v)}
                    for c, v in computed.items()
                ],
            )
    return result
