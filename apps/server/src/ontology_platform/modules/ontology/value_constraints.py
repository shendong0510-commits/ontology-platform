"""值类型与属性共享同一套约束。文档保留规范文本，比较时再按基础类型解析。"""

import re
from collections.abc import Sequence
from datetime import date, datetime
from decimal import Decimal
from functools import lru_cache
from typing import Any, Literal, Never

from pydantic_core import SchemaError, SchemaValidator, ValidationError, core_schema

from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data

type Path = Sequence[object]

_INTEGER = re.compile(r"-?(?:0|[1-9][0-9]*)")
_DECIMAL = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?")
_TIMESTAMP = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)


def _invalid(path: Path, reason: str) -> Never:
    raise DomainError("invalid_input", fields=[field_error(path, reason)])


def _parse(kind: str, value: str) -> Any:
    """同一类型内比较。等值小数和不同时区表示的同一时刻不重复列出。"""
    if kind == "string" or (kind == "boolean" and value in ("true", "false")):
        return value
    if kind == "integer" and _INTEGER.fullmatch(value):
        return Decimal(value)
    if kind == "decimal" and _DECIMAL.fullmatch(value):
        return Decimal(value)
    if kind == "date" and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        return date.fromisoformat(value)
    if kind == "timestamp" and _TIMESTAMP.fullmatch(value):
        return datetime.fromisoformat(value)
    raise ValueError


# 只识别可移植的记号。完整语法由不回溯的正则引擎校验，用户表达式不交给 re 执行。
_TOKEN = re.compile(
    r"(?P<repeat>[?*+]|\{[0-9]+(?:,[0-9]*)?\})"
    r"|(?P<charset>\[(?:\\[\[\]\\^\-]|[^\[\]\\])+\])"
    r"|\\[\\.^$|?*+(){}\[\]]"
    r"|\((?!\?)|\)|\||[^\\.^$|?*+(){}\[\]]+"
)


def whole_value_pattern(pattern: str, target: Literal["server", "doris", "ecmascript"]) -> str:
    """只包装已通过语法检查的表达式。Doris 用 $ 时可能放过末尾的换行。"""
    return rf"^(?:{pattern})$" if target == "ecmascript" else rf"\A(?:{pattern})\z"


@lru_cache(maxsize=64)
def _matcher(pattern: str) -> SchemaValidator:
    pos = 0
    repeated = False
    depth = 0
    while pos < len(pattern):
        token = _TOKEN.match(pattern, pos)
        if not token or (repeated and token.lastgroup == "repeat"):
            raise ValueError
        if token[0] == "(":
            depth += 1
        elif token[0] == ")":
            depth -= 1
            if depth < 0:
                raise ValueError
        repeated = token.lastgroup == "repeat"
        if repeated and token[0].startswith("{"):
            for count in token[0][1:-1].split(","):
                if count and int(count) > 1000:
                    raise ValueError
        if token.lastgroup == "charset" and any(op in token[0] for op in ("&&", "--", "~~")):
            raise ValueError
        pos = token.end()
    if not pos or depth:
        raise ValueError
    return SchemaValidator(
        core_schema.str_schema(
            pattern=whole_value_pattern(pattern, "server"), regex_engine="rust-regex"
        )
    )


def _limits(kind: str, bounds: Data, path: Path) -> Data:
    if kind == "boolean":
        _invalid(path, "布尔值不能设置范围。")
    if not bounds:
        _invalid(path, "请至少填写一个边界值。")
    parsed = {}
    for side, raw in bounds.items():
        try:
            if kind == "string" and raw.startswith("-"):
                raise ValueError
            parsed[side] = _parse("integer" if kind == "string" else kind, raw)
        except ValueError:
            _invalid(
                [*path, side], "请填写非负整数长度。" if kind == "string" else "边界值类型不符。"
            )
    if "min" in parsed and "max" in parsed and parsed["min"] > parsed["max"]:
        _invalid([*path, "max"], "上限不能小于下限。")
    return parsed


def _choices(kind: str, options: list[Data], path: Path) -> dict[Any, Data]:
    if not options:
        _invalid(path, "至少添加一个可选值，或移除可选值限制。")
    values = {}
    for index, option in enumerate(options):
        target = [*path, index, "value"]
        try:
            key = _parse(kind, option["value"])
        except ValueError:
            _invalid(target, "可选值的写法与基础类型不符。")
        if key in values:
            _invalid(target, "这个值已经列出。")
        values[key] = option
    return values


def _in_bounds(kind: str, raw: str, parsed: Any, rules: Data, limits: Data) -> bool:
    value = len(raw) if kind == "string" else parsed
    if "min" in limits and value < limits["min"]:
        return False
    if "max" in limits and value > limits["max"]:
        return False
    if "scale" in rules and len(raw.partition(".")[2].rstrip("0")) > rules["scale"]:
        return False
    if "pattern" in rules:
        try:
            _matcher(rules["pattern"]).validate_python(raw)
        except ValidationError:
            return False
    return True


def effective_constraints(
    base_type: str, value_type: Data | None = None, local: Data | None = None, *, path: Path = ()
) -> Data:
    """输入已过结构校验。local 是属性自己的 constraints，结果供核验与目录投影共用。"""
    parent, child = value_type or {}, local or {}
    if parent.get("baseType", base_type) != base_type:
        _invalid([*path, "baseType"], "属性与值类型的基础类型不一致。")
    rules: Data = {}
    if "scale" in child:
        _invalid([*path, "scale"], "小数位由值类型统一设置。")
    if "scale" in parent:
        if base_type != "decimal" or parent["scale"] < 0:
            _invalid([*path, "scale"], "仅小数类型可设置非负的小数位数。")
        rules["scale"] = parent["scale"]
    if "pattern" in parent and "pattern" in child:
        _invalid([*path, "pattern"], "值类型已设置正则，属性不能重复设置。")
    if "pattern" in parent or "pattern" in child:
        pattern = child.get("pattern", parent.get("pattern"))
        if base_type != "string":
            _invalid([*path, "pattern"], "只有文本类型可以设置正则。")
        try:
            _matcher(pattern)
        except SchemaError, ValueError:
            _invalid([*path, "pattern"], "请使用字符集、分组和普通量词，数字请写成 [0-9]。")
        rules["pattern"] = pattern

    limits: Data = {}
    for source in (parent, child):
        if "range" not in source:
            continue
        here = [*path, "range"]
        provided = _limits(base_type, source["range"], here)
        for side, value in provided.items():
            if side in limits and (value < limits[side] if side == "min" else value > limits[side]):
                _invalid([*here, side], "属性范围不能超出值类型的范围。")
        bounds = {**rules.get("range", {}), **source["range"]}
        limits = _limits(base_type, bounds, here) if limits else provided
        rules["range"] = bounds

    options: dict[Any, Data] | None = None
    for source in (parent, child):
        if "oneOf" not in source:
            continue
        narrowed = _choices(base_type, source["oneOf"], [*path, "oneOf"])
        if options is not None:
            if not narrowed.keys() <= options.keys():
                _invalid([*path, "oneOf"], "只能选择值类型中已有的值。")
            narrowed = {key: {**options[key], **item} for key, item in narrowed.items()}
        options = narrowed
    if options is not None:
        rules["oneOf"] = [
            item.copy()
            for key, item in options.items()
            if _in_bounds(base_type, item["value"], key, rules, limits)
        ]
        if not rules["oneOf"]:
            _invalid([*path, "oneOf"], "约束合并后没有可选值，请调整范围或可选值。")
    return rules


def action_decimal_scale(prop: Data) -> int:
    """行动值与查询投影共享 DECIMAL(38, scale) 的小数位。传入已合并约束的属性。"""
    scale = prop.get("constraints", {}).get("scale", 12)
    if type(scale) is not int or not 0 <= scale <= 38:
        _invalid(["constraints", "scale"], "行动属性的小数位数必须在 0 到 38 之间。")
    return scale


def value_matches(base_type: str, value: str, rules: Data) -> bool:
    """按生效的约束检查单个非空值的规范文本，空值和必填由调用方处理。"""
    if not isinstance(value, str):
        return False
    try:
        parsed = _parse(base_type, value)
    except ValueError:
        return False
    limits = _limits(base_type, rules["range"], ()) if "range" in rules else {}
    if "oneOf" in rules and parsed not in _choices(base_type, rules["oneOf"], ()):
        return False
    return _in_bounds(base_type, value, parsed, rules, limits)


def check_value_type_update(previous: Data, proposed: Data, *, path: Path = ()) -> None:
    """用已发布值类型作比较基线。可穷举时逐值判断，改显示名不改变取值范围。"""
    kind = previous["baseType"]
    if proposed["baseType"] != kind:
        _invalid([*path, "baseType"], "已发布的值类型不能更换基础类型，请新建值类型。")
    before = effective_constraints(kind, previous, path=path)
    after = effective_constraints(kind, proposed, path=path)
    message = "不能收紧已发布的值类型，请新建值类型并迁移引用。"
    if "oneOf" in before:
        allowed = _choices(kind, after["oneOf"], path) if "oneOf" in after else None
        limits = _limits(kind, after["range"], path) if "range" in after else {}
        for option in before["oneOf"]:
            value = option["value"]
            key = _parse(kind, value)
            if (allowed is not None and key not in allowed) or not _in_bounds(
                kind, value, key, after, limits
            ):
                _invalid([*path, "oneOf"], message)
        return
    if "oneOf" in after:
        _invalid([*path, "oneOf"], message)
    if "scale" in after and ("scale" not in before or after["scale"] < before["scale"]):
        _invalid([*path, "scale"], message)
    if "pattern" in after and after["pattern"] != before.get("pattern"):
        _invalid([*path, "pattern"], "无法确认新正则兼容全部旧值，请保留原正则或新建值类型。")
    if "range" in after:
        old = _limits(kind, before["range"], path) if "range" in before else {}
        for side, value in _limits(kind, after["range"], path).items():
            if side not in old or (value > old[side] if side == "min" else value < old[side]):
                _invalid([*path, "range", side], message)
