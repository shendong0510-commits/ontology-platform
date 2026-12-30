"""对已裁剪的对象集做精确分组。同一终点按组去重，计量单位不相加。"""

from collections.abc import Iterator
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal, localcontext
from typing import Any

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .compiler import Statement
from .manifest import Read
from .sets import ObjectSet, equivalent
from .values import output

MICROS = {"second": 10**6, "minute": 60 * 10**6, "hour": 3600 * 10**6, "day": 86400 * 10**6}


@dataclass(frozen=True)
class Metric:
    op: str
    expr: str
    prop: Data
    unit: str | None = None
    split: str | None = None
    divisor: int = 1
    floating: bool = False
    allocated: bool = False

    def columns(self) -> list[str]:
        """计数、有效值个数和分子均交给数据库，在服务端按约定舍入。"""
        if self.allocated:
            value = f"({self.expr})"
            cols = [
                f"COUNT(CASE WHEN portion IS NOT NULL THEN {value} END)",
                f"SUM({value} * portion)",
            ]
            if self.op == "avg":
                cols.append(f"SUM(CASE WHEN {value} IS NOT NULL THEN portion END)")
            return cols
        count = f"COUNT({self.expr})"
        if self.op == "count":
            return [count, count]
        if self.op == "countDistinct":
            return [count, f"COUNT(DISTINCT {self.expr})"]
        fn = {"avg": "SUM", "min": "MIN", "max": "MAX", "sum": "SUM"}[self.op]
        return [count, f"{fn}({self.expr})"]

    def read_stats(self, stats: Iterator[Any]) -> tuple[int, Any, Decimal | None]:
        valid, raw = next(stats), next(stats)
        weight = next(stats) if self.allocated and self.op == "avg" else None
        return valid, raw, weight

    def value(self, read: Read, valid: int, raw: Any, weight: Decimal | None) -> Any:
        if self.op in {"count", "countDistinct"}:
            return int(raw or 0)
        if not valid:
            return None
        if raw is None:
            raise DomainError("limit_exceeded", limit="precision")
        if self.allocated:
            with localcontext() as context:
                context.prec = 80
                value = Decimal(str(raw))
                if self.op == "avg":
                    if not weight:
                        raise DomainError("limit_exceeded", limit="precision")
                    value /= weight
                value = (value / self.divisor).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
                if len(value.as_tuple().digits) > 38:
                    raise DomainError("limit_exceeded", limit="precision")
                return format(value, "f")
        if self.divisor != 1 or self.op == "avg":
            with localcontext() as context:
                context.prec = 60
                value = Decimal(str(raw)) / self.divisor
                if self.op == "avg":
                    value = (value / valid).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
                elif self.divisor != MICROS["second"]:
                    value = value.quantize(Decimal("0.000000000001"), rounding=ROUND_HALF_UP)
                return format(value, "f")
        return output(read, self.prop, raw)

    def result(
        self, read: Read, rows: int, valid: int, raw: Any, weight: Decimal | None = None
    ) -> Data:
        result: Data = {"rows": rows, "nulls": rows - valid, "value": None}
        if self.split:
            result.update(byUnit=[], missingUnit=0)
        else:
            result["value"] = self.value(read, valid, raw, weight)
        if self.unit:
            result["unit"] = self.unit
        if self.floating and self.op in {"avg", "sum"}:
            result["exact"] = False
        return result


def metric(page: ObjectSet, spec: Data, units: dict[str, str]) -> Metric:
    op = spec["op"]
    if op == "count":
        return Metric(op, "*", {})
    allocated = bool(page.relation and page.relation.allocated and op in {"sum", "avg"})
    key = spec["value"]
    if isinstance(key, str):
        prop = page.fields[key]
        if op in {"avg", "sum"} and prop["baseType"] not in {"integer", "decimal"}:
            raise DomainError("invalid_input", "求和与平均值需要数值属性。")
        split = page.unit_column(key) if key in page.units else None
        floating = any(
            key in m and m[key]["source"].get("nativeType") in {"float", "double"}
            for m in page.bindings.values()
        )
        return Metric(
            op,
            page.aliases[key],
            equivalent(prop),
            units.get(key),
            split,
            floating=floating,
            allocated=allocated,
        )
    elapsed = key["elapsed"]
    start, end, unit = (elapsed[k] for k in ("start", "end", "unit"))
    if any(page.fields[k]["baseType"] != "timestamp" for k in (start, end)):
        raise DomainError("invalid_input", "计算时长需要两个时间属性。")
    expr = f"TIMESTAMPDIFF(MICROSECOND, {page.aliases[start]}, {page.aliases[end]})"
    return Metric(op, expr, {}, unit, divisor=MICROS[unit], allocated=allocated)


def group_clause(keys: list[str]) -> str:
    return " GROUP BY " + ", ".join(keys) if keys else ""


async def by_unit(
    page: ObjectSet,
    source: Statement,
    keys: list[str],
    groups: dict[tuple[Any, ...], Data],
    unit: str,
    metrics: dict[int, Metric],
) -> None:
    """仅对本页的组追加单位维度。按空值安全相等匹配，不把空值与缺单位混淆。"""
    projection = [*keys, unit]
    for m in metrics.values():
        projection.extend(m.columns())
    args = list(source[1])
    matches = []
    if keys:
        for values in groups:
            matches.append("(" + " AND ".join(f"{k} <=> %s" for k in keys) + ")")
            args.extend(values)
    where = " WHERE " + " OR ".join(matches) if matches else ""
    sql = (
        f"{page.select(', '.join(projection))} FROM ({source[0]}) records"
        + where
        + group_clause([*keys, unit])
        + f" ORDER BY {unit} ASC NULLS LAST"
    )
    for row in await page.run((sql, args)):
        group = groups[tuple(row[: len(keys)])]
        label = row[len(keys)]
        stats = iter(row[len(keys) + 1 :])
        for i, m in metrics.items():
            valid, raw, weight = m.read_stats(stats)
            if not valid:
                continue
            result = group["metrics"][i]
            if label is None:
                result["missingUnit"] = valid
            else:
                result["byUnit"].append(
                    {"unit": label, "value": m.value(page.read, valid, raw, weight)}
                )


async def aggregate(page: ObjectSet) -> Data:
    specs = page.args["metrics"]
    groups = page.args.get("groupBy", [])
    per_start = {"from": True} in groups
    fields = {k for k in groups if isinstance(k, str)}
    if len(fields) + int(per_start) != len(groups) or (per_start and not page.relation):
        raise DomainError("invalid_input", "请检查分组键，只有沿链接统计时能按起点分组。")
    values: set[str] = set()
    times: set[str] = set()
    for spec in specs:
        if spec["op"] == "count":
            continue
        if isinstance(spec["value"], str):
            values.add(spec["value"])
        else:
            elapsed = spec["value"]["elapsed"]
            times.update((elapsed["start"], elapsed["end"]))
    measures = values | times
    page.check(fields | measures)
    # 接口的同一属性可能映射到多个实现。先核权，再逐一核对指标的统计开关。
    for mapping in page.bindings.values():
        if any(not mapping[key].get("aggregatable") for key in measures & mapping.keys()):
            raise DomainError("invalid_input", "请选择允许统计的属性。")
    if not page.read.zone and any(
        isinstance(k, str) and page.fields[k]["baseType"] == "date" for k in groups
    ):
        raise DomainError("invalid_input", "请先设置业务时区，再按业务日统计。")
    units = page.resolve_units(values)
    source = page.compile(fields | measures, per_start=per_start)
    metrics = [metric(page, spec, units) for spec in specs]
    keys, props = [], []
    for k in groups:
        if isinstance(k, str):
            keys.append(page.aliases[k])
            props.append(equivalent(page.fields[k]))
        else:
            assert page.relation
            keys.append("srcid")
            props.append(page.relation.start.key)
    result: Data = {"groups": []}
    if not source:
        if not keys:
            result["groups"].append(
                {"key": [], "metrics": [m.result(page.read, 0, 0, None) for m in metrics]}
            )
        return result

    columns = [*keys, "COUNT(*)", f"MIN({page.identity()})"]
    split: dict[str, dict[int, Metric]] = {}
    for i, m in enumerate(metrics):
        if m.split:
            split.setdefault(m.split, {})[i] = m
            columns.extend([m.columns()[0], *(["NULL"] * (len(m.columns()) - 1))])
        else:
            columns.extend(m.columns())
    where, params = await page.seek(source, [(k, False) for k in keys], props)
    sort = " ORDER BY " + ", ".join(f"{k} ASC NULLS LAST" for k in keys) if keys else ""
    sql = (
        f"{page.select(', '.join(columns))} FROM ({source[0]}) records"
        + where
        + group_clause(keys)
        + sort
        + f" LIMIT {page.limit + 1}"
    )
    rows = await page.run((sql, source[1] + params))
    page.more = len(rows) > page.limit
    index = {}
    for row in rows[: page.limit]:
        raw_keys = row[: len(keys)]
        page.position = [
            output(page.read, prop, v) for prop, v in zip(props, raw_keys, strict=True)
        ]
        count, page.anchor = row[len(keys) : len(keys) + 2]
        stats = iter(row[len(keys) + 2 :])
        group = {
            "key": page.position,
            "metrics": [m.result(page.read, count, *m.read_stats(stats)) for m in metrics],
        }
        result["groups"].append(group)
        index[raw_keys] = group
    if index:
        for column, subset in split.items():
            await by_unit(page, source, keys, index, column, subset)
    return result
