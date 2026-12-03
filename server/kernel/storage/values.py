"""实现平台基础类型的兼容判断、值转换和输入校验。"""

import math
import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

from .normalization import MAX_SAFE_INTEGER

BASES = {"string", "boolean", "integer", "double", "decimal", "date", "timestamp"}


def typed_value(value: Any, data_type: dict[str, Any], *, nullable: bool = True) -> Any:
    """Return a comparison value without converting decimals or instants to strings."""
    if value is None:
        if nullable:
            return None
        raise ValueError("值不能为 null")
    base = data_type["base"]
    if data_type["array"]:
        if not isinstance(value, list):
            raise ValueError("需要一维数组")
        return tuple(typed_value(v, {"base": base, "array": False}, nullable=False) for v in value)
    if base == "string" and type(value) is str:
        return value
    if base == "boolean" and type(value) is bool:
        return value
    if base == "integer" and type(value) is int and abs(value) <= MAX_SAFE_INTEGER:
        return value
    if base == "double" and type(value) in {int, float} and math.isfinite(value):
        if type(value) is int and abs(value) > MAX_SAFE_INTEGER:
            raise ValueError("整数无法精确传输")
        return value
    if (
        base == "decimal"
        and type(value) is str
        and re.fullmatch(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?", value)
    ):
        try:
            decimal = Decimal(value)
        except InvalidOperation as exc:
            raise ValueError("十进制值超出解析范围") from exc
        if decimal.is_finite():
            return decimal
        raise ValueError("十进制值必须有限")
    if base == "date" and type(value) is str and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return date.fromisoformat(value)
    if (
        base == "timestamp"
        and type(value) is str
        and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z", value)
    ):
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    raise ValueError("值不符合声明的逻辑类型")


def compatible(source: dict[str, Any], target: dict[str, Any]) -> bool:
    return source == target or (
        source["base"] == "integer"
        and target["base"] == "double"
        and source["array"] == target["array"]
    )
