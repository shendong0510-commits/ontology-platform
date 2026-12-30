"""按条件顺序计算全部结果。输入已经按属性类型校验，区分省略参数和显式空值。"""

import operator
from datetime import datetime
from decimal import Decimal
from typing import Any

from ...infra.idempotency import Data
from ..ontology import api as ontology

_COMPARE = {
    "eq": operator.eq,
    "ne": operator.ne,
    "gt": operator.gt,
    "gte": operator.ge,
    "lt": operator.lt,
    "lte": operator.le,
}


def comparable(kind: str, value: Any) -> Any:
    """小数按十进制值比较，时间按绝对时刻比较。日期使用规范日期字符串。"""
    if value is None:
        return None
    if kind in ("decimal", "integer"):
        return Decimal(value)
    if kind == "timestamp":
        return datetime.fromisoformat(value)
    return value


def operand(ref: Data, values: Data, rows: dict[str, Data]) -> Any:
    name = ref["parameter"]
    if "property" in ref:
        return rows.get(name, {}).get(ref["property"])
    return values.get(name)


def evaluate(cond: Data, kind: str, values: Data, rows: dict[str, Data], instant: datetime) -> bool:
    """空值不参与普通比较，包括不等于。只有专用的空值判断可命中。"""
    op: str = cond["op"]
    left = operand(cond["left"], values, rows)
    if op in ("isNull", "notNull"):
        return (left is None) == (op == "isNull")
    if left is None:
        return False
    left = comparable(kind, left)
    right = cond["right"]
    if op == "in":
        return any(left == comparable(kind, v) for v in right["values"])
    if "submitTime" in right:
        other = instant
    else:
        raw = right["value"] if "value" in right else operand(right, values, rows)
        if raw is None:
            return False
        other = comparable(kind, raw)
    return bool(_COMPARE[op](left, other))


def results(
    doc: Data,
    docs: dict[str, Data],
    versions: Data,
    values: Data,
    rows: dict[str, Data],
    missing: set[str],
    instant: datetime,
) -> list[Data]:
    """只要条件需要不可见的对象就不计算，不把未知当成条件失败或空值。"""
    items = []
    for cond in doc["conditions"]:
        left = cond["left"]
        name = left["parameter"]
        item: Data = {"id": cond["id"], "message": cond["message"]}
        if versions:
            item["version"] = versions["conditionVersions"][cond["id"]]
        if {name, cond.get("right", {}).get("parameter")} & missing:
            item.update(status="unknown", reason="未能读取所需对象。")
        elif (
            name not in values
            and not doc["parameters"][name]["required"]
            and cond["op"] not in ("isNull", "notNull")
        ):
            item["status"] = "not_applicable"
        else:
            kind = ontology.field_type(doc, docs, left)
            item["status"] = "met" if evaluate(cond, kind, values, rows, instant) else "failed"
        items.append(item)
    return items
