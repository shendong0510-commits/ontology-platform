"""编译并执行有类型和深度上限的函数表达式。"""

import operator
import time
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal, DecimalException, localcontext
from typing import TYPE_CHECKING, Any

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import comparison_key
from server.kernel.storage.values import BASES, typed_value

if TYPE_CHECKING:
    from .function_relations import FunctionRelationReads

type Document = dict[str, Any]
type Shape = tuple[str, bool]
BOOLEAN: Shape = ("boolean", False)
MAX_NODES = 255
MAX_DEPTH = 16
MAX_STEPS = 128
TIMEOUT_SECONDS = 2.0
ARITHMETIC = {
    "add": operator.add,
    "sub": operator.sub,
    "mul": operator.mul,
    "div": operator.truediv,
}
COMPARISONS = {
    "eq": operator.eq,
    "ne": operator.ne,
    "lt": operator.lt,
    "lte": operator.le,
    "gt": operator.gt,
    "gte": operator.ge,
}


def shape(dt: Document) -> Shape:
    return dt["base"], dt["array"]


def check_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise DomainError("FUNCTION_TIMEOUT", "函数读取或计算超过时间预算", 408)


def checked(value: Any, kind: Shape, nullable: bool = False) -> Any:
    if kind[0] == "decimal":
        values = value if kind[1] and isinstance(value, list) else (value,)
        if any(isinstance(v, str) and len(v) > 128 for v in values):
            raise DomainError("FUNCTION_BUDGET_EXCEEDED", "十进制输入最多 128 个字符")
    try:
        return typed_value(value, {"base": kind[0], "array": kind[1]}, nullable=nullable)
    except (TypeError, ValueError, OverflowError) as exc:
        raise DomainError("FUNCTION_TYPE_MISMATCH", "函数值与声明类型不一致") from exc


def wire(value: Any) -> Any:
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, tuple):
        return [wire(item) for item in value]
    return value


@dataclass(frozen=True)
class Node:
    op: str
    kind: Shape
    value: Any = None
    args: tuple["Node", ...] = ()


def common_type(left: Shape, right: Shape) -> Shape:
    if left == right:
        return left
    if not left[1] and not right[1] and {left[0], right[0]} == {"integer", "double"}:
        return ("double", False)
    raise DomainError("FUNCTION_TYPE_MISMATCH", "两个操作数的类型不兼容")


def compile_expression(
    expression: Any,
    params: dict[str, Shape],
    props: dict[str, Shape],
    *,
    documents: dict[str, Document] | None = None,
    root_type: str = "",
) -> Node:
    count = 0

    def compile_node(raw: Any, depth: int) -> Node:
        nonlocal count
        count += 1
        if count > MAX_NODES or depth > MAX_DEPTH:
            raise DomainError("FUNCTION_BUDGET_EXCEEDED", "表达式超过节点数或嵌套深度上限")
        if not isinstance(raw, dict) or not isinstance(op := raw.get("op"), str):
            raise DomainError("FUNCTION_EXPRESSION_INVALID", "表达式节点需要 op")
        if op == "relationAggregate":
            from .function_relations import compile_relation

            if not documents or not root_type:
                raise DomainError(
                    "FUNCTION_REFERENCE_INVALID", "关系计算需要已声明的起点和链接", 409
                )
            args: tuple[Node, ...] = ()
            if "filter" in raw:
                condition = raw["filter"]
                value = condition.get("value") if isinstance(condition, dict) else None
                if not isinstance(value, dict) or value.get("op") not in (
                    "literal",
                    "parameter",
                    "property",
                ):
                    raise DomainError(
                        "FUNCTION_EXPRESSION_INVALID", "筛选值只能读取常量、根对象属性或参数"
                    )
                args = (compile_node(value, depth + 1),)
            plan = compile_relation(raw, documents, root_type, args[0].kind if args else None)
            return Node(op, (plan.metric.data_type, False), plan, args)
        if op in {"property", "parameter"}:
            if set(raw) != {"op", "name"} or not isinstance(name := raw["name"], str):
                raise DomainError("FUNCTION_EXPRESSION_INVALID", "属性或参数节点需要名称")
            fields = props if op == "property" else params
            if name not in fields:
                raise DomainError("FUNCTION_REFERENCE_INVALID", "引用的属性或标量参数不存在", 409)
            return Node(op, fields[name], name)
        if op == "literal":
            base = raw.get("base")
            if (
                set(raw) != {"op", "base", "value"}
                or not isinstance(base, str)
                or base not in BASES
            ):
                raise DomainError("FUNCTION_EXPRESSION_INVALID", "常量需要基础类型与值")
            return Node(op, (base, False), checked(raw["value"], (base, False)))
        if op not in ARITHMETIC and op not in COMPARISONS and op != "if":
            raise DomainError("FUNCTION_EXPRESSION_INVALID", "不支持的表达式操作符")
        if (
            set(raw) != {"op", "args"}
            or not isinstance(raw["args"], list)
            or len(raw["args"]) != (3 if op == "if" else 2)
        ):
            raise DomainError("FUNCTION_EXPRESSION_INVALID", "操作数个数或节点字段无效")
        args = tuple(compile_node(child, depth + 1) for child in raw["args"])
        if op == "if":
            if args[0].kind != BOOLEAN:
                raise DomainError("FUNCTION_TYPE_MISMATCH", "条件必须返回布尔值")
            return Node(op, common_type(args[1].kind, args[2].kind), args=args)
        kind = common_type(args[0].kind, args[1].kind)
        if op in COMPARISONS:
            if op not in {"eq", "ne"} and (kind[1] or kind == BOOLEAN):
                raise DomainError("FUNCTION_TYPE_MISMATCH", "此类型不支持顺序比较")
            return Node(op, BOOLEAN, args=args)
        if kind[1] or kind[0] not in {"integer", "decimal", "double"}:
            raise DomainError("FUNCTION_TYPE_MISMATCH", "算术操作需要数值标量")
        if op == "div" and kind[0] == "integer":
            kind = ("double", False)
        return Node(op, kind, args=args)

    return compile_node(expression, 1)


@dataclass
class FunctionBudget:
    steps: int = 0
    related_objects: int = 0
    pairs: int = 0
    rows: int = 0


@dataclass
class Evaluation:
    parameters: Document
    properties: Document
    deadline: float
    inputs: dict[str, Document] = field(
        default_factory=lambda: {"parameters": {}, "properties": {}}
    )
    relations: "FunctionRelationReads | None" = None
    budget: FunctionBudget = field(default_factory=FunctionBudget)

    def run(self, node: Node) -> Any:
        check_deadline(self.deadline)
        self.budget.steps += 1
        if self.budget.steps > MAX_STEPS:
            raise DomainError("FUNCTION_BUDGET_EXCEEDED", "本次读取累计执行超过表达式节点预算")
        if node.op == "literal":
            return node.value
        if node.op == "relationAggregate":
            if self.relations is None:
                raise DomainError("FUNCTION_REFERENCE_INVALID", "缺少函数关系读取上下文", 409)
            value = wire(self.run(node.args[0])) if node.args else None
            return checked(self.relations.aggregate(node.value, value), node.kind)
        if node.op in {"property", "parameter"}:
            group = "properties" if node.op == "property" else "parameters"
            value = getattr(self, group).get(node.value)
            self.inputs[group][node.value] = value
            return checked(value, node.kind, nullable=True)
        if node.op == "if":
            condition = self.run(node.args[0])
            if type(condition) is not bool:
                raise DomainError("FUNCTION_TYPE_MISMATCH", "条件的实际值必须为布尔值")
            return self.run(node.args[1 if condition else 2])
        left, right = (self.run(arg) for arg in node.args)
        if node.op in COMPARISONS and node.args[0].kind[0] == "string":
            left, right = comparison_key(left), comparison_key(right)
        if node.op == "eq":
            return left == right
        if node.op == "ne":
            return left != right
        if left is None or right is None:
            raise DomainError("FUNCTION_TYPE_MISMATCH", "算术或顺序比较的输入不能为空")
        if node.op in COMPARISONS:
            return COMPARISONS[node.op](left, right)
        if node.op == "div" and right == 0:
            raise DomainError("FUNCTION_DIVISION_BY_ZERO", "除数不能为零")
        try:
            with localcontext() as context:
                context.prec = 34
                result = ARITHMETIC[node.op](left, right)
            return checked(wire(result), node.kind)
        except (ArithmeticError, DecimalException) as exc:
            raise DomainError("FUNCTION_TYPE_MISMATCH", "计算结果超出支持的数值范围") from exc
