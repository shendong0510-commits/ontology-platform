"""从授权的改动单视图绑定输入。初次解析按 API 名，已发布的引用始终按稳定标识复查。"""

from copy import deepcopy
from typing import Never

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from .expressions import invalid, matches, measure

_COMPARE = {"eq", "lt", "lte", "gt", "gte"}


def _bad(reason: str) -> Never:
    invalid(reason, "inputs", rule="LOG-002")


def _kind(prop: Data) -> tuple[str, str | None]:
    unit = prop.get("unit", {})
    if "fromProperty" in unit:
        _bad("规则输入不能使用逐行变化的单位。")
    if "baseType" not in prop:
        _bad("请先确定属性的基础类型。")
    return prop["baseType"], unit.get("fixed")


class Bindings:
    def __init__(self, graph: ontology.DefinitionGraph, *, stored: bool = False):
        self.graph = graph
        self.stored = stored
        self.key = "stableId" if stored else "apiName"

    def _object(self, name: str) -> Data:
        objects = [
            doc
            for doc in self.graph.documents.values()
            if doc["kind"] == "objectType" and doc.get(self.key) == name
        ]
        if len(objects) != 1:
            _bad("请核对主体类型是否唯一且可见。")
        return self.graph.effective(objects[0]["stableId"])

    def _property(self, obj: Data, name: str, use: str | None = None) -> Data:
        props = [p for p in obj["properties"] if p.get(self.key) == name]
        if len(props) != 1:
            _bad("请确认属性属于对应类型，且名称唯一。")
        prop: Data = props[0]
        _kind(prop)
        if use and not prop.get(use):
            _bad("属性未开启所需的筛选或统计能力。")
        return prop

    def _link(self, obj: Data, via: Data) -> tuple[Data, Data]:
        options = []
        for link in self.graph.documents.values():
            if link["kind"] != "linkType":
                continue
            for start, target in (("from", "to"), ("to", "from")):
                ref = {"id": link["stableId"], "start": start}
                key = ref if self.stored else link["ends"][start].get("apiName")
                if link[start] == obj["stableId"] and key == via["link"]:
                    options.append((link, ref, link[target]))
        if len(options) != 1:
            _bad("请确认从主体出发的链接端名唯一且路径可见。")
        link, ref, target_id = options[0]
        if target_id not in self.graph.documents or (
            self.stored and via["objectType"] != target_id
        ):
            _bad("链接终点不存在或已变更。")
        via.update(link=ref, objectType=target_id)
        return link, self.graph.effective(target_id)

    def _filter(self, obj: Data, root: Data, parameters: Data) -> None:
        """只接受声明过的条件。字符串常量不解释为属性或表达式。"""
        count = 0

        def visit(item: Data, depth: int) -> None:
            nonlocal count
            count += 1
            if not isinstance(item, dict) or count > 100 or depth > 8:
                _bad("筛选条件格式有误或超过 8 层、100 项。")
            op = item.get("op")
            if not isinstance(op, str):
                _bad("筛选操作无效。")
            keys = item.keys()
            if op in {"and", "or"} and keys == {"op", "conditions"}:
                if not isinstance(item["conditions"], list) or not item["conditions"]:
                    _bad("请提供筛选条件。")
                for child in item["conditions"]:
                    visit(child, depth + 1)
                return
            if op == "not" and keys == {"op", "condition"}:
                visit(item["condition"], depth + 1)
                return
            if op == "compare" and keys == {"op", "left", "right", "cmp"}:
                a, b = [self._property(obj, item[k], "filterable") for k in ("left", "right")]
                if (
                    not isinstance(item["cmp"], str)
                    or item["cmp"] not in _COMPARE
                    or _kind(a) != _kind(b)
                ):
                    _bad("请核对比较方式和两个属性的类型及单位。")
                item.update(left=a["stableId"], right=b["stableId"])
                return
            if "property" not in item:
                _bad("筛选条件缺少属性。")
            prop = self._property(obj, item["property"], "filterable")
            item["property"] = prop["stableId"]
            kind, unit = _kind(prop)
            if op == "isNull" and keys == {"op", "property"}:
                return
            if op == "in" and keys == {"op", "property", "values"}:
                values = item["values"]
                if not isinstance(values, list) or len(values) > 500:
                    _bad("集合筛选最多使用 500 个值。")
            elif op in _COMPARE | {"startsWith", "contains"} and keys == {
                "op",
                "property",
                "value",
            }:
                values = [item["value"]]
                if op in {"startsWith", "contains"} and (
                    kind != "string" or not prop.get("searchable")
                ):
                    _bad("该运算只用于可搜索的文本。")
            else:
                _bad("筛选条件格式或操作无效。")
            for value in values:
                if isinstance(value, dict) and value.keys() == {"parameter"}:
                    key = value["parameter"]
                    if (
                        not isinstance(key, str)
                        or key not in parameters
                        or measure(parameters[key])[:2] != (kind, unit)
                    ):
                        _bad("筛选值须引用类型和单位相符的参数。")
                elif not matches(value, kind):
                    _bad("筛选值和属性类型不符。")

        visit(root, 1)

    def _aggregate(self, obj: Data, link: Data, via: Data) -> tuple[str, str | None]:
        op = via["op"]
        if (op == "count") != ("value" not in via):
            _bad("只有计数不需要统计值。")
        if op == "count":
            return "integer", None
        allocated = op in {"sum", "avg"} and link["cardinality"] == "manyToMany"
        if allocated:
            try:
                self.graph.attribution_weight(link)
            except DomainError:
                _bad("请为多对多链接选择有效的分摊规则，再求和或求平均。")
        if isinstance(via["value"], str):
            prop = self._property(obj, via["value"], "aggregatable")
            via["value"] = prop["stableId"]
            kind, unit = _kind(prop)
            if op in {"sum", "avg"}:
                native = prop.get("source", {}).get("nativeType", "").lower()
                if kind not in {"integer", "decimal"} or native in {"float", "double"}:
                    _bad("求和和平均只能使用精确数值属性。")
        else:
            elapsed = via["value"]["elapsed"]
            for name in ("start", "end"):
                prop = self._property(obj, elapsed[name], "aggregatable")
                if prop["baseType"] != "timestamp":
                    _bad("计算时间差需要两个时间属性。")
                elapsed[name] = prop["stableId"]
            kind, unit = "decimal", elapsed["unit"]
        if op == "countDistinct":
            return "integer", None
        return ("decimal" if allocated or op == "avg" else kind), unit

    def basis(self, entry: Data) -> Data:
        """权重清单写完整属性名。保存后，改名不影响该版计算。"""
        basis = entry["basis"]
        if basis == "even":
            return {"basis": "even"}
        value = basis["property"]
        if self.stored:
            key = value
        else:
            matches = [k for k in self.graph.owners if self.graph.names[k] == value]
            if len(matches) != 1:
                invalid("请指定唯一可见的中间对象数值属性。", "basis", rule="LOG-002")
            key = matches[0]
        try:
            self.graph.weight_property(key)
        except DomainError:
            invalid("请选择开启统计的精确数值属性，单位不能逐行变化。", "basis", rule="LOG-002")
        return {"basis": {"property": key}}

    def resolve(self, entry: Data) -> Data:
        """返回可保存的计算字段。源清单与历史文档均不原地改写。"""
        result: Data = deepcopy(
            {
                k: entry[k]
                for k in ("objectType", "validFrom", "validUntil", "appliesAt", "inputs", "outputs")
                if k in entry
            }
        )
        obj = self._object(entry["objectType"])
        result["objectType"] = obj["stableId"]
        inputs = result["inputs"]
        parameters = {k: v for k, v in inputs.items() if "parameter" in v["source"]}
        for name, item in inputs.items():
            source = item["source"]
            if name in parameters:
                continue
            if "property" in source:
                prop = self._property(obj, source["property"])
                source["property"] = prop["stableId"]
                expected = _kind(prop)
            else:
                via = source.get("aggregate") or source["objects"]
                link, target = self._link(obj, via)
                if "where" in via:
                    self._filter(target, via["where"], parameters)
                if "aggregate" in source:
                    expected = self._aggregate(target, link, via)
                else:
                    select = via["select"]
                    if "key" in select:
                        _bad("对象列表每行已包含主键 key，请移除同名选列。")
                    if not self.stored:
                        select = {key: key for key in select}
                    via["select"] = {
                        k: self._property(target, v)["stableId"] for k, v in select.items()
                    }
                    expected = ("objects", None)
            if measure(item)[:2] != expected:
                invalid("输入类型或单位与来源不一致。", "inputs", name, rule="LOG-002")
        return result


def sensitive_inputs(doc: Data, graph: ontology.DefinitionGraph) -> bool:
    """只提示实际使用的敏感列，包含沿链接查询所需的外键。"""
    ids, fields = ontology.function_dependencies(doc, graph.documents)
    return any(
        p.get("sensitive") and p["stableId"] in fields
        for key in ids
        for p in graph.documents.get(key, {}).get("properties", [])
    )


def inputs_released(ctx: RequestContext, doc: Data, graph: ontology.DefinitionGraph) -> bool:
    """登记可用敏感输入，开放前另按当前成员核权。该结论不授予执行资格。"""
    return ontology.function_inputs_released(ctx, doc, graph)
