"""对已核验的表达式树求值。未知保留实际缺少的输入，所有取整在整数微秒上完成。"""

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, localcontext
from typing import Any

from ...infra.idempotency import Data

MAX_SAFE = 2**53 - 1


@dataclass(frozen=True)
class Unknown:
    missing: frozenset[str] = frozenset()


def scalar(kind: str, value: Any) -> Any:
    """转换已按声明校验的值。时间保留显式偏移，小数不经浮点数。"""
    if kind == "timestamp":
        return datetime.fromisoformat(value.upper())
    if kind == "decimal":
        return Decimal(value)
    return value


def wire(value: Any) -> Any:
    if isinstance(value, Decimal):
        if not value:
            return "0"
        text = format(value, "f")
        return text.rstrip("0").rstrip(".") if "." in text else text
    if isinstance(value, datetime):
        return value.isoformat()
    return value


def bounded(value: int) -> int | Unknown:
    return value if abs(value) <= MAX_SAFE else Unknown()


def elapsed(start: datetime, end: datetime, unit: int, rounding: str) -> int | Unknown:
    """先保留负号和余数，负数的向下、向零和半入都不依赖浮点舍入。"""
    span = end - start
    micros = (span.days * 86400 + span.seconds) * 1000000 + span.microseconds
    scale = unit * 1000
    if rounding == "floor":
        return bounded(micros // scale)
    magnitude, remainder = divmod(abs(micros), scale)
    if rounding == "half_up" and 2 * remainder >= scale:
        magnitude += 1
    return bounded(-magnitude if micros < 0 else magnitude)


def earliest(values: list[str | None]) -> str | None:
    if not values or None in values:
        return None
    return min((v for v in values if v is not None), key=datetime.fromisoformat)


def evaluate(expr: Data, inputs: Data, used: set[str]) -> Any:
    """只执行声明的运算。条件未知时既不求分支，也不把未知当作假。"""
    if "field" in expr:
        used.add(expr["field"])
        return inputs[expr["field"]]
    if "constant" in expr:
        return scalar(expr["measure"]["type"], expr["constant"])
    op = expr["op"]
    if op == "if":
        condition = evaluate(expr["when"], inputs, used)
        if isinstance(condition, Unknown):
            return condition
        return evaluate(expr["then" if condition else "otherwise"], inputs, used)

    names: tuple[str, ...]
    match op:
        case "within":
            names = ("value", "start", "endExclusive")
        case "elapsed":
            names = ("from", "to")
        case _:
            names = ("left", "right")
    args = [evaluate(expr[k], inputs, used) for k in names]
    unknowns = [v.missing for v in args if isinstance(v, Unknown)]
    if unknowns:
        return Unknown(frozenset().union(*unknowns))
    if op == "within":
        value, start, end = args
        return start <= value < end if start < end else Unknown()
    left, right = args
    match op:
        case "elapsed":
            return elapsed(left, right, expr["measure"]["milliseconds"], expr["rounding"])
        case "add" | "subtract":
            if isinstance(left, Decimal):
                # 两个数对齐小数位，再为进位留一位。默认 28 位会截断合法的长小数。
                with localcontext() as context:
                    low = min(left.as_tuple().exponent, right.as_tuple().exponent)
                    context.prec = max(left.adjusted(), right.adjusted()) - int(low) + 2
                    return left + right if op == "add" else left - right
            return bounded(left + right if op == "add" else left - right)
        case "lt":
            return left < right
        case "le":
            return left <= right
        case "eq":
            return left == right
        case "and":
            return left and right
        case "or":
            return left or right
        case _:
            raise ValueError("未识别的表达式运算")


def output_value(spec: Data, inputs: Data, coverage: dict[str, str | None] | None) -> Data:
    """分支编号从 1 开始。仅在命中分支且值已知时提供结果。"""
    used: set[str] = set()
    for index, case in enumerate(spec["cases"], 1):
        when = evaluate(case["when"], inputs, used) if "when" in case else True
        if isinstance(when, Unknown):
            return {"unknown": True, "missing": sorted(when.missing)}
        if when:
            value = evaluate(case["value"], inputs, used)
            if isinstance(value, Unknown):
                return {"unknown": True, "missing": sorted(value.missing)}
            result: Data = {"value": wire(value), "case": index}
            if "unit" in spec:
                result["unit"] = spec["unit"]
            # 包括到达本分支所判断的条件，排除未求值的另一侧及无业务水位的参数。
            if (
                coverage
                and spec.get("metric", {}).get("forecast")
                and (generated := earliest([coverage[k] for k in used if k in coverage]))
            ):
                result["generatedAt"] = generated
            return result
    raise ValueError("表达式缺少兜底分支")
