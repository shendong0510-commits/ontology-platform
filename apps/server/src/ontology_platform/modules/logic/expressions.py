"""仅检查声明、参数和表达式的类型，不求值。打包和登记共用同一套规则。"""

import re
from datetime import date, datetime
from typing import Never

from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data

type Measure = tuple[str, str | None, int | None]
BOOLEAN: Measure = ("boolean", None, None)
TIME: Measure = ("timestamp", None, None)


class RuleError(DomainError):
    def __init__(self, rule: str, reason: str, path: tuple[str, ...]):
        super().__init__("invalid_input", f"{rule} {reason}", fields=[field_error(path, reason)])
        self.rule = rule


def invalid(reason: str, *path: str, rule: str = "LOG-003") -> Never:
    """错误只含可定位的声明字段，不回显文件、源代码或内部异常。"""
    raise RuleError(rule, reason, path)


def measure(item: Data) -> Measure:
    kind, unit, scale = item["type"], item.get("unit"), item.get("milliseconds")
    if (
        (kind == "duration") != (scale is not None)
        or (kind == "duration" and not unit)
        or (
            unit is not None
            and (kind not in {"integer", "decimal", "duration"} or not unit.strip())
        )
    ):
        invalid("请核对类型和单位，时长还需写明每个单位的毫秒数。")
    return kind, unit, scale


def matches(value: object, kind: str) -> bool:
    """小数按十进制文本传输，时间要求明确偏移量，布尔值不能充当整数。"""
    if kind == "boolean":
        return isinstance(value, bool)
    if kind in {"integer", "duration"}:
        return type(value) is int and abs(value) < 2**53
    if not isinstance(value, str):
        return False
    try:
        if kind == "date":
            return date.fromisoformat(value).isoformat() == value
        if kind == "timestamp":
            return (
                bool(
                    re.fullmatch(
                        r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}"
                        r"(?:\.[0-9]{1,6})?(?:[Zz]|[+-][0-9]{2}:[0-5][0-9])",
                        value,
                    )
                )
                and datetime.fromisoformat(value.upper()).tzinfo is not None
            )
    except ValueError:
        return False
    if kind == "decimal":
        return bool(re.fullmatch(r"-?(0|[1-9][0-9]*)(\.[0-9]+)?", value))
    return kind == "string"


def _expression(inputs: Data, output: Data, name: str) -> None:
    """每个分支还要考虑到达它之前已读的条件，兜底常量也可能依赖前面的输入。"""
    nodes = 0

    def node(expr: Data) -> tuple[Measure, bool]:
        nonlocal nodes
        nodes += 1
        if nodes > 512:
            invalid("一个输出最多使用 512 个节点。", "outputs", name)
        if "field" in expr:
            if expr["field"] not in inputs:
                invalid("表达式只能引用已声明的输入。", "outputs", name)
            return measure(inputs[expr["field"]]), True
        if "constant" in expr:
            result = measure(expr["measure"])
            if not matches(expr["constant"], result[0]):
                invalid("常量与声明的度量不符。", "outputs", name)
            return result, False

        op = expr["op"]
        if op == "if":
            condition, tested = node(expr["when"])
            yes, a = node(expr["then"])
            no, b = node(expr["otherwise"])
            if condition != BOOLEAN or yes != no:
                invalid("条件应为是或否，两种结果的度量须相同。", "outputs", name)
            return yes, tested or (a and b)
        if op in {"elapsed", "within"}:
            fields = ("from", "to") if op == "elapsed" else ("value", "start", "endExclusive")
            values = [node(expr[k]) for k in fields]
            if any(kind != TIME for kind, _ in values):
                invalid("时间差和区间只能使用时间。", "outputs", name)
            result = BOOLEAN if op == "within" else measure(expr["measure"])
            if op == "elapsed" and result[0] != "duration":
                invalid("时间差的结果必须是时长。", "outputs", name)
            return result, any(used for _, used in values)

        left, a = node(expr["left"])
        right, b = node(expr["right"])
        allowed = {"integer", "decimal", "duration"}
        if op in {"and", "or"}:
            allowed = {"boolean"}
        elif op in {"lt", "le", "eq"}:
            allowed.add("timestamp")
            if op == "eq":
                allowed.add("boolean")
        if left != right or left[0] not in allowed:
            invalid("运算两侧的类型和单位须匹配。", "outputs", name)
        return (left if op in {"add", "subtract"} else BOOLEAN), a or b

    cases = output["cases"]
    tested = False
    for i, case in enumerate(cases):
        if ("when" not in case) != (i == len(cases) - 1):
            invalid("只在最后一个分支省略条件，作为兜底。", "outputs", name)
        if "when" in case:
            condition, reads = node(case["when"])
            if condition != BOOLEAN:
                invalid("分支条件必须为是或否。", "outputs", name)
            tested |= reads
        result, used = node(case["value"])
        if result != measure(output) or not (tested or used):
            invalid("每条路径须读取输入，结果须符合输出度量。", "outputs", name)


def check_entry(entry: Data) -> None:
    """清单结构已通过 Schema，接着核对跨字段条件。"""
    inputs, outputs = entry["inputs"], entry["outputs"]
    if inputs.keys() & outputs.keys():
        invalid("输入与输出不能重名。", "inputs")
    for name in ("validFrom", "validUntil"):
        if name in entry and not matches(entry[name], "timestamp"):
            invalid("请填写带时区的有效时刻，精度不超过微秒。", name)
    if "validUntil" in entry and datetime.fromisoformat(
        entry["validUntil"].upper()
    ) <= datetime.fromisoformat(entry["validFrom"].upper()):
        invalid("结束时刻须晚于开始时刻。", "validUntil")
    times = {
        k for k, v in inputs.items() if "parameter" in v["source"] and v["type"] == "timestamp"
    }
    if "appliesAt" in entry and entry["appliesAt"] not in times:
        invalid("适用时刻必须指向时间参数。", "appliesAt")
    expression = entry["implementation"] == "expression"
    for name, value in inputs.items():
        source = value["source"]
        measure(value)
        if "cutoff" in value and ("parameter" in source or value["cutoff"] not in times):
            invalid("只有读取输入可以指定截止时间参数。", "inputs", name, "cutoff")
        if ("objects" in source) != (value["type"] == "objects"):
            invalid("对象列表来源和类型不符。", "inputs", name)
        if expression and value["type"] in {"string", "date", "objects"}:
            invalid("该输入类型不可用于表达式。", "inputs", name)
    for name, output in outputs.items():
        measure(output)
        if expression:
            if output["type"] in {"string", "date", "objects"}:
                invalid("该输出类型不可用于表达式。", "outputs", name)
            _expression(inputs, output, name)
