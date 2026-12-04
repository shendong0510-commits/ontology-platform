"""在授权后的对象视图上计算有类型的聚合结果。"""

import math
from dataclasses import dataclass
from datetime import date, datetime
from decimal import ROUND_HALF_EVEN, Decimal, DecimalException, Inexact, localcontext
from typing import TYPE_CHECKING, Any

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import comparison_key
from server.kernel.storage.read_limits import MAX_REGISTERED_SOURCE_ROWS

from .aggregation_groups import columns, evidence
from .query_dsl import literal
from .query_metadata import selected_output_fields
from .relation_filters import object_predicate

if TYPE_CHECKING:
    from .object_reader import ObjectReader

AGGREGATION_OPERATORS = ("count", "countValues", "countDistinct", "sum", "avg", "min", "max")
MAX_AGGREGATION_FIELDS = 2
MAX_AGGREGATION_METRICS = 3
MAX_AGGREGATION_GROUPS = 200
MAX_AGGREGATION_DISTINCT = MAX_REGISTERED_SOURCE_ROWS
MAX_AGGREGATION_DECIMAL_SPAN = 1000
AVERAGE_PRECISION = 34
NUMERIC = {"integer", "double", "decimal"}

type Scalar = str | bool | int | float | Decimal | date | datetime
type Row = dict[str, Any]
type WireValue = str | bool | int | float


@dataclass(frozen=True)
class Metric:
    op: str
    property: str | None
    data_type: str

    def specification(self) -> dict[str, Any]:
        result: dict[str, Any] = {"op": self.op, "valueType": self.data_type}
        if self.property is not None:
            result["property"] = self.property
        if self.op == "avg" and self.data_type == "decimal":
            result.update(precision=AVERAGE_PRECISION, rounding="halfEven")
        return result


def wire(value: Scalar) -> WireValue:
    if isinstance(value, datetime):
        return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, Decimal):
        if not value:
            return "0"
        # Strip trailing zeros without applying Decimal's ambient precision or exponent bounds.
        sign, digits, exponent = value.as_tuple()
        end = len(digits)
        while digits[end - 1] == 0:
            end -= 1
        canonical = Decimal((sign, digits[:end], int(exponent) + len(digits) - end))
        return format(canonical, "f") if abs(canonical.adjusted()) <= 64 else str(canonical)
    return value


def decimal_total(values: list[Decimal]) -> Decimal:
    nonzero = [value for value in values if value]
    if not nonzero:
        return Decimal(0)
    exponent = min(int(value.as_tuple().exponent) for value in nonzero)
    highest = max(value.adjusted() for value in nonzero)
    span = highest - exponent + 1
    if span > MAX_AGGREGATION_DECIMAL_SPAN or abs(highest) > MAX_AGGREGATION_DECIMAL_SPAN:
        raise DomainError("QUERY_BUDGET_EXCEEDED", "十进制求和精度超过汇总预算")
    with localcontext() as context:
        context.prec = span + len(str(len(nonzero)))
        context.traps[Inexact] = True
        return sum(nonzero, Decimal(0))


def numeric_result(op: str, values: list[Any], base: str) -> WireValue:
    try:
        if op in {"min", "max"}:
            return wire(min(values) if op == "min" else max(values))
        if base == "double":
            double_total = math.fsum(values)
            result = double_total if op == "sum" else double_total / len(values)
            if not math.isfinite(result):
                raise OverflowError
            return result
        exact_total = Decimal(sum(values)) if base == "integer" else decimal_total(values)
        if op == "avg":
            with localcontext() as context:
                context.prec = AVERAGE_PRECISION
                context.rounding = ROUND_HALF_EVEN
                return wire(exact_total / len(values))
        return wire(exact_total)
    except (DecimalException, OverflowError) as exc:
        raise DomainError(
            "QUERY_VALUE_TYPE", "汇总数值超出可表示范围，请缩小条件或更换指标"
        ) from exc


def aggregation_shape(
    obj: dict[str, Any], query: dict[str, Any], scope: dict[str, Any] | None
) -> tuple[dict[str, dict[str, Any]], list[str], list[Metric]]:
    properties = {prop["apiName"]: prop["dataType"] for prop in obj["properties"]}
    group_by: list[str] = query.get("groupBy", [])
    requested: list[dict[str, Any]] = query["metrics"]
    fields = set(group_by) | {item["property"] for item in requested if item.get("property")}
    if not fields <= properties.keys():
        raise DomainError("QUERY_SELECT_FIELDS", "汇总字段不存在或未获返回权限")
    selected_output_fields(obj, scope, sorted(fields), error_message="汇总字段不存在或未获返回权限")
    if any(properties[field]["array"] for field in fields):
        raise DomainError("QUERY_OPERATOR_TYPE", "汇总指标和分组字段需要标量属性")
    if len(set(group_by)) != len(group_by):
        raise DomainError("QUERY_SELECT_FIELDS", "分组字段不能重复")
    metrics = []
    unique_metrics: set[tuple[str, str | None]] = set()
    for item in requested:
        op, field = item["op"], item.get("property")
        if (op == "count") != (field is None):
            raise DomainError("QUERY_OPERATOR_TYPE", "对象数无需属性，其他指标需要属性")
        if (op, field) in unique_metrics:
            raise DomainError("QUERY_OPERATOR_TYPE", "指标不能重复")
        unique_metrics.add((op, field))
        base = properties[field]["base"] if field is not None else "integer"
        if op in {"sum", "avg", "min", "max"} and base not in NUMERIC:
            raise DomainError("QUERY_OPERATOR_TYPE", "求和、平均值和极值需要数值属性")
        value_type = (
            "integer"
            if op in {"count", "countValues", "countDistinct"}
            else "decimal"
            if base == "integer" and op in {"sum", "avg"}
            else base
        )
        metrics.append(Metric(op, field, value_type))
    return properties, group_by, metrics


def metric_value(
    metric: Metric,
    group: list[Row],
    properties: dict[str, dict[str, Any]],
) -> WireValue | None:
    field = metric.property
    if field is None:
        return len(group)
    present = [row[field] for row in group if row[field] is not None]
    if metric.op == "countValues":
        return len(present)
    typed = [literal(value, properties[field]) for value in present]
    if metric.op == "countDistinct":
        return len({comparison_key(value) for value in typed})
    return numeric_result(metric.op, typed, properties[field]["base"]) if typed else None


def aggregated_view(read: "ObjectReader", name: str, query: dict[str, Any]) -> dict[str, Any]:
    obj = read.object_type(name)
    items = query.get("groupBy", [])
    local = [item for item in items if isinstance(item, str)]
    properties, _, metrics = aggregation_shape(
        obj, {**query, "groupBy": local}, read.principal.scope
    )
    group_by = columns(read, name, items)
    sample_size = (query.get("evidence") or {}).get("sample", 0)
    if type(sample_size) is not int or not 0 <= sample_size <= 20:
        raise DomainError("QUERY_OPERATOR_TYPE", "每组证据样本数量须介于 0 与 20 之间")
    rows = read.view(name).rows
    if len(rows) > MAX_REGISTERED_SOURCE_ROWS:
        raise DomainError("QUERY_BUDGET_EXCEEDED", "有效对象行数超过汇总预算")
    predicate = object_predicate(read, name, query.get("filter"))
    limit = query.get("groupLimit", MAX_AGGREGATION_GROUPS)
    groups: dict[tuple[Scalar, ...], tuple[tuple[Scalar, ...], list[Row]]] = (
        {} if group_by else {(): ((), [])}
    )
    matched = read.derived.filter_rows(
        (read.derived.logical_row(name, row) for row in rows if read.known(name, row)), predicate
    )
    included = (
        read.derived.filter_rows(
            matched, lambda row: all(column.value(row) is not None for column in group_by)
        )
        if group_by
        else matched
    )
    for row in included:
        original = tuple(literal(column.value(row), column.data_type) for column in group_by)
        key = comparison_key(original)
        groups.setdefault(key, (original, []))[1].append(row)
        if len(groups) > limit:
            raise DomainError(
                "QUERY_BUDGET_EXCEEDED", f"完整汇总的分组数超过 {limit}，请调整分组或筛选"
            )

    fields = {metric.property for metric in metrics if metric.property is not None}
    read.derived.evaluate_page((name, row, fields) for row in included)
    result = []
    distinct_count = 0
    for _, (label, group) in sorted(groups.items()):
        values: list[WireValue | None] = []
        for metric in metrics:
            value = metric_value(metric, group, properties)
            if metric.op == "countDistinct":
                assert isinstance(value, int)
                distinct_count += value
                if distinct_count > MAX_AGGREGATION_DISTINCT:
                    raise DomainError("QUERY_BUDGET_EXCEEDED", "精确去重超过汇总预算")
            values.append(value)
        result.append(
            {
                "key": [wire(value) for value in label],
                "objectCount": len(group),
                "values": values,
                **(evidence(read, obj, group, sample_size) if sample_size else {}),
            }
        )
    read.derived.finish_selection()
    return {
        "groupBy": [
            {"property": column.label, "valueType": column.data_type["base"]} for column in group_by
        ],
        "metrics": [metric.specification() for metric in metrics],
        "groups": result,
        "matchedCount": len(matched),
        "excludedNullCount": len(matched) - len(included),
        "readContext": read.context,
    }
