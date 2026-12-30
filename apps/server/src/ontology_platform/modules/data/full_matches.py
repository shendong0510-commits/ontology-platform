"""固定源表及两端快照匹配键。目标先去重，双端始终在同一行判断。"""

from ...infra.errors import DomainError
from .probe import identifier
from .scan_checks import BothEndsCheck, ColumnRef, MatchCheck, ScanTable, TableAt


def targets(check: MatchCheck | BothEndsCheck) -> tuple[TableAt, ...]:
    return (check.target,) if isinstance(check, MatchCheck) else check.targets


def _key(table: ScanTable, ref: ColumnRef) -> tuple[str, bool]:
    col = table.column(ref)
    if col["nativeType"] not in {"string", "int", "long"}:
        raise DomainError("invalid_input", "链接键须为文本或整数。")
    return identifier(col["name"]), col["nativeType"] == "string"


def match_sql(
    source: ScanTable,
    check: MatchCheck | BothEndsCheck,
    others: list[ScanTable],
    locator: str | None = None,
) -> tuple[str, list[str]]:
    """单端保留向导的计数口径。双端另返回各端缺失与联合缺失，互有重叠不能相加。"""
    single = isinstance(check, MatchCheck)
    refs = (check.column,) if isinstance(check, MatchCheck) else check.columns
    projections, joins, nulls, blanks, misses = [], [], [], [], []
    counts = {}
    for i, (ref, other, right) in enumerate(zip(refs, others, targets(check), strict=True)):
        name, string = _key(source, ref)
        key, other_string = _key(other, right.column)
        if source.connection != other.connection or string != other_string:
            raise DomainError("invalid_input", "请选择同一连接中类型相同的键。")
        projections.append(f"{name} AS k{i}")
        if single and not locator:
            projections.append(f"COUNT(*) OVER (PARTITION BY {name}) AS frequency")
        joins.append(
            f"LEFT JOIN (SELECT DISTINCT {key} AS k FROM {other.sql()} "
            f"WHERE {key} IS NOT NULL) t{i} ON s.k{i}=t{i}.k"
        )
        null = f"s.k{i} IS NULL"
        blank = f"s.k{i} REGEXP '^[[:space:]]*$'" if string else "FALSE"
        valid = f"s.k{i} IS NOT NULL AND NOT ({blank})"
        miss = f"{valid} AND t{i}.k IS NULL"
        nulls.append(null)
        blanks.append(blank)
        misses.append(miss)
        prefix = "" if single else ("left_" if i == 0 else "right_")
        counts[prefix + "null"] = null
        counts[prefix + "blank"] = blank
        counts[prefix + "unmatched"] = miss
        if single and not locator:
            counts["duplicate"] = f"{valid} AND s.frequency > 1"

    if not single:
        present = f"NOT ({' OR '.join(nulls)})"
        blank = " OR ".join(blanks)
        counts["null"] = " OR ".join(nulls)
        counts["blank"] = f"{present} AND ({blank})"
        counts["unmatched"] = f"{present} AND NOT ({blank}) AND ({' OR '.join(misses)})"
    if locator:
        projections.append(f"{locator} AS row_key")
    tables = f"FROM (SELECT {','.join(projections)} FROM {source.sql()}) s {' '.join(joins)}"
    if locator:
        return f"SELECT s.row_key {tables} WHERE ({counts['unmatched']})", []
    metrics = ",".join(f"COUNT(IF({cond},1,NULL))" for cond in counts.values())
    return f"SELECT COUNT(*),{metrics} {tables}", list(counts)
