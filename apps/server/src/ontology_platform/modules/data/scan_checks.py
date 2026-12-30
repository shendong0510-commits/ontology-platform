"""向导与后台扫描的列身份、检查输入和统计结果。"""

import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from ...infra.canonical import encode
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .discovery import Location


@dataclass(frozen=True)
class ColumnRef:
    field_id: int | None
    name: str
    native_type: str | None = None


@dataclass(frozen=True)
class TableAt:
    table: UUID
    snapshot: int
    column: ColumnRef


@dataclass(frozen=True)
class KeyCheck:
    column: ColumnRef
    nullable: bool = False


@dataclass(frozen=True)
class PairCheck:
    columns: tuple[ColumnRef, ColumnRef]


@dataclass(frozen=True, init=False)
class ValueCheck:
    """冻结调用方已经合并的约束，避免修改原字典后改变检查内容或缓存键。"""

    column: ColumnRef
    source_timezone: str | None
    _rules: bytes = field(repr=False)

    def __init__(
        self, column: ColumnRef, constraints: Data, *, source_timezone: str | None = None
    ) -> None:
        rules = dict(constraints)
        if "oneOf" in rules:
            options = rules["oneOf"]
            if (
                not isinstance(options, list)
                or not options
                or any(
                    not isinstance(v, dict) or not isinstance(v.get("value"), str) for v in options
                )
            ):
                raise DomainError("invalid_input", "可选值需提供非空列表，值使用规范文本。")
            rules["oneOf"] = [{"value": v["value"]} for v in options]
        object.__setattr__(self, "column", column)
        object.__setattr__(self, "source_timezone", source_timezone)
        object.__setattr__(self, "_rules", encode(rules))

    @property
    def constraints(self) -> Data:
        return dict(json.loads(self._rules))


@dataclass(frozen=True)
class MatchCheck:
    column: ColumnRef
    target: TableAt
    rows: int | None = 1000


@dataclass(frozen=True)
class BothEndsCheck:
    columns: tuple[ColumnRef, ColumnRef]
    targets: tuple[TableAt, TableAt]
    rows: None = None


@dataclass(frozen=True)
class MaxCheck:
    column: ColumnRef


@dataclass(frozen=True)
class Counted:
    denominator: int
    problems: Mapping[str, int]
    locators: tuple[str | int, ...] = field(default=(), repr=False)


@dataclass(frozen=True)
class Maximum:
    value: datetime | None


type CountingCheck = KeyCheck | PairCheck | MatchCheck | BothEndsCheck | ValueCheck
type FullCheck = CountingCheck | MaxCheck
type FullResult = Counted | Maximum


def match(ref: ColumnRef, columns: list[Data]) -> Data | None:
    """优先认字段 ID，只有双方都没有 ID 才比较名称。映射提供了原生类型时禁止放宽。"""
    for column in columns:
        if ref.field_id != column.get("fieldId"):
            continue
        if ref.field_id is None and column["name"] != ref.name:
            continue
        if ref.native_type is not None and ref.native_type != column["nativeType"]:
            return None
        return column
    return None


@dataclass(frozen=True)
class ScanTable:
    """一次扫描只使用登记快照自己的结构。当前主分支推进不改变这份输入。"""

    table: UUID
    snapshot: int
    connection: UUID
    table_uuid: UUID | None
    schema: str
    location: Location
    columns: list[Data]
    zone: str | None
    expired: bool

    def sql(self) -> str:
        return f"{self.location.sql()} FOR VERSION AS OF {int(self.snapshot)}"

    def column(self, ref: ColumnRef) -> Data:
        col = match(ref, self.columns)
        if not col or not col["supported"]:
            raise DomainError("state_conflict", "快照中的列身份或类型与检查要求不符。")
        return col

    def identity(self, *refs: ColumnRef) -> list[object]:
        """摘要取结构里实际核对过的身份，不用调用方提示的旧列名代替。"""
        fields = [
            [c.get("fieldId"), c["name"], c["nativeType"]]
            for c in (self.column(ref) for ref in refs)
        ]
        return [
            str(self.table),
            str(self.connection),
            str(self.table_uuid),
            self.snapshot,
            self.schema,
            fields,
        ]
