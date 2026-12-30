"""把登记过的链接和筛选投影为对象集请求，按起点取值，不跨起点补数。"""

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from itertools import batched
from typing import Any

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..query import api as query
from .evaluation import earliest


class Empty(Enum):
    GROUP = "empty"


def metric_value(op: str, metric: Data | None) -> Any:
    """空集合的和与计数为零，含空值的部分和不能作为精确结果。"""
    if not metric or not metric["rows"]:
        return 0 if op in {"count", "countDistinct", "sum"} else Empty.GROUP
    if metric["nulls"] and op != "count":
        return None
    return metric["value"]


def column(read: query.Read, field: str) -> str:
    return read.graph.names[field].rsplit(".", 1)[-1]


def condition(read: query.Read, node: Any, arguments: Data) -> Any:
    """只替换有类型的参数节点和稳定属性编号。普通文本继续作为筛选常量传递。"""
    if isinstance(node, list):
        return [condition(read, value, arguments) for value in node]
    if not isinstance(node, dict):
        return node
    if "parameter" in node:
        return arguments[node["parameter"]]
    return {
        key: column(read, value)
        if key in {"property", "left", "right"}
        else condition(read, value, arguments)
        for key, value in node.items()
    }


@dataclass
class Series:
    metric: Data
    covered: str | None = None
    values: dict[str | int, Any] = field(default_factory=dict)

    def value(self, key: str | int) -> Any:
        if "select" in self.metric:
            return self.values.get(key, [])
        if key in self.values:
            return self.values[key]
        return metric_value(self.metric["op"], None)


@dataclass
class Group:
    around: Data
    metrics: dict[str, Series] = field(default_factory=dict)
    lists: dict[str, Series] = field(default_factory=dict)


def plan(
    read: query.Read, docs: list[Data], arguments: Data
) -> tuple[list[Group], list[dict[str, Series]]]:
    """相同的链接、筛选合批，重复指标共用一列。两版同名但不同源的输入分别绑定。"""
    groups: dict[str, Group] = {}
    bindings: list[dict[str, Series]] = []
    for doc in docs:
        fields: dict[str, Series] = {}
        for name, item in doc["inputs"].items():
            source = item["source"]
            if not (via := source.get("aggregate") or source.get("objects")):
                continue
            link = via["link"]
            end = read.graph.documents[link["id"]]["ends"][link["start"]]
            around = {"link": end["apiName"]}
            if "where" in via:
                around["where"] = condition(read, via["where"], arguments)
            group = groups.setdefault(canonical.digest(around), Group(around))
            if "objects" in source:
                selected = {k: column(read, v) for k, v in via["select"].items()}
                fields[name] = group.lists.setdefault(
                    canonical.digest(selected), Series({"select": selected})
                )
                continue
            metric: Data = {"op": via["op"]}
            if isinstance(value := via.get("value"), str):
                metric["value"] = column(read, value)
            elif value:
                elapsed = value["elapsed"]
                metric["value"] = {
                    "elapsed": {
                        **elapsed,
                        **{k: column(read, elapsed[k]) for k in ("start", "end")},
                    }
                }
            fields[name] = group.metrics.setdefault(canonical.digest(metric), Series(metric))
        bindings.append(fields)
    return list(groups.values()), bindings


def combine(page: Data, other: Data) -> None:
    """每个类型只报一次范围与水位。同类型来自多次读取时取覆盖较少的一项。"""
    scopes = {r["objectType"]: r for r in page["rowScope"] + other["rowScope"]}
    page["rowScope"] = list(scopes.values())
    for key in ("issues", "withheld"):
        page[key] = list({canonical.digest(r): r for r in page[key] + other[key]}.values())
    freshness = {item["objectType"]: item for item in page["freshness"]}
    for item in other["freshness"]:
        name = item["objectType"]
        existing = freshness.get(name)
        if (
            existing is None
            or "coveredThrough" not in item
            or (
                "coveredThrough" in existing
                and datetime.fromisoformat(item["coveredThrough"])
                < datetime.fromisoformat(existing["coveredThrough"])
            )
        ):
            freshness[name] = item
    page["freshness"] = list(freshness.values())


async def collect(
    reader: query.ObjectReader,
    ctx: RequestContext,
    read: query.Read,
    calculation: query.Calculation,
    obj: Data,
    page: Data,
    groups: list[Group],
) -> None:
    remaining = 5000
    for group in groups:
        if group.lists:
            remaining = await _lists(reader, ctx, read, calculation, obj, page, group, remaining)
        for batch in batched(group.metrics.values(), 10):
            result = await calculation.inputs(
                reader,
                ctx,
                read,
                {
                    "ontology": reader.ontology_id,
                    "objectSet": {**obj, "searchAround": group.around},
                    "groupBy": [{"from": True}],
                    "metrics": [m.metric for m in batch],
                    "pageSize": 50,
                },
            )
            combine(page, result)
            covered = earliest([f.get("coveredThrough") for f in result["freshness"]])
            for i, series in enumerate(batch):
                series.covered = covered
                series.values = {
                    row["key"][0]: metric_value(series.metric["op"], row["metrics"][i])
                    for row in result["groups"]
                }


async def _lists(
    reader: query.ObjectReader,
    ctx: RequestContext,
    read: query.Read,
    calculation: query.Calculation,
    obj: Data,
    page: Data,
    group: Group,
    remaining: int,
) -> int:
    """一次读取同路径、同筛选的选列并集。各版本只拿到自己声明的列名。"""
    columns = {v for series in group.lists.values() for v in series.metric["select"].values()}
    args: Data = {
        "ontology": reader.ontology_id,
        "objectSet": {**obj, "searchAround": group.around},
        "select": sorted(columns),
        "pageSize": 500,
    }
    while True:
        result = await calculation.inputs(reader, ctx, read, args)
        remaining -= len(result["items"])
        if remaining < 0 or (not remaining and "next" in result):
            raise DomainError("limit_exceeded", limit="rows")
        combine(page, result)
        for series in group.lists.values():
            series.covered = earliest([f.get("coveredThrough") for f in result["freshness"]])
            select = series.metric["select"]
            for row in result["items"]:
                values = {k: row["properties"][v] for k, v in select.items()}
                series.values.setdefault(row["from"], []).append({"key": row["key"], **values})
        if "next" not in result:
            return remaining
        args["cursor"] = result["next"]
