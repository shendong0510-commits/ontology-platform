"""对象查询的口径只绑定定义，不读取实例或改变视图的选列与筛选。"""

from copy import deepcopy
from decimal import Decimal
from typing import Never

from ...infra.idempotency import Data
from ..ontology import api as ontology
from .expressions import invalid, matches


def _bad(detail: str) -> Never:
    invalid(detail, "implementation", "measure", rule="LOG-006")


def _check_membership(item: Data) -> None:
    """只用去空白后的内容判断空项，逐项匹配仍用清单原值。"""
    values = item.get("values")
    if (
        item.keys() != {"op", "property", "values"}
        or not isinstance(values, list)
        or not 1 <= len(values) <= 500
        or any(not isinstance(v, str) or not v.strip() for v in values)
        or len(set(values)) != len(values)
    ):
        _bad("集合条件需提供 1 至 500 个互不重复的非空文本值。")


def check_measure(measure: Data, query: Data) -> list[Data]:
    """打包时就拒绝无法逐条核实的筛选。登记时再按实际属性检查常量。"""
    if query["operation"] != "objects":
        _bad("只有对象明细查询可以声明合计口径。")
    names = {name.strip().casefold() for name in (measure["name"], *measure.get("aliases", []))}
    total_names = len(names)
    if "baseline" in measure:
        names.add(measure["baseline"]["differenceName"].strip().casefold())
    if "balance" in measure:
        balance = measure["balance"]
        if "baseline" not in measure:
            _bad("声明余量时须先指定基准量。")
        names.add(balance["name"].strip().casefold())
        if len(names) != total_names + 2:
            _bad("请用不同的名称区分合计、差额和余量。")
        # 差额已经扣过主量，附加量只能来自其他列。
        deductions = balance["deductions"]
        if not deductions or len(set(deductions)) != len(deductions):
            _bad("请至少选择一个附加扣减量，同一列不能重复扣减。")
        if measure["quantity"] in deductions:
            _bad("附加扣减量中不能再列入主量。")
    if "" in names:
        _bad("口径名称、别名、差额和余量名称不能为空。")

    # 上级资格只看上级的一列，不能把同名属性当作明细筛选。
    if "parent" in measure:
        qualification = measure["parent"]["where"]
        if qualification.get("op") == "in":
            _check_membership(qualification)
        elif qualification.get("op") != "eq" or qualification.keys() != {"op", "property", "value"}:
            _bad("上级资格只支持单个属性的等值或文本集合条件。")

    comparisons = []
    where = query["request"]["objectSet"].get("where")
    pending = [(where, 1)] if where else []
    count = 0
    while pending:
        item, depth = pending.pop()
        # 非空是 not 与 isNull 两个节点，遵守对象查询的深度和总数限制。
        if item["op"] == "not":
            count += 1
            depth += 1
        count += 1
        if depth > 8 or count > 100:
            _bad("明细筛选最多支持 8 层、100 个条件。")
        if item["op"] == "and":
            pending.extend((child, depth + 1) for child in item["conditions"])
        elif item["op"] == "in":
            _check_membership(item)
            comparisons.append(item)
        elif item["op"] in {"eq", "gt", "gte", "lt", "lte"}:
            comparisons.append(item)
        elif item["op"] != "not" or item["condition"]["op"] != "isNull":
            _bad("明细筛选只支持同时满足的等值、文本集合、范围和非空条件。")
    return comparisons


def _property(obj: Data, key: str, ref: str) -> Data:
    found = [p for p in obj["properties"] if p.get(key) == ref]
    if len(found) != 1 or not found[0].get("baseType"):
        _bad("请核对口径属性的所属对象和类型。")
    prop: Data = found[0]
    return prop


def _condition(prop: Data, item: Data) -> None:
    kind = prop["baseType"]
    if item["op"] == "in" and kind != "string":
        _bad("集合条件只支持文本属性。")
    values = item["values"] if item["op"] == "in" else [item["value"]]
    if not prop.get("filterable") or not all(matches(v, kind) for v in values):
        _bad("请使用可筛选属性，并核对条件值的类型。")
    if item["op"] in {"eq", "in"}:
        for value in values:
            text = str(value).lower() if kind == "boolean" else str(value)
            if not ontology.value_matches(kind, text, prop.get("constraints", {})):
                _bad("条件值不符合属性的取值限制。")
    elif kind not in {"integer", "decimal", "date", "timestamp"}:
        _bad("范围比较需要数值、日期或时刻属性。")


def _quantity(obj: Data, key: str, spec: Data) -> None:
    """基准和明细分别核实本行单位。每个附加量都须引用明细主量的单位列。"""
    unit = _property(obj, key, spec["unit"])

    def quantity(ref: str) -> str:
        amount = _property(obj, key, ref)
        minimum = amount.get("constraints", {}).get("range", {}).get("min")
        if (
            amount["baseType"] != "decimal"
            or amount.get("role") != "quantity"
            or minimum is None
            or Decimal(minimum) < 0
            or unit["baseType"] != "string"
            or amount.get("unit", {}).get("fromProperty") != unit["stableId"]
        ):
            _bad("请选择非负小数数量，单位须取自指定的本行文本属性。")
        return str(amount["stableId"])

    spec.update(quantity=quantity(spec["quantity"]), unit=unit["stableId"])
    if balance := spec.get("balance"):
        balance["deductions"] = [quantity(ref) for ref in balance["deductions"]]


def bind_measure(
    measure: Data,
    obj: Data,
    query: Data,
    graph: ontology.DefinitionGraph,
    *,
    stored: bool,
) -> Data:
    """初次解析用 API 名，已存口径按稳定标识复核，包括每条关系当时的实际键对。"""
    key = "stableId" if stored else "apiName"

    def upstream(child: Data, ref: str) -> tuple[str, str, Data]:
        links = [
            d for d in graph.documents.values() if d["kind"] == "linkType" and d.get(key) == ref
        ]
        if len(links) != 1:
            _bad("请核对口径引用的链接是否唯一且可见。")
        link = links[0]
        if (
            link.get("source", {}).get("kind") != "fk"
            or link["cardinality"] not in {"oneToMany", "oneToOne"}
            or link["to"] != child["stableId"]
            or graph.documents.get(link["from"], {}).get("kind") != "objectType"
        ):
            _bad("请从外键所在对象通过直接链接指向唯一的上级或主体。")
        target = graph.effective(link["from"])
        primary = _property(target, "stableId", target.get("primaryKey", ""))
        foreign = _property(child, "stableId", link["source"]["property"])
        if (
            primary["baseType"] not in {"integer", "string"}
            or foreign["baseType"] != primary["baseType"]
        ):
            _bad("链接外键与所指主键的类型不匹配。")
        return link["stableId"], foreign["stableId"], target

    for item in check_measure(measure, query):
        _condition(_property(obj, "stableId", item["property"]), item)
    result = deepcopy(measure)
    _quantity(obj, key, result)
    if "timestamps" in result:
        times = [_property(obj, key, name) for name in result["timestamps"]]
        if any(p["baseType"] != "timestamp" or p.get("role") != "actualTime" for p in times):
            _bad("请按核对顺序选择明细上的实际时刻。")
        result["timestamps"] = [p["stableId"] for p in times]

    link, fk, subject = upstream(obj, result["subjectLink"])
    result.update(
        primaryKey=obj["primaryKey"],
        subjectLink=link,
        subjectForeignKey=fk,
        subject=subject["stableId"],
        subjectKey=subject["primaryKey"],
    )
    if "baseline" in result:
        _quantity(subject, key, result["baseline"])
    if parent := result.get("parent"):
        link, fk, batch = upstream(obj, parent["link"])
        owning, owner_fk, owner = upstream(batch, parent["subjectLink"])
        if owner["stableId"] != subject["stableId"]:
            _bad("上级记录与明细必须关联同一主体类型。")
        parent.update(
            objectType=batch["stableId"],
            primaryKey=batch["primaryKey"],
            link=link,
            foreignKey=fk,
            subjectLink=owning,
            subjectForeignKey=owner_fk,
        )
        where = parent["where"]
        prop = _property(batch, key, where["property"])
        _condition(prop, where)
        where["property"] = prop["stableId"]
    if stored and result != measure:
        _bad("口径依赖的主键、外键或关联对象已变化，请重新登记。")
    return result
