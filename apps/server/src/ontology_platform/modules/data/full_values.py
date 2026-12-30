"""把生效的值约束编译成固定快照上的统计条件。约束值只作查询参数。"""

import re
from datetime import UTC, date, datetime, timedelta
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal, InvalidOperation, localcontext
from functools import lru_cache
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ...infra.errors import DomainError
from .probe import identifier
from .scan_checks import ColumnRef, ScanTable, ValueCheck


def _invalid() -> DomainError:
    return DomainError("invalid_input", "请核对生效约束的规范文本、基础类型和整值表达式。")


def value_zone(table: ScanTable, check: ValueCheck) -> ZoneInfo | None:
    """带偏移列由 UTC 会话读取。本地时间按属性、表、连接的顺序解释。"""
    native = table.column(check.column)["nativeType"]
    if native == "timestamptz":
        return ZoneInfo("UTC")
    if native != "timestamp":
        return None
    try:
        return ZoneInfo(check.source_timezone or table.zone or "")
    except ZoneInfoNotFoundError, ValueError, OSError:
        raise DomainError("invalid_input", "请为时间列声明有效的源端时区。") from None


@lru_cache(maxsize=256)
def _uncertain(zone: ZoneInfo, year: int) -> tuple[tuple[datetime, datetime], ...]:
    """在 UTC 时间轴按日查找偏移变化，再按秒二分。跳过与重复的本地时间都不能猜。"""
    day = timedelta(days=1)
    second = timedelta(seconds=1)
    start = datetime(year, 1, 1, tzinfo=UTC) - day
    stop = datetime(year + 1, 1, 1, tzinfo=UTC) + day
    windows = []
    before = start.astimezone(zone).utcoffset()
    while start < stop:
        end = start + day
        after = end.astimezone(zone).utcoffset()
        if before is not None and after is not None and after != before:
            lo, hi = start, end
            while hi - lo > second:
                mid = lo + ((hi - lo) // second // 2) * second
                if mid.astimezone(zone).utcoffset() == before:
                    lo = mid
                else:
                    hi = mid
            edge = hi.replace(tzinfo=None)
            windows.append((edge + min(before, after), edge + max(before, after)))
        start, before = end, after
    return tuple(windows)


def _numeric(value: str, native: str, op: str, args: list[object]) -> str | bool:
    """按列的最小单位向内取整边界。不能表示的可选值不能四舍五入成另一个合法值。"""
    if native in ("float", "double"):
        args.append(value)
        return "CAST(%s AS FLOAT)" if native == "float" else "CAST(%s AS DOUBLE)"
    if native in ("int", "long"):
        bits = 31 if native == "int" else 63
        minimum, maximum = -(1 << bits), (1 << bits) - 1
        scale = 0
        target = "BIGINT"
    else:
        size = re.fullmatch(r"decimal\((\d+),(\d+)\)", native)
        if not size:
            raise _invalid()
        precision, scale = int(size[1]), int(size[2])
        minimum, maximum = 1 - 10**precision, 10**precision - 1
        target = f"DECIMAL({precision},{scale})"
    number = Decimal(value)
    with localcontext() as context:
        context.prec = max(40, len(value))
        units = number.scaleb(scale)
        if units < minimum:
            return op == ">="
        if units > maximum:
            return op == "<="
        rounded = units.to_integral_value(rounding=ROUND_CEILING if op == ">=" else ROUND_FLOOR)
        if op == "=" and units != rounded:
            return False
        args.append(format(rounded.scaleb(-scale), "f"))
    return f"CAST(%s AS {target})"


def _bound(raw: str, native: str, op: str, zone: ZoneInfo | None, args: list[object]) -> str | bool:
    if not isinstance(raw, str):
        raise _invalid()
    if native == "string":
        args.append(raw)
        return "%s"
    if native == "boolean":
        if op != "=" or raw not in {"true", "false"}:
            raise _invalid()
        args.append(raw == "true")
        return "%s"
    if native == "date":
        if date.fromisoformat(raw).isoformat() != raw:
            raise _invalid()
        args.append(raw)
        return "CAST(%s AS DATE)"
    if zone:
        if not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
            r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])",
            raw,
        ):
            raise _invalid()
        instant = datetime.fromisoformat(raw)
        local = instant.astimezone(zone).replace(tzinfo=None)
        args.append(local.isoformat(" ", timespec="microseconds"))
        return "CAST(%s AS DATETIME(6))"
    if (native in ("int", "long") and "." in raw) or not re.fullmatch(
        r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?", raw
    ):
        raise _invalid()
    return _numeric(raw, native, op, args)


def _predicate(
    name: str, native: str, check: ValueCheck, zone: ZoneInfo | None, args: list[object]
) -> str:
    """空值单列计数。非空值只要违反一项就计一行，不累加同一行的多种错误。"""
    rules = check.constraints
    if rules.keys() - {"oneOf", "range", "pattern", "scale"}:
        raise _invalid()
    parts = []
    if "oneOf" in rules:
        choices = [_bound(item["value"], native, "=", zone, args) for item in rules["oneOf"]]
        options = ",".join(x for x in choices if isinstance(x, str))
        parts.append(f"{name} IN ({options})" if options else "FALSE")
    if "range" in rules:
        bounds = rules["range"]
        if not bounds or bounds.keys() - {"min", "max"}:
            raise _invalid()
        for side, raw in bounds.items():
            op = ">=" if side == "min" else "<="
            length = native == "string"
            limit = _bound(raw, "long" if length else native, op, zone, args)
            expression = f"CHAR_LENGTH({name})" if length else name
            parts.append(f"{expression} {op} {limit}" if isinstance(limit, str) else str(limit))
    if "scale" in rules:
        scale = rules["scale"]
        if type(scale) is not int or scale < 0:
            raise _invalid()
        if native in ("float", "double"):
            kind = "FLOAT" if native == "float" else "DOUBLE"
            parts.append(f"CAST(ROUND({name},{min(scale, 324)}) AS {kind})={name}")
        elif native.startswith("decimal("):
            if scale < int(native.split(",")[1][:-1]):
                parts.append(f"TRUNCATE({name},{scale})={name}")
        else:
            raise _invalid()
    if "pattern" in rules:
        pattern = rules["pattern"]
        if native != "string" or not pattern.startswith(r"\A(?:") or not pattern.endswith(r")\z"):
            raise _invalid()
        parts.append(f"REGEXP({name},%s)")
        args.append(pattern)
    return " AND ".join(parts) or "TRUE"


def value_sql(
    table: ScanTable,
    checks: list[ValueCheck],
    years: dict[ColumnRef, list[int]],
    locator: str | None = None,
) -> tuple[str, list[object]]:
    """同一张表的值检查共用一次聚合。定位仅在单项失败后按已发布键另查。"""
    columns, counts = [], ["COUNT(*)"]
    args: list[object] = []
    if locator and len(checks) != 1:
        raise _invalid()
    for i, check in enumerate(checks):
        col = table.column(check.column)
        native = col["nativeType"]
        ref = identifier(col["name"])
        if native == "timestamptz":
            ref = f"CAST({ref} AS DATETIME(6))"
        name = f"v{i}"
        columns.append(f"{ref} AS {name}")
        zone = value_zone(table, check)
        try:
            valid = _predicate(name, native, check, zone, args)
        except InvalidOperation, ValueError, KeyError, TypeError, OverflowError, AttributeError:
            raise _invalid() from None
        invalid = f"{name} IS NOT NULL AND NOT COALESCE(({valid}), FALSE)"
        counts += [f"COUNT(*)-COUNT({name})", f"COUNT(IF({invalid},1,NULL))"]
        unknown = []
        if zone and not locator and zone.utcoffset(None) is None:
            for year in years.get(check.column, []):
                if not 1 < year < 9999:
                    raise DomainError("data_unavailable", "源端本地时间不能确定。")
                for start, end in _uncertain(zone, year):
                    unknown.append(f"({name} >= %s AND {name} < %s)")
                    args.extend((start, end))
        counts.append(f"COUNT(IF({' OR '.join(unknown)},1,NULL))" if unknown else "0")
    if locator:
        columns.append(f"{locator} AS row_key")
    source = f"FROM (SELECT {','.join(columns)} FROM {table.sql()}) v"
    if args:
        # 参数按 MySQL 协议绑定，元数据标识符中的百分号是字面量。
        source = source.replace("%", "%%")
    if locator:
        return f"SELECT row_key {source} WHERE ({invalid})", args
    return f"SELECT {','.join(counts)} {source}", args
