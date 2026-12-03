"""管理精确值类型版本，验证定义、来源及编辑所用的值。"""

import re
from copy import deepcopy
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from server.kernel.storage.normalization import (
    MAX_SAFE_INTEGER,
    canonical_json,
    comparison_key,
    pointer,
)
from server.kernel.storage.values import BASES, typed_value

from .value_labels import allowed_codes
from .value_pattern import ValuePattern, compile_value_pattern

VERSION_PATTERN = r"(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})"

ConstraintFinding = tuple[str, str, str]


class ValueContractError(ValueError):
    def __init__(self, message: str, field: str = "") -> None:
        super().__init__(message)
        self.field = field


def exact_release(document: dict[str, Any]) -> dict[str, Any]:
    return {field: document[field] for field in ("valueVersion", "baseType", "constraints")}


def _decimal_parts(value: Decimal) -> tuple[int, tuple[int, ...], int]:
    if value.is_zero():
        return 0, (0,), 0
    sign, digits, exponent = value.as_tuple()
    assert isinstance(exponent, int)
    kept = len(digits)
    while digits[kept - 1] == 0:
        kept -= 1
    return sign, digits[:kept], exponent + len(digits) - kept


def _canonical_scalar(value: Any, base: str) -> Any:
    if (
        base == "double"
        and type(value) is float
        and value.is_integer()
        and abs(value) <= MAX_SAFE_INTEGER
    ):
        return int(value)
    if base not in {"decimal", "timestamp"} or type(value) is not str:
        return value
    try:
        logical = typed_value(value, {"base": base, "array": False}, nullable=False)
    except (ValueError, TypeError, OverflowError):
        return value  # The definition rule will report the invalid field.
    if base == "timestamp":
        return logical.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    # Construct an exact Decimal; Decimal.normalize() could round at context precision.
    return str(Decimal(_decimal_parts(logical)))


def canonical_release(document: dict[str, Any]) -> dict[str, Any]:
    release = exact_release(document)
    fields = dict(release["constraints"])
    base = release["baseType"]
    for field in ("minimum", "maximum"):
        if field in fields:
            fields[field] = _canonical_scalar(fields[field], base)
    if isinstance(fields.get("allowedValues"), list):
        fields["allowedValues"] = [
            _canonical_scalar(value, base) for value in fields["allowedValues"]
        ]
    return {**release, "constraints": fields}


def released_contracts(document: dict[str, Any]) -> list[dict[str, Any]]:
    return [exact_release(document), *document.get("releases", [])]


@dataclass(frozen=True)
class ValueContract:
    name: str
    version: str
    base: str
    minimum: Any = None
    maximum: Any = None
    min_length: int | None = None
    max_length: int | None = None
    allowed: tuple[Any, ...] | None = None
    pattern: ValuePattern | None = None
    max_scale: int | None = None

    def check(self, value: Any) -> None:
        if (
            (self.minimum is not None and value < self.minimum)
            or (self.maximum is not None and value > self.maximum)
            or (self.max_scale is not None and -_decimal_parts(value)[2] > self.max_scale)
            or (self.min_length is not None and len(value) < self.min_length)
            or (self.max_length is not None and len(value) > self.max_length)
            or (self.allowed is not None and comparison_key(value) not in self.allowed)
            or (self.pattern is not None and not self.pattern.matches(value))
        ):
            raise ValueContractError(f"值违反精确契约 {self.name}@{self.version} 的约束")


def compile_contract(name: str, release: dict[str, Any]) -> ValueContract:
    version, base, fields = release["valueVersion"], release["baseType"], release["constraints"]
    if not re.fullmatch(VERSION_PATTERN, version):
        raise ValueContractError("请输入精确版本，例如 1.0.0", "/valueVersion")
    if base not in BASES:
        raise ValueContractError("值类型的基础类型尚未开放", "/baseType")
    supported = {"allowedValues"}
    if base == "string":
        supported |= {"minLength", "maxLength", "pattern"}
    elif base != "boolean":
        supported |= {"minimum", "maximum"}
    if base == "decimal":
        supported.add("maxScale")
    for field in sorted(fields.keys() - supported):
        raise ValueContractError("该基础类型不支持此约束", "/constraints/" + pointer(field))

    def scalar(value: Any, field: str) -> Any:
        try:
            return typed_value(value, {"base": base, "array": False}, nullable=False)
        except (ValueError, TypeError, OverflowError) as exc:
            raise ValueContractError("约束值与基础类型不兼容", "/constraints/" + field) from exc

    def length(key: str) -> int | None:
        if key not in fields:
            return None
        value = fields[key]
        if type(value) is not int or value < 0:
            raise ValueContractError("长度须为非负整数", "/constraints/" + key)
        return value

    minimum = scalar(fields["minimum"], "minimum") if "minimum" in fields else None
    maximum = scalar(fields["maximum"], "maximum") if "maximum" in fields else None
    max_scale = fields.get("maxScale")
    if "maxScale" in fields and (type(max_scale) is not int or not 0 <= max_scale <= 18):
        raise ValueContractError("最大小数位数须为 0 至 18 的整数", "/constraints/maxScale")
    min_length, max_length = length("minLength"), length("maxLength")
    if minimum is not None and maximum is not None and minimum > maximum:
        raise ValueContractError("最大值须大于或等于最小值", "/constraints/maximum")
    if min_length is not None and max_length is not None and min_length > max_length:
        raise ValueContractError("最大长度须大于或等于最小长度", "/constraints/maxLength")
    allowed: tuple[Any, ...] | None = None
    if "allowedValues" in fields:
        enum = fields["allowedValues"]
        if not isinstance(enum, list) or not 1 <= len(enum) <= 100:
            raise ValueContractError("枚举需要 1 至 100 个值", "/constraints/allowedValues")
        allowed = tuple(
            comparison_key(scalar(value, f"allowedValues/{index}"))
            for index, value in enumerate(enum)
        )
        if len(set(allowed)) != len(allowed):
            raise ValueContractError("枚举含有重复的逻辑值", "/constraints/allowedValues")
    pattern = None
    if "pattern" in fields:
        if not isinstance(fields["pattern"], str):
            raise ValueContractError("正则须为字符串", "/constraints/pattern")
        try:
            pattern = compile_value_pattern(fields["pattern"])
        except ValueError as exc:
            raise ValueContractError(str(exc), "/constraints/pattern") from exc
    return ValueContract(
        name, version, base, minimum, maximum, min_length, max_length, allowed, pattern, max_scale
    )


def prepare_value_releases(
    base: dict[str, dict[str, Any]], documents: dict[str, dict[str, Any]]
) -> list[ConstraintFinding]:
    issues: list[ConstraintFinding] = []
    for rid, doc in documents.items():
        if doc["kind"] != "valueType":
            continue
        prior = base.get(rid)
        if prior is not None and prior["kind"] != "valueType":
            continue
        versions: dict[str, dict[str, Any]] = {}
        doc.update(canonical_release(doc))
        for index, raw in enumerate(released_contracts(doc)):
            release = canonical_release(raw)
            path = f"/releases/{index - 1}" if index else ""
            version = release["valueVersion"]
            if version in versions:
                issues.append((rid, path + "/valueVersion", "精确版本重复"))
                continue
            try:
                compile_contract(doc["apiName"], release)
            except ValueContractError as exc:
                issues.append((rid, path + exc.field, str(exc)))
            if release["baseType"] != doc["baseType"]:
                issues.append((rid, path + "/baseType", "同一值类型各版本须使用同一基础类型"))
            versions[version] = release
        if prior is not None:
            if prior["apiName"] != doc["apiName"]:
                issues.append((rid, "/apiName", "已发布值类型的 API 名不可修改"))
            if prior["baseType"] != doc["baseType"]:
                issues.append((rid, "/baseType", "已发布值类型的基础类型不可修改"))
            for old in released_contracts(prior):
                version = old["valueVersion"]
                retained = versions.get(version)
                if retained is not None and canonical_json(retained) != canonical_json(old):
                    field = "/constraints" if version == doc["valueVersion"] else "/releases"
                    issues.append((rid, field, f"精确版本 {version} 的契约不可覆盖，请发布新版本"))
                versions.setdefault(version, deepcopy(old))
        if labels := doc.get("valueLabels"):
            codes = allowed_codes(
                item
                for value in versions.values()
                if isinstance(enum := value["constraints"].get("allowedValues"), list)
                for item in enum
            )
            for code in sorted(labels.keys() - codes):
                issues.append(
                    (rid, "/valueLabels/" + pointer(code), "值标签代码不在任何版本的枚举中")
                )
        history = [value for version, value in versions.items() if version != doc["valueVersion"]]
        if history:
            doc["releases"] = sorted(history, key=lambda value: value["valueVersion"])
        else:
            doc.pop("releases", None)
    for rid, doc in base.items():
        if doc["kind"] == "valueType" and rid not in documents:
            issues.append((rid, "/", "已发布值类型保留精确历史，可通过改动单弃用"))
    return issues


class ValueContracts:
    def __init__(self, documents: dict[str, dict[str, Any]]) -> None:
        self._releases = {
            (doc["apiName"], release["valueVersion"]): release
            for doc in documents.values()
            if doc["kind"] == "valueType"
            for release in released_contracts(doc)
        }
        self._compiled: dict[tuple[str, str], ValueContract] = {}

    def for_property(self, prop: dict[str, Any]) -> ValueContract | None:
        reference = prop.get("valueType")
        if reference is None:
            return None
        name, version = reference["apiName"], reference["version"]
        key = name, version
        release = self._releases.get(key)
        if release is None:
            raise ValueContractError(f"精确契约 {name}@{version} 不存在")
        if release["baseType"] != prop["dataType"]["base"]:
            raise ValueContractError(f"属性基础类型与 {name}@{version} 不兼容")
        if key not in self._compiled:
            self._compiled[key] = compile_contract(name, release)
        return self._compiled[key]

    def check(self, value: Any, prop: dict[str, Any]) -> Any:
        comparison = typed_value(value, prop["dataType"], nullable=not prop["required"])
        if (contract := self.for_property(prop)) is not None and comparison is not None:
            if prop["dataType"]["array"]:
                for item in comparison:
                    contract.check(item)
            else:
                contract.check(comparison)
        return comparison


def reference_findings(documents: dict[str, dict[str, Any]]) -> list[ConstraintFinding]:
    registry = ValueContracts(documents)
    issues = []
    for rid, doc in documents.items():
        fields = (
            [(doc, "")]
            if doc["kind"] == "sharedPropertyType"
            else [
                (prop, "/properties/" + pointer(prop["rid"])) for prop in doc.get("properties", [])
            ]
            if doc["kind"] == "objectType"
            else []
        )
        for prop, path in fields:
            try:
                registry.for_property(prop)
            except ValueContractError as exc:
                issues.append((rid, path + "/valueType", str(exc)))
    return issues
