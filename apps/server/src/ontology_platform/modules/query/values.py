"""在 JSON、Doris 参数和结果之间按属性类型转换，保留长整数和小数精度。"""

import re
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology
from .manifest import Read

MAX_SAFE = 2**53 - 1


def source_zone(read: Read, prop: Data) -> ZoneInfo:
    source = prop["source"]
    if source.get("kind") == "action" or source.get("nativeType") == "timestamptz":
        return ZoneInfo("UTC")
    zone = source.get("sourceTimezone") or read.point(source["tableId"])["zone"]
    if not zone:
        raise DomainError("data_unavailable", "请先设置来源时区。")
    return ZoneInfo(zone)


def parameter(read: Read, prop: Data, value: Any) -> Any:
    """拒绝隐式布尔、整数和文本互转，日期时间按源列的当地时刻比较。"""
    kind = prop["baseType"]
    try:
        if kind == "string" and isinstance(value, str) and "\x00" not in value:
            return value
        if kind == "integer" and (
            type(value) is int or (isinstance(value, str) and re.fullmatch(r"-?[0-9]+", value))
        ):
            number = int(value)
            if -(2**63) <= number < 2**63:
                return number
        if kind == "boolean" and type(value) is bool:
            return value
        if (
            kind == "decimal"
            and isinstance(value, str)
            and re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", value)
        ):
            return Decimal(value)
        if (
            kind == "date"
            and isinstance(value, str)
            and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value)
        ):
            return date.fromisoformat(value)
        if (
            kind == "timestamp"
            and isinstance(value, str)
            and re.fullmatch(
                r"\d{4}-\d\d-\d\d[Tt]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:[Zz]|[+-]\d\d:\d\d)", value
            )
        ):
            stamp = datetime.fromisoformat(value.upper())
            return stamp.astimezone(source_zone(read, prop)).replace(tzinfo=None)
    except ValueError, OverflowError:
        pass
    raise DomainError("invalid_input", "条件值与属性类型不匹配。")


def output(read: Read, prop: Data, value: Any) -> Any:
    if value is None:
        return None
    kind = prop["baseType"]
    if kind == "integer":
        number = int(value)
        return number if abs(number) <= MAX_SAFE else str(number)
    if kind == "decimal":
        rendered = format(Decimal(repr(value)) if isinstance(value, float) else value, "f")
        if (
            prop.get("source", {}).get("kind") == "action"
            and "scale" not in prop.get("constraints", {})
            and "." in rendered
        ):
            return rendered.rstrip("0").rstrip(".")
        return rendered
    if kind == "boolean":
        return bool(value)
    if kind == "date":
        return value.isoformat()
    if kind == "timestamp":
        if not read.zone:
            raise DomainError("data_unavailable", "请先设置业务时区。")
        stamp = data.source_instant(value, source_zone(read, prop).key)
        if stamp is None:
            raise DomainError("data_unavailable", "源端本地时间不能确定。")
        return stamp.astimezone(ZoneInfo(read.zone)).isoformat()
    return str(value)


def issue(prop: Data, value: Any) -> str | None:
    """只报告有权看到的值违反的约束名，不用合法选项的显示词替代。"""
    if value is None:
        return "required" if prop.get("required") else None
    raw = str(value).lower() if isinstance(value, bool) else str(value)
    for name, rule in prop.get("constraints", {}).items():
        if not ontology.value_matches(prop["baseType"], raw, {name: rule}):
            return str(name)
    return None


def freshness(
    name: str, points: list[Data], now: datetime, *, committed_at: datetime | None = None
) -> Data:
    result: Data = {"objectType": name, "behind": any(p["behind"] for p in points)}
    if not points and committed_at is not None:
        return {
            **result,
            "coveredThrough": committed_at.astimezone(UTC).isoformat(),
            "lagSeconds": max(0, int((now - committed_at).total_seconds())),
            "stale": False,
        }
    unknown = next((p for p in points if not p["covered"]), None)
    if not points or unknown:
        result["unknownReason"] = (unknown or {}).get("unknown") or "没有可用业务水位。"
        return result
    times = [datetime.fromisoformat(p["covered"]) for p in points]
    covered = min(times)
    return {
        **result,
        "coveredThrough": covered.astimezone(UTC).isoformat(),
        "lagSeconds": max(0, int((now - covered).total_seconds())),
        "stale": any(
            (now - t).total_seconds() > p["stale"] for t, p in zip(times, points, strict=True)
        ),
    }
