"""把同一张表的一个或两个外键放在同一批样本里核对，结果只含聚合计数。"""

from collections.abc import Sequence
from uuid import UUID

from ...infra.canonical import digest
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from .catalog import Catalog
from .profiling import (
    CurrentSnapshot,
    _counts,
    _key_column,
    _key_sample,
    _recheck,
    _stale,
    current_snapshot,
)
from .scan_checks import Counted, MatchCheck


def _query(
    source: CurrentSnapshot, targets: list[CurrentSnapshot], checks: Sequence[MatchCheck]
) -> str:
    """两侧先各自限行，目标键去重以免连接放大分母。联合命中按源行计。"""
    columns, frequencies, targets_sql, joins, hits = [], [], [], [], []
    counts = ["COUNT(*)"]
    for i, (target, check) in enumerate(zip(targets, checks, strict=True)):
        name, kind = _key_column(source, check.column)
        sql, other = _key_sample(target, check.target.column, 1000)
        if kind != other or source.connection_id != target.connection_id:
            raise DomainError("invalid_input", "请选择同一连接中类型相同的键。")
        columns.append(f"{name} AS k{i}")
        frequencies.append(f"COUNT(*) OVER (PARTITION BY k{i}) AS n{i}")
        nonblank = " AND NOT (k REGEXP '^[[:space:]]*$')" if kind == "string" else ""
        targets_sql.append(
            f"t{i} AS (SELECT DISTINCT k FROM ({sql}) v WHERE k IS NOT NULL{nonblank})"
        )
        joins.append(f"LEFT JOIN t{i} ON s.k{i}=t{i}.k")
        hits.append(f"t{i}.k IS NOT NULL")
        blank = f"s.k{i} REGEXP '^[[:space:]]*$'" if kind == "string" else "FALSE"
        valid = f"s.k{i} IS NOT NULL AND NOT ({blank})"
        counts.extend(
            [
                f"COUNT(*)-COUNT(s.k{i})",
                f"COUNT(IF({blank},1,NULL))",
                f"COUNT(IF({valid} AND s.n{i}>1,1,NULL))",
                f"COUNT(IF({valid} AND t{i}.k IS NULL,1,NULL))",
                f"(SELECT COUNT(*) FROM t{i})",
            ]
        )
    counts.append(f"COUNT(IF({' AND '.join(hits)},1,NULL))")
    return f"""
        WITH {",".join(targets_sql)}
        SELECT {",".join(counts)} FROM (
            SELECT src.*, {",".join(frequencies)} FROM (
                SELECT {",".join(columns)} FROM {source.location.sql()}
                FOR VERSION AS OF {int(source.id)} LIMIT 1000
            ) src
        ) s {" ".join(joins)}
    """


async def link_counts(
    catalog: Catalog,
    ctx: RequestContext,
    table: UUID,
    snapshot: int,
    checks: Sequence[MatchCheck],
    domain: UUID | None = None,
) -> tuple[list[tuple[Counted, int]], int]:
    """返回各端计数与目标有效键数、全部命中的源行数。命中缓存仍复核所有表。"""
    if len(checks) not in (1, 2) or any(c.rows != 1000 for c in checks):
        raise DomainError("invalid_input", "链接抽样需要一至两个键，每表上限 1,000 行。")
    source = await current_snapshot(catalog, ctx, table, domain)
    if source.id != snapshot:
        raise _stale()
    points = {table: source}
    targets = []
    for check in checks:
        ref = check.target
        if ref.table not in points:
            points[ref.table] = await current_snapshot(catalog, ctx, ref.table, domain)
        if points[ref.table].id != ref.snapshot:
            raise _stale()
        targets.append(points[ref.table])
    sql = _query(source, targets, checks)
    key = digest(
        [
            "link-sample-v1",
            sql,
            [[str(t), p.id, p.schema_id, p.revision] for t, p in points.items()],
        ]
    )
    values = await _counts(catalog, ctx, table, snapshot, key, sql)
    await _recheck(catalog, ctx, points, domain)
    result = []
    for i in range(len(checks)):
        start = 1 + i * 5
        nulls, blanks, duplicate, unmatched, keys = values[start : start + 5]
        counted = Counted(
            values[0],
            {"null": nulls, "blank": blanks, "duplicate": duplicate, "unmatched": unmatched},
        )
        result.append((counted, keys))
    return result, values[-1]
