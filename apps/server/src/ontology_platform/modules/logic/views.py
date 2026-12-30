"""将仓库里的读法解析到本单对象和属性，保留足以逐行、逐组核对的列。"""

from copy import deepcopy
from typing import Never

from ...infra.idempotency import Data
from ..ontology import api as ontology
from .expressions import invalid
from .measure_binding import bind_measure


def bad(detail: str, field: str = "request") -> Never:
    invalid(detail, field, rule="LOG-006")


def resolve_view(entry: Data, graph: ontology.DefinitionGraph, *, stored: bool = False) -> Data:
    request = deepcopy(entry["request"])
    columns = deepcopy(entry["columns"])
    obj_set = request["objectSet"]
    key = "stableId" if stored else "apiName"
    objects = [
        d
        for d in graph.documents.values()
        if d["kind"] == "objectType" and d.get(key) == obj_set["objectType"]
    ]
    if len(objects) != 1:
        bad("请核对读法使用的对象类型及其访问范围。")
    obj = graph.effective(objects[0]["stableId"])
    obj_set["objectType"] = obj["stableId"]
    if obj.get("source", {}).get("kind") != "table":
        bad("视图需有能固定快照的对象主表。")
    props = {p["stableId"]: p for p in obj["properties"]}

    def bind(name: str, use: str | None = None) -> str:
        matches = [p for p in props.values() if p.get(key) == name]
        if len(matches) != 1:
            bad("请核对读法、筛选或映射中引用的属性。")
        prop = matches[0]
        if prop.get("source", {}).get("kind") != "column" or not prop.get("baseType"):
            bad("只接受能与视图原列全量对照的属性。")
        if use and not prop.get(use):
            bad("所需的属性未开启筛选或统计。")
        return str(prop["stableId"])

    aggregate = entry["operation"] == "aggregate"
    fields = "groupBy" if aggregate else "select"
    expected = {"objectSet", fields} | ({"metrics"} if aggregate else set())
    if request.keys() != expected:
        bad("明细读法需选列，统计读法需指定分组和统计项。")
    selected = [bind(k) for k in request[fields]]
    request[fields] = selected
    if not aggregate and obj.get("primaryKey") not in selected:
        bad("明细需保留主键。")
    if obj.get("dataScope") == "plant" and obj.get("plantPropertyId") not in selected:
        bad("按授权范围读取的对象需保留范围属性，统计时按该属性分组。")
    if not any(props[k]["baseType"] in {"date", "timestamp"} for k in selected):
        bad("请保留日期或时间属性，统计时按该属性分组。")
    metrics = request.get("metrics", [])
    for metric in metrics:
        if metric["op"] not in {"count", "countDistinct", "sum", "min", "max"} or (
            "value" in metric and not isinstance(metric["value"], str)
        ):
            bad("统计只允许计数或直接对属性去重计数、求和及取极值。")
    for node, field in ontology.query_fields(request):
        measure = field == "value"
        prop = bind(node[field], "aggregatable" if measure else "filterable")
        if measure:
            if props[prop].get("unit", {}).get("fromProperty"):
                bad("逐行变化的计量单位不能对应单个统计列。")
            if node["op"] == "sum" and props[prop]["baseType"] not in {"integer", "decimal"}:
                bad("求和需要数值属性。")
        node[field] = prop
    if len({c.casefold() for c in columns}) != len(columns):
        bad("视图列名不能重复。", "columns")
    mapped: list[str | int] = []
    for name, target in columns.items():
        if not name.strip() or "\x00" in name:
            bad("请检查列名。", "columns")
        if isinstance(target, str):
            columns[name] = bind(target)
            mapped.append(columns[name])
        else:
            mapped.append(target["metric"])
    wanted = {*selected, *range(len(metrics))}
    if set(mapped) != wanted or len(mapped) != len(wanted):
        bad("列映射须逐项覆盖所选属性、分组列和统计项，不能重复。", "columns")
    result: Data = {
        "objectType": obj["stableId"],
        "parameters": {},
        "operation": entry["operation"],
        "request": request,
        "columns": columns,
    }
    declaration = (entry["implementation"] if stored else entry).get("measure")
    if declaration is not None:
        result["measure"] = bind_measure(declaration, obj, result, graph, stored=stored)
    return result
