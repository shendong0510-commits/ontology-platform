"""核对两版共用的参数和主体，在同一份清单里按稳定标识合并相同来源。"""

from datetime import datetime
from typing import Never

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..query import api as query
from .aggregates import Empty, collect, column, plan
from .evaluation import Unknown, output_value, scalar, wire
from .executor import Batch, valid_rows
from .expressions import matches


def reject(reason: str, *path: str | int) -> Never:
    raise DomainError("invalid_input", fields=[field_error(path, reason)])


def validate(
    docs: list[Data],
    values: Data,
    opened: datetime,
    *,
    sample: int | None = None,
    batches: list[Batch | None] | None = None,
) -> None:
    """按名字取两版并集，分别核对各自的声明。只有手填的读取输入允许显式空值。"""
    expected: set[str] = set()
    path: tuple[str | int, ...] = ("samples", sample) if sample is not None else ("arguments",)
    for index, doc in enumerate(docs):
        for key, spec in doc["inputs"].items():
            parameter = "parameter" in spec["source"]
            if sample is None and not parameter:
                continue
            expected.add(key)
            if key not in values:
                reject("required", *path, key)
            if not parameter and values[key] is None:
                continue
            if spec["type"] == "objects":
                batch = batches[index] if batches else None
                if not batch or not valid_rows(values[key], batch.types[key]):
                    reject("invalid_type", *path, key)
            elif not matches(values[key], spec["type"]):
                reject("invalid_type", *path, key)
        at = scalar("timestamp", values[doc["appliesAt"]]) if "appliesAt" in doc else opened
        if at < scalar("timestamp", doc["validFrom"]) or (
            "validUntil" in doc and at >= scalar("timestamp", doc["validUntil"])
        ):
            reject("not_applicable", *path)
    if values.keys() != expected:
        reject("unexpected_input", *path)


def calculate(
    doc: Data,
    values: Data,
    coverage: dict[str, str | None] | None = None,
    *,
    batch: Batch | None = None,
    key: str | int = 1,
) -> Data:
    """只把已覆盖的输入交给求值器。手填值不声称具有业务水位。"""
    inputs: Data = {}
    shown: Data = {}
    for name, spec in doc["inputs"].items():
        value = values[name]
        kind = spec["type"]
        cutoff = spec.get("cutoff")
        covered = coverage.get(name) if coverage is not None else None
        if (
            coverage is not None
            and cutoff
            and (not covered or scalar("timestamp", covered) < scalar("timestamp", values[cutoff]))
        ):
            item: Data = {"unknown": True, "reason": "not_covered"}
            if covered:
                item["coveredThrough"] = covered
        elif value is Empty.GROUP:
            item = {"unknown": True, "reason": "empty"}
        elif value is None:
            item = {"unknown": True, "reason": "null"}
        elif kind == "objects":
            # 查询层会把超出安全范围的整数转成文本，不能把它交给声明为整数的函数。
            if batch and not valid_rows(value, batch.types[name]):
                item = {"unknown": True, "reason": "out_of_range"}
            else:
                item = {"rows": len(value)}
        elif kind in {"integer", "duration"} and not matches(value, kind):
            item = {"unknown": True, "reason": "out_of_range"}
        else:
            inputs[name] = scalar(kind, value)
            item = {"value": wire(inputs[name])}
            if "unit" in spec:
                item["unit"] = spec["unit"]
        if "unknown" in item:
            inputs[name] = Unknown(frozenset({name}))
        shown[name] = item
    if batch is not None:
        result: Data = {"inputs": shown}
        batch.add(key, values, result, coverage)
        return result
    return {
        "inputs": shown,
        "outputs": {
            key: output_value(out, inputs, coverage) for key, out in doc["outputs"].items()
        },
    }


async def objects(
    reader: query.ObjectReader,
    ctx: RequestContext,
    read: query.Read,
    docs: list[Data],
    args: Data,
    address: str | None,
    *,
    trial: bool = False,
) -> query.Calculation:
    """主体即使只用参数也要过行范围。实际读取始终以发布视图的列名为准。"""
    arguments = args.get("arguments", {})
    subject = docs[0]["objectType"]
    if subject not in read.graph.documents or any(d["objectType"] != subject for d in docs):
        reject("unpublished_subject", "keys")
    columns: dict[str, str] = {}
    cutoffs: list[datetime] = []
    for doc in docs:
        for item in doc["inputs"].values():
            if "cutoff" in item:
                cutoffs.append(scalar("timestamp", arguments[item["cutoff"]]))
            source = item["source"]
            if "property" in source:
                field = source["property"]
                if read.graph.owners.get(field) != subject:
                    reject("unpublished_property", "keys")
                columns[field] = column(read, field)
    calculation = query.Calculation(cutoff=max(cutoffs, default=None))
    stable = docs[0]["stableId"]
    if stable in read.versions:
        calculation.definitions.add(stable)
        calculation.resources.add(stable)
    groups, bindings = plan(read, docs, arguments)
    obj = {"objectType": read.graph.names[subject], "keys": args["keys"]}
    page = await calculation.inputs(
        reader,
        ctx,
        read,
        {
            "ontology": reader.ontology_id,
            "objectSet": obj,
            "select": sorted(columns.values()),
            "pageSize": 50,
        },
    )
    covered = page["freshness"][0].get("coveredThrough")
    await collect(reader, ctx, read, calculation, obj, page, groups)
    batches = [Batch.for_doc(d, read.graph) for d in docs]
    items = []
    for row in page["items"]:
        key = row["key"]
        versions = []
        for doc, series, batch in zip(docs, bindings, batches, strict=True):
            values: Data = {}
            coverage: dict[str, str | None] = {}
            for name, spec in doc["inputs"].items():
                source = spec["source"]
                if "parameter" in source:
                    values[name] = arguments[name]
                elif "property" in source:
                    values[name] = row["properties"][columns[source["property"]]]
                    coverage[name] = covered
                else:
                    values[name] = series[name].value(key)
                    coverage[name] = series[name].covered
            versions.append(calculate(doc, values, coverage, batch=batch, key=key))
        items.append({"key": key, "versions": versions})
    for batch in batches:
        if batch:
            await batch.run(address, read.zone, trial)
    page["items"] = items
    calculation.result = page
    return calculation
