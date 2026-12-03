"""编译有界结构化筛选和排序，并校验输入值类型。"""

from collections.abc import Callable
from dataclasses import dataclass
from functools import cmp_to_key
from typing import Any

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import comparison_key
from server.kernel.storage.read_limits import (
    MAX_FILTER_DEPTH,
    MAX_FILTER_NODES,
    MAX_IN_VALUES,
    MAX_RELATION_FILTER_DEPTH,
    MAX_SORT_FIELDS,
)
from server.kernel.storage.values import typed_value

OPERATORS = frozenset(
    {"eq", "ne", "in", "gt", "gte", "lt", "lte", "contains", "startsWith", "isNull"}
)
FILTER_OPERATORS_BY_TYPE = {
    "array": frozenset({"eq", "ne", "contains", "isNull"}),
    "boolean": frozenset({"eq", "ne", "in", "isNull"}),
    "string": OPERATORS,
    "otherScalar": OPERATORS - {"contains", "startsWith"},
}

Predicate = Callable[[dict[str, Any]], bool]


@dataclass(frozen=True)
class RelatedFilterTarget:
    name: str
    properties: dict[str, dict[str, Any]]
    match: Callable[[Predicate, str], Predicate]


RelationResolver = Callable[[str, str], RelatedFilterTarget]


def literal(value: Any, data_type: dict[str, Any]) -> Any:
    try:
        return typed_value(value, data_type)
    except (ValueError, TypeError, OverflowError) as exc:
        raise DomainError("QUERY_VALUE_TYPE", "查询值不符合属性声明的逻辑类型") from exc


def compile_filter(
    value: Any,
    properties: dict[str, dict[str, Any]],
    *,
    type_name: str = "",
    resolve_relation: RelationResolver | None = None,
) -> Callable[[dict[str, Any]], bool]:
    nodes = 0

    def compile_node(
        node: Any, depth: int, props: dict[str, dict[str, Any]], name: str, relation_depth: int
    ) -> Predicate:
        nonlocal nodes
        nodes += 1
        if depth > MAX_FILTER_DEPTH or nodes > MAX_FILTER_NODES:
            raise DomainError(
                "QUERY_COMPLEXITY",
                f"筛选最多 {MAX_FILTER_DEPTH} 层、{MAX_FILTER_NODES} 个节点",
            )
        if not isinstance(node, dict):
            raise DomainError("QUERY_OPERATOR_TYPE", "筛选必须是结构化条件")
        if set(node) in ({"all"}, {"any"}):
            key = next(iter(node))
            children = node[key]
            if not isinstance(children, list) or not 1 <= len(children) <= MAX_FILTER_NODES:
                raise DomainError("QUERY_OPERATOR_TYPE", "all/any 需要非空条件列表")
            functions = [
                compile_node(child, depth + 1, props, name, relation_depth) for child in children
            ]
            return (
                (lambda obj: all(f(obj) for f in functions))
                if key == "all"
                else (lambda obj: any(f(obj) for f in functions))
            )
        if set(node) == {"related"}:
            if resolve_relation is None:
                raise DomainError("QUERY_OPERATOR_TYPE", "当前查询不支持关联筛选")
            relation = node["related"]
            if (
                not isinstance(relation, dict)
                or set(relation) != {"side", "quantifier", "filter"}
                or not isinstance(relation["side"], str)
                or relation["quantifier"] not in ("any", "none")
            ):
                raise DomainError("QUERY_OPERATOR_TYPE", "关联条件需要链接侧、any/none 和条件")
            if relation_depth >= MAX_RELATION_FILTER_DEPTH:
                raise DomainError(
                    "QUERY_COMPLEXITY", f"关联筛选最多跨越 {MAX_RELATION_FILTER_DEPTH} 条链接"
                )
            target = resolve_relation(name, relation["side"])
            predicate = (
                (lambda obj: True)
                if relation["filter"] is None
                else compile_node(
                    relation["filter"],
                    depth + 1,
                    target.properties,
                    target.name,
                    relation_depth + 1,
                )
            )
            return target.match(predicate, relation["quantifier"])
        if set(node) - {"property", "op", "value"} or not {"property", "op"} <= set(node):
            raise DomainError("QUERY_OPERATOR_TYPE", "筛选字段或操作符不符合 DSL")
        prop, op = node["property"], node["op"]
        if (
            not isinstance(prop, str)
            or prop not in props
            or not isinstance(op, str)
            or op not in OPERATORS
        ):
            raise DomainError("QUERY_OPERATOR_TYPE", "属性或操作符不支持")
        data_type = props[prop]["dataType"]
        base, array = data_type["base"], data_type["array"]
        if op == "isNull":
            right = node.get("value", True)
            if type(right) is not bool:
                raise DomainError("QUERY_VALUE_TYPE", "isNull 的值必须为布尔")
            return lambda obj: (obj[prop] is None) == right
        if "value" not in node:
            raise DomainError("QUERY_VALUE_TYPE", "此操作必须提供查询值")
        raw = node["value"]
        operator_group = "array" if array else base
        if op not in FILTER_OPERATORS_BY_TYPE.get(
            operator_group, FILTER_OPERATORS_BY_TYPE["otherScalar"]
        ):
            raise DomainError("QUERY_OPERATOR_TYPE", "此操作符不适用于属性逻辑类型")
        if op == "in":
            if not isinstance(raw, list) or len(raw) > MAX_IN_VALUES:
                raise DomainError("QUERY_VALUE_TYPE", f"in 需要最多 {MAX_IN_VALUES} 项的同型列表")
            right = {comparison_key(literal(v, data_type)) for v in raw}
        elif op in {"contains", "startsWith"}:
            if raw is None:
                raise DomainError("QUERY_VALUE_TYPE", f"{op} 不接受 null 元素")
            right = comparison_key(literal(raw, {**data_type, "array": False}))
        else:
            right = comparison_key(literal(raw, data_type))

        def evaluate(obj: dict[str, Any]) -> bool:
            left = literal(obj[prop], data_type)
            if base == "string":
                left = comparison_key(left)
            if op == "eq":
                return bool(left == right)
            if op == "ne":
                return bool(left != right)
            if op == "in":
                return left in right
            if op == "contains":
                return left is not None and right in left
            if op == "startsWith":
                return left is not None and bool(left.startswith(right))
            if left is None or right is None:
                return False
            if op == "gt":
                return bool(left > right)
            if op == "gte":
                return bool(left >= right)
            if op == "lt":
                return bool(left < right)
            return bool(left <= right)

        return evaluate

    return (lambda obj: True) if value is None else compile_node(value, 1, properties, type_name, 0)


def sort_objects(
    rows: list[dict[str, Any]],
    sorts: Any,
    obj: dict[str, Any],
    *,
    prefetch: Callable[[list[dict[str, Any]], str], None] | None = None,
) -> list[dict[str, Any]]:
    props = {p["apiName"]: p for p in obj["properties"]}
    key = obj["primaryKey"]
    return sort_projected(
        rows,
        sorts,
        props,
        lambda row: row,
        lambda row: literal(row[key], props[key]["dataType"]),
        prefetch=prefetch,
    )


def sort_projected[T](
    rows: list[T],
    sorts: Any,
    props: dict[str, dict[str, Any]],
    values: Callable[[T], dict[str, Any]],
    identity: Callable[[T], Any],
    *,
    prefetch: Callable[[list[T], str], None] | None = None,
) -> list[T]:
    if not isinstance(sorts, list) or len(sorts) > MAX_SORT_FIELDS:
        raise DomainError("QUERY_OPERATOR_TYPE", f"排序最多 {MAX_SORT_FIELDS} 列")
    keys: list[tuple[str, str]] = []
    for item in sorts:
        if not isinstance(item, dict) or set(item) != {"property", "direction"}:
            raise DomainError("QUERY_OPERATOR_TYPE", "排序需要属性和方向")
        prop, direction = item["property"], item["direction"]
        if (
            not isinstance(prop, str)
            or prop not in props
            or not isinstance(direction, str)
            or direction not in {"asc", "desc"}
            or props[prop]["dataType"]["array"]
        ):
            raise DomainError("QUERY_OPERATOR_TYPE", "属性或方向不支持排序")
        if any(k == prop for k, _ in keys):
            raise DomainError("QUERY_OPERATOR_TYPE", "排序属性不能重复")
        keys.append((prop, direction))

    if prefetch and keys:
        # Later sort keys are only observed when all preceding keys compare equal.
        tied = [rows]
        for i, (prop, _) in enumerate(keys):
            needed = [r for group in tied for r in group]
            if not needed:
                break
            prefetch(needed, prop)
            if i + 1 < len(keys):
                next_ties: list[list[T]] = []
                for group in tied:
                    buckets: dict[Any, list[T]] = {}
                    for row in group:
                        value = literal(values(row)[prop], props[prop]["dataType"])
                        buckets.setdefault(value, []).append(row)
                    next_ties.extend(bucket for bucket in buckets.values() if len(bucket) > 1)
                tied = next_ties

    def order(a: Any, b: Any, direction: str = "asc") -> int:
        if a is None or b is None:
            return 0 if a is b else 1 if a is None else -1
        result = (a > b) - (a < b)
        return int(-result if direction == "desc" else result)

    def compare(left: T, right: T) -> int:
        a, b = values(left), values(right)
        for prop, direction in keys:
            dtype = props[prop]["dataType"]
            if result := order(literal(a[prop], dtype), literal(b[prop], dtype), direction):
                return result
        return order(identity(left), identity(right))

    return sorted(rows, key=cmp_to_key(compare))
