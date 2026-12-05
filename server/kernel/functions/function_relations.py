"""通过授权对象视图完成函数的有界关系读取和聚合。"""

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from server.kernel.objects.aggregation import (
    AGGREGATION_OPERATORS,
    Metric,
    aggregation_shape,
    metric_value,
)
from server.kernel.objects.query_dsl import compile_filter
from server.kernel.objects.query_metadata import QueryMetadata, RootedPath
from server.kernel.objects.relation_filters import selected_side
from server.kernel.storage.errors import DomainError
from server.kernel.storage.read_limits import (
    MAX_REGISTERED_SOURCE_ROWS,
    MAX_RELATION_FILTER_DEPTH,
    MAX_RELATION_FILTER_PAIRS,
)

from .function_expression import FunctionBudget

if TYPE_CHECKING:
    from server.kernel.objects.object_reader import ObjectReader

    from .function_expression import Node

type Document = dict[str, Any]
MAX_FUNCTION_RELATED_OBJECTS = 200


@dataclass(frozen=True)
class RelationPlan:
    path: tuple[Document, ...]
    metric: Metric
    filter_field: str | None
    filter_op: str | None


def path_target(
    path: list[Any],
    metadata: QueryMetadata,
    root_type: str,
    *,
    max_depth: int = MAX_RELATION_FILTER_DEPTH,
) -> str:
    if len(path) > max_depth:
        raise DomainError("FUNCTION_BUDGET_EXCEEDED", f"关系路径最多跨越 {max_depth} 条链接")
    target = root_type
    for hop in path:
        if (
            not isinstance(hop, dict)
            or set(hop) != {"linkType", "side", "targetType"}
            or not all(isinstance(v, str) and v for v in hop.values())
        ):
            raise DomainError(
                "FUNCTION_EXPRESSION_INVALID", "关系路径需声明链接类型、链接侧和目标类型"
            )
        try:
            link, _, target = selected_side(metadata, target, hop["side"])
        except DomainError as exc:
            raise DomainError("FUNCTION_REFERENCE_INVALID", "函数引用的链接侧不存在", 409) from exc
        if link["apiName"] != hop["linkType"] or target != hop["targetType"]:
            raise DomainError("FUNCTION_REFERENCE_INVALID", "链接侧与声明的链接或目标类型不符", 409)
    return target


def compile_relation(
    raw: Document,
    documents: dict[str, Document],
    root_type: str,
    filter_kind: tuple[str, bool] | None,
) -> RelationPlan:
    path, metric = raw.get("path"), raw.get("metric")
    if set(raw) - {"op", "path", "metric", "filter"} or not isinstance(path, list) or not path:
        raise DomainError("FUNCTION_EXPRESSION_INVALID", "关系聚合需要非空的声明路径与指标")
    metadata = QueryMetadata(documents, None)
    obj = metadata.object_type(path_target(path, metadata, root_type))
    if (
        not isinstance(metric, dict)
        or metric.get("op") not in AGGREGATION_OPERATORS
        or set(metric) - {"op", "property"}
        or (
            "property" in metric
            and not (isinstance(metric["property"], str) and metric["property"])
        )
    ):
        raise DomainError("FUNCTION_EXPRESSION_INVALID", "关系聚合指标或字段无效")
    try:
        properties, _, metrics = aggregation_shape(obj, {"metrics": [metric]}, None)
    except DomainError as exc:
        raise DomainError("FUNCTION_TYPE_MISMATCH", exc.message) from exc
    condition = raw.get("filter")
    if "filter" not in raw:
        return RelationPlan(tuple(path), metrics[0], None, None)
    if (
        not isinstance(condition, dict)
        or set(condition) != {"property", "op", "value"}
        or condition["op"] not in ("eq", "ne", "lt", "lte", "gt", "gte")
        or not isinstance(condition["property"], str)
        or condition["property"] not in properties
    ):
        raise DomainError("FUNCTION_EXPRESSION_INVALID", "筛选需要终点属性、比较操作符和比较值")
    dt = properties[condition["property"]]
    if (
        dt["array"]
        or filter_kind != (dt["base"], False)
        or (dt["base"] == "boolean" and condition["op"] not in ("eq", "ne"))
    ):
        raise DomainError("FUNCTION_TYPE_MISMATCH", "筛选要求同类型标量，布尔值仅支持相等比较")
    return RelationPlan(tuple(path), metrics[0], condition["property"], condition["op"])


def relation_paths(node: "Node", root: str) -> tuple[RootedPath, ...]:
    paths: set[RootedPath] = set()

    def visit(current: "Node") -> None:
        if current.op == "relationAggregate":
            paths.add((root, tuple(hop["side"] for hop in current.value.path)))
        elif current.op == "rows":
            plan = current.value
            paths.add((plan.start_type, tuple(hop["side"] for hop in plan.declaration["path"])))
        for child in current.args:
            visit(child)

    visit(node)
    return tuple(sorted(paths))


@dataclass
class FunctionRelationReads:
    reader: "ObjectReader"
    root_type: str
    key: str
    deadline: float
    budget: FunctionBudget
    evidence: list[Document] = field(default_factory=list)
    source_times: dict[str, Document] = field(default_factory=dict)

    def aggregate(self, plan: RelationPlan, filter_value: Any = None) -> Any:
        from .function_expression import check_deadline

        read, name = self.reader, self.root_type
        root_key = read.key(read.object_type(name), self.key)
        obj = read.object_type(plan.path[-1]["targetType"])
        fields = sorted({f for f in (plan.metric.property, plan.filter_field) if f is not None})
        read.selected_fields(obj, fields)
        keys = {root_key}
        for hop in plan.path:
            check_deadline(self.deadline)
            link, _, target = selected_side(read, name, hop["side"])
            if link["apiName"] != hop["linkType"] or target != hop["targetType"]:
                raise DomainError("FUNCTION_REFERENCE_INVALID", "运行时的关系与函数声明不一致", 409)
            self.budget.rows += len(read.view(target).rows)
            if self.budget.rows > MAX_REGISTERED_SOURCE_ROWS:
                raise DomainError("FUNCTION_BUDGET_EXCEEDED", "累计扫描的有效对象行数超出预算")
            name, rows, pairs = read.related_many(
                name,
                keys,
                hop["side"],
                pair_budget=MAX_RELATION_FILTER_PAIRS - self.budget.pairs,
                reject_self_cycle=True,
            )
            self.budget.pairs += pairs
            self.budget.related_objects += len(rows)
            if self.budget.related_objects > MAX_FUNCTION_RELATED_OBJECTS:
                raise DomainError("FUNCTION_BUDGET_EXCEEDED", "一次读取最多计算 200 个关联对象")
            if not rows:
                raise DomainError("FUNCTION_EMPTY_SET", "关系路径没有关联对象")
            primary_key = read.object_type(name)["primaryKey"]
            keys = {row[primary_key] for row in rows}
            if name == self.root_type and root_key in keys:
                raise DomainError("FUNCTION_RELATION_CYCLE", "函数关系路径回到起始对象")
        condition = (
            {"property": plan.filter_field, "op": plan.filter_op, "value": filter_value}
            if plan.filter_field is not None
            else None
        )
        properties = {prop["apiName"]: prop for prop in obj["properties"]}
        predicate = compile_filter(condition, properties)
        members = []
        matched = []
        for row in sorted(rows, key=lambda item: item[primary_key]):
            row = read.derived.logical_row(name, row)
            check_deadline(self.deadline)
            included = predicate(row)
            if included:
                matched.append(row)
            members.append(
                {
                    "objectRef": {"objectType": name, "primaryKey": row[primary_key]},
                    "matched": included,
                    "properties": {field: row[field] for field in fields},
                }
            )
        value = metric_value(
            plan.metric, matched, {k: p["dataType"] for k, p in properties.items()}
        )
        if value is None:
            raise DomainError("FUNCTION_EMPTY_SET", "筛选后没有可用于数值聚合的非空值")
        self.evidence.append(
            {
                "path": list(plan.path),
                "metric": plan.metric.specification(),
                "filter": condition,
                "relatedCount": len(rows),
                "matchedCount": len(matched),
                "objects": members,
                "result": value,
                "sourceState": read.output_state(read.view(name)),
            }
        )
        return value
