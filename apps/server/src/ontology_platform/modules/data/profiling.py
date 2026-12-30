"""建模抽样只在选定主分支快照上聚合。列值从不跨过 Doris 的查询边界。"""

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, overload
from uuid import UUID

from sqlalchemy import text

from ...infra.canonical import digest
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .catalog import _SOURCE, Catalog
from .connections import view
from .discovery import Location
from .full_scan import full_scan
from .probe import UNAVAILABLE, identifier
from .scan_checks import (
    ColumnRef,
    Counted,
    CountingCheck,
    FullCheck,
    FullResult,
    MatchCheck,
)
from .scan_checks import match as _match


@dataclass(frozen=True)
class ProfileCheck:
    columns: tuple[ColumnRef, ...]
    rows: int = 1000


@dataclass(frozen=True)
class ColumnProfile:
    nulls: int
    blanks: int
    distinct: int


@dataclass(frozen=True)
class Profile:
    rows: int
    columns: Mapping[ColumnRef, ColumnProfile]


@dataclass(frozen=True)
class CurrentSnapshot:
    id: int
    schema_id: str
    columns: list[Data]
    current_columns: list[Data]
    location: Location
    revision: int
    connection_id: UUID


def _stale() -> DomainError:
    return DomainError("state_conflict", "来源已变化，请同步目录并重新选表。")


async def current_snapshot(
    catalog: Catalog, ctx: RequestContext, table: UUID, domain: UUID | None = None
) -> CurrentSnapshot:
    """只给出最新主分支自身结构已知的快照，不向历史回退。"""
    view(ctx, domain)
    async with catalog.engine.connect() as conn:
        row = (
            await conn.execute(
                text(
                    """
           SELECT t.connection_id,t.revision,t.status,t.identity_state,t.main_snapshot,c.catalog,t.namespace,t.name,
             (SELECT columns FROM platform.data_schema WHERE table_id=t.id AND schema_id=t.schema_id) AS current_columns,
             (SELECT jsonb_build_object('schema',s.schema_id,'columns',d.columns)
              FROM platform.data_snapshot s JOIN platform.data_schema d USING (table_id,schema_id)
              WHERE s.table_id=t.id AND s.snapshot_id=t.main_snapshot) AS snapshot
        """
                    + _SOURCE
                    + " AND t.id=:id AND c.sync_error IS NULL"
                ),
                {"id": table},
            )
        ).first()
        if not row:
            raise _stale()
        if row.status != "listed" or row.identity_state != "confirmed":
            raise DomainError("state_conflict", "请先核实表的来源和身份。")
        if row.main_snapshot is None or row.snapshot is None:
            raise DomainError("state_conflict", "还没有可确认结构的主分支快照，请稍后同步。")
    location = Location(row.catalog, row.namespace, row.name)
    try:
        if await location.main(catalog.probe, ctx.trace) != row.main_snapshot:
            raise _stale()
    except UNAVAILABLE:
        raise DomainError("dependency_unavailable", "无法读取主分支，请核对连接后重试。") from None
    return CurrentSnapshot(
        row.main_snapshot,
        row.snapshot["schema"],
        row.snapshot["columns"],
        row.current_columns,
        location,
        row.revision,
        row.connection_id,
    )


def _profile_sql(point: CurrentSnapshot, check: ProfileCheck) -> str:
    """先在子查询固定前 N 行，外层只返回分母和每列的三个计数。"""
    selections = []
    counts = ["COUNT(*)"]
    for i, ref in enumerate(check.columns):
        col = _match(ref, point.columns)
        if not col or not col["supported"]:
            raise DomainError("invalid_input", "该列在此快照中不可统计。")
        alias = f"v{i}"
        selections.append(f"{identifier(col['name'])} AS {alias}")
        blanks = (
            f"COUNT(IF({alias} REGEXP '^[[:space:]]*$',1,NULL))"
            if col["nativeType"] == "string"
            else "0"
        )
        counts.extend([f"COUNT(*)-COUNT({alias})", blanks, f"COUNT(DISTINCT {alias})"])
    return (
        f"SELECT {','.join(counts)} FROM (SELECT {','.join(selections) or '1'} FROM "
        f"{point.location.sql()} FOR VERSION AS OF {int(point.id)} LIMIT {check.rows}) sample_rows"
    )


def _key_column(point: CurrentSnapshot, ref: ColumnRef) -> tuple[str, str]:
    """按字段身份核对当前列和快照列，历史读取只引用快照上的列名。"""
    col = _match(ref, point.columns)
    current = _match(ref, point.current_columns)
    if not col or not current or col["nativeType"] != current["nativeType"]:
        raise _stale()
    native = col["nativeType"]
    if not col["supported"] or native not in {"string", "int", "long"}:
        raise DomainError("invalid_input", "键列须为文本或整数。")
    return identifier(col["name"]), "string" if native == "string" else "integer"


def _key_sample(point: CurrentSnapshot, ref: ColumnRef, rows: int) -> tuple[str, str]:
    name, kind = _key_column(point, ref)
    sql = (
        f"SELECT {name} AS k FROM {point.location.sql()} "
        f"FOR VERSION AS OF {int(point.id)} LIMIT {rows}"
    )
    return sql, kind


def _match_sql(source: CurrentSnapshot, target: CurrentSnapshot, check: MatchCheck) -> str:
    """两边先限行。源端保留重复组的每一行，目标端去重后只判断是否命中。"""
    if type(check.rows) is not int or not 1 <= check.rows <= 1000:
        raise DomainError("invalid_input", "键匹配只支持 1 至 1,000 行的样本。")
    if source.connection_id != target.connection_id:
        raise DomainError("invalid_input", "扩展表和主表须来自同一连接。")
    left, kind = _key_sample(source, check.column, check.rows)
    right, other = _key_sample(target, check.target.column, check.rows)
    if kind != other:
        raise DomainError("invalid_input", "扩展键和主键的类型须相同。")
    blank = "s.k REGEXP '^[[:space:]]*$'" if kind == "string" else "FALSE"
    valid = f"s.k IS NOT NULL AND NOT ({blank})"
    return f"""
        SELECT COUNT(*), COUNT(*) - COUNT(s.k), COUNT(IF({blank}, 1, NULL)),
               COUNT(IF({valid} AND s.frequency > 1, 1, NULL)),
               COUNT(IF({valid} AND t.k IS NULL, 1, NULL))
        FROM (SELECT k, COUNT(*) OVER (PARTITION BY k) AS frequency FROM ({left}) src) s
        LEFT JOIN (SELECT DISTINCT k FROM ({right}) dst) t ON s.k = t.k
    """


async def _counts(
    catalog: Catalog, ctx: RequestContext, table: UUID, snapshot: int, key: str, sql: str
) -> list[int]:
    """同一检查只缓存聚合行，调用方在返回前复核本次涉及的全部表。"""
    params = {"id": table, "snapshot": snapshot, "digest": key}
    async with catalog.engine.connect() as conn:
        cached: list[int] | None = await conn.scalar(
            text("""
            SELECT result FROM platform.data_scan_result WHERE table_id=:id AND snapshot_id=:snapshot
            AND digest=:digest AND created_at>clock_timestamp()-interval '30 days'
        """),
            params,
        )
    if cached is not None:
        return cached
    try:
        result = await catalog.probe.query(ctx.trace, sql)
        counts = [int(n) for n in result[0]]
    except (*UNAVAILABLE, ValueError, IndexError, TypeError):
        raise DomainError(
            "dependency_unavailable", "无法读取选定快照的统计，请刷新目录后重试。"
        ) from None
    async with catalog.engine.begin() as conn:
        await conn.execute(
            text("""
            INSERT INTO platform.data_scan_result(table_id,snapshot_id,digest,result)
            VALUES(:id,:snapshot,:digest,CAST(:result AS jsonb))
            ON CONFLICT(table_id,snapshot_id,digest) DO UPDATE
            SET result=EXCLUDED.result, created_at=EXCLUDED.created_at
            WHERE data_scan_result.created_at<=clock_timestamp()-interval '30 days'
        """),
            params | {"result": json.dumps(counts)},
        )
    return counts


@overload
async def scan(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    snapshot: int,
    checks: Sequence[ProfileCheck],
    domain: UUID | None = None,
) -> Mapping[ProfileCheck, Profile]: ...


@overload
async def scan[C: CountingCheck](
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    snapshot: int,
    checks: Sequence[C],
    domain: UUID | None = None,
    *,
    rule_version: int | str = 1,
    include_locators: bool = False,
) -> Mapping[C, Counted]: ...


@overload
async def scan(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    snapshot: int,
    checks: Sequence[FullCheck],
    domain: UUID | None = None,
    *,
    rule_version: int | str = 1,
    include_locators: bool = False,
) -> Mapping[FullCheck, FullResult]: ...


async def scan(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    snapshot: int,
    checks: Sequence[ProfileCheck | FullCheck],
    domain: UUID | None = None,
    *,
    rule_version: int | str = 1,
    include_locators: bool = False,
) -> Mapping[Any, Profile | FullResult]:
    """抽样使用当前主分支。后台检查独立成批，按指定快照及规则版本复用结果。"""
    full = [
        c
        for c in checks
        if not isinstance(c, ProfileCheck)
        and not (isinstance(c, MatchCheck) and c.rows is not None)
    ]
    if full:
        if len(full) != len(checks):
            raise DomainError("invalid_input", "样本和全表检查请分批请求。")
        return await full_scan(
            catalog, ctx, table, snapshot, full, rule_version, include_locators=include_locators
        )
    if include_locators:
        raise DomainError("invalid_input", "抽样不能读取问题定位键。")
    point = await current_snapshot(catalog, ctx, table, domain)
    if point.id != snapshot:
        raise _stale()
    profiles = [c for c in checks if isinstance(c, ProfileCheck)]
    if len(profiles) == len(checks):
        return await _profiles(catalog, ctx, table, point, profiles, domain)
    matches = [c for c in checks if isinstance(c, MatchCheck)]
    if len(matches) != len(checks):
        raise DomainError("invalid_input", "列统计和键匹配请分批请求。")
    return await _matches(catalog, ctx, table, point, matches, domain)


async def _profiles(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    point: CurrentSnapshot,
    checks: Sequence[ProfileCheck],
    domain: UUID | None,
) -> Mapping[ProfileCheck, Profile]:
    """沿用入口核准的结构和快照，统计完成后对照同一修订与有效身份。"""
    result: dict[ProfileCheck, Profile] = {}
    for check in checks:
        if (
            type(check.rows) is not int
            or not 1 <= check.rows <= 1000
            or len(set(check.columns)) != len(check.columns)
        ):
            raise DomainError("invalid_input", "样本上限为 1,000 行，列不可重复。")
        key = digest(
            [
                "profile-v1",
                point.schema_id,
                check.rows,
                [[col.field_id, col.name] for col in check.columns],
            ]
        )
        counts = await _counts(catalog, ctx, table, point.id, key, _profile_sql(point, check))
        result[check] = Profile(
            counts[0],
            {
                ref: ColumnProfile(*counts[1 + i * 3 : 4 + i * 3])
                for i, ref in enumerate(check.columns)
            },
        )
    await _recheck(catalog, ctx, {table: point}, domain)
    return result


async def _matches(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    point: CurrentSnapshot,
    checks: Sequence[MatchCheck],
    domain: UUID | None,
) -> Mapping[MatchCheck, Counted]:
    """同一目标表只核对一次主分支，缓存按两端快照、结构、列身份和样本上限隔离。"""
    points = {table: point}
    result = {}
    for check in checks:
        target = check.target
        if target.table not in points:
            points[target.table] = await current_snapshot(catalog, ctx, target.table, domain)
        other = points[target.table]
        if other.id != target.snapshot:
            raise _stale()
        sql = _match_sql(point, other, check)
        key = digest(
            [
                "match-v1",
                point.schema_id,
                check.column.field_id,
                check.column.name,
                str(target.table),
                other.id,
                other.schema_id,
                target.column.field_id,
                target.column.name,
                check.rows,
            ]
        )
        rows, nulls, blanks, duplicates, unmatched = await _counts(
            catalog, ctx, table, point.id, key, sql
        )
        result[check] = Counted(
            rows, {"null": nulls, "blank": blanks, "duplicate": duplicates, "unmatched": unmatched}
        )
    await _recheck(catalog, ctx, points, domain)
    return result


async def _recheck(
    catalog: Catalog,
    ctx: RequestContext,
    points: Mapping[UUID, CurrentSnapshot],
    domain: UUID | None,
) -> None:
    """一次读回所有表的有效身份、修订和快照，命中缓存也要检查调用人权限。"""
    async with catalog.engine.connect() as conn:
        rows = await conn.execute(
            text(
                "SELECT t.id,t.revision,t.main_snapshot"
                + _SOURCE
                + """
                AND t.id=ANY(:ids)
                AND t.status='listed' AND t.identity_state='confirmed' AND c.sync_error IS NULL
            """
            ),
            {"ids": list(points)},
        )
        if {r.id: (r.revision, r.main_snapshot) for r in rows} != {
            table: (point.revision, point.id) for table, point in points.items()
        }:
            raise _stale()
        caller = ctx
        if ctx.session_digest is not None:
            caller = RequestContext(ctx.trace, session_digest=ctx.session_digest, clock=ctx.clock)
            generation = await access.read_access(conn, caller)
            if caller.actor != ctx.actor:
                raise DomainError("unauthenticated")
            if generation != ctx.authz_generation:
                raise DomainError("forbidden")
        view(caller, domain)


async def table_profile(
    catalog: Catalog, ctx: RequestContext, table: UUID, revision: int, domain: UUID | None
) -> Data:
    """当前列与快照列按身份和原生类型取交集。新列无统计，不补成零。"""
    point = await current_snapshot(catalog, ctx, table, domain)
    if point.revision != revision:
        raise _stale()
    refs = []
    for col in point.current_columns:
        ref = ColumnRef(col.get("fieldId"), col["name"])
        match = _match(ref, point.columns)
        if match and col["supported"] and col["nativeType"] == match["nativeType"]:
            refs.append(ref)
    check = ProfileCheck(tuple(refs))
    profile = (await _profiles(catalog, ctx, table, point, [check], domain))[check]
    return {
        "snapshotId": str(point.id),
        "rows": profile.rows,
        "columns": [
            {
                "name": ref.name,
                "fieldId": ref.field_id,
                "nulls": stats.nulls,
                "blanks": stats.blanks,
                "distinct": stats.distinct,
            }
            for ref, stats in profile.columns.items()
        ],
    }
