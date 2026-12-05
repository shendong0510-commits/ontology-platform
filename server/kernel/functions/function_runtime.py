"""用调用者当前的对象快照执行已锁定的函数实现。"""

from dataclasses import dataclass
from itertools import batched
from typing import TYPE_CHECKING, Any

from server.kernel.access.identity import Principal
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import normalize_identifier
from server.kernel.storage.read_limits import MAX_PAGE_SIZE

from .derived_properties import exact_implementation
from .function_definitions import (
    compile_release,
    function_visible,
    implementation_summary,
    object_parameters,
)
from .function_expression import Document, Evaluation, Node, check_deadline, checked, shape, wire
from .function_relations import FunctionRelationReads
from .function_rows import read_rows

if TYPE_CHECKING:
    from server.kernel.objects.object_reader import ObjectReader


@dataclass(frozen=True)
class FunctionPlan:
    name: str
    release: Document
    node: Node
    target: Document | None
    root_type: str


def plan_function(
    documents: dict[str, Document], principal: Principal, name: str, version: str
) -> FunctionPlan:
    scope = principal.scope
    if "functions:run" not in principal.operations or (
        scope is not None and name not in scope["functionSignatures"]
    ):
        raise DomainError("OPERATION_FORBIDDEN", "当前身份无权读取该函数计算值", 403)
    function = next(
        (
            d
            for d in documents.values()
            if d["kind"] == "functionSignature" and d["apiName"] == name
        ),
        None,
    )
    if function is None:
        raise DomainError("FUNCTION_REFERENCE_INVALID", "函数不存在", 404)
    if not function_visible(function, scope):
        raise DomainError("OPERATION_FORBIDDEN", "此函数所需对象或字段超出可读范围", 403)
    pin = (scope or {}).get("functionVersions", {}).get(name)
    if pin is not None and pin != version:
        raise DomainError("OPERATION_FORBIDDEN", "此范围仅可运行固定的函数版本", 403)
    release = exact_implementation(function, version)
    node = compile_release(release, documents)
    if node is None:
        raise DomainError("FUNCTION_REFERENCE_INVALID", "此签名尚未发布可运行的实现", 409)
    refs = object_parameters(release)
    root = (
        refs[0]["dataType"]["objectType"]
        if refs
        else next(n.value.start_type for n in node.args if n.op == "rows")
    )
    return FunctionPlan(name, release, node, refs[0] if refs else None, root)


def object_reference(plan: FunctionPlan, values: Document, obj: Document) -> Document:
    assert plan.target is not None
    ref = values.get(plan.target["apiName"])
    if (
        not isinstance(ref, dict)
        or set(ref) != {"objectType", "primaryKey"}
        or ref["objectType"] != obj["apiName"]
    ):
        raise DomainError("FUNCTION_TYPE_MISMATCH", "对象引用需含签名指定的类型及主键")
    pk = next(p for p in obj["properties"] if p["apiName"] == obj["primaryKey"])
    checked(ref["primaryKey"], shape(pk["dataType"]))
    return {**ref, "primaryKey": normalize_identifier(ref["primaryKey"])}


def _evaluation(
    read: "ObjectReader",
    plan: FunctionPlan,
    obj: Document,
    values: Document,
    row: Document,
    deadline: float,
) -> Evaluation:
    check_deadline(deadline)
    parameters = {p["apiName"]: p for p in plan.release["parameters"]}
    if values.keys() - parameters.keys():
        raise DomainError("FUNCTION_TYPE_MISMATCH", "输入包含签名以外的参数")
    ref = object_reference(plan, values, obj) if plan.target else None
    if ref is not None and ref["primaryKey"] != row.get(obj["primaryKey"]):
        raise DomainError("FUNCTION_REFERENCE_INVALID", "对象引用与读取的对象身份不一致", 409)
    for field, param in parameters.items():
        if param["dataType"]["base"] != "objectRef":
            checked(values.get(field), shape(param["dataType"]), not param["required"])
    name = obj["apiName"]
    reads = FunctionRelationReads(
        read, name, str(ref["primaryKey"]) if ref else "", deadline, read.derived.budget
    )
    evaluation = Evaluation(
        values,
        read.derived.logical_row(name, row),
        deadline,
        relations=reads,
        budget=read.derived.budget,
    )
    if plan.target:
        evaluation.inputs["parameters"][plan.target["apiName"]] = ref
    return evaluation


def _struct_result(read: "ObjectReader", result: Any, returns: Document) -> Any:
    rows = result if returns["array"] else [result]
    if not isinstance(rows, list):
        raise DomainError("FUNCTION_TYPE_MISMATCH", "结构化清单须返回数组")
    if len(rows) > 200:
        raise DomainError("FUNCTION_ROW_LIMIT_EXCEEDED", "结构化结果最多 200 行")
    fields = {f["apiName"]: f for f in returns["fields"]}
    ordered = []
    verified: set[tuple[str, str | int]] = set()
    virtual_keys: dict[str, set[str | int]] = {}
    for row in rows:
        if not isinstance(row, dict) or row.keys() != fields.keys():
            raise DomainError("FUNCTION_RESULT_FIELDS", "结果列与声明不一致")
        row = dict(row)
        for name, field in fields.items():
            value, dtype = row[name], field["dataType"]
            if dtype["base"] != "objectRef" or value is None:
                checked(value, shape(dtype), not field["required"])
                continue
            target = dtype["objectType"]
            if (
                not isinstance(value, dict)
                or set(value) != {"objectType", "primaryKey"}
                or value["objectType"] != target
            ):
                raise DomainError("FUNCTION_TYPE_MISMATCH", "结果对象引用的格式或类型错误")
            obj = read.object_type(target)
            key = value["primaryKey"]
            pk = next(p for p in obj["properties"] if p["apiName"] == obj["primaryKey"])
            checked(key, shape(pk["dataType"]))
            key = normalize_identifier(key)
            row[name] = {**value, "primaryKey": key}
            if (target, key) not in verified:
                view = read.view(target)
                if view.publication is None:
                    if target not in virtual_keys:
                        virtual_keys[target] = {row[obj["primaryKey"]] for row in view.rows}
                    exists = key in virtual_keys[target]
                else:
                    exists = read.row_for_key(view, key) is not None
                if not exists:
                    raise DomainError("FUNCTION_REFERENCE_INVALID", "结果引用的对象不存在", 409)
                verified.add((target, key))
        ordered.append({name: row[name] for name in fields})
    return ordered if returns["array"] else ordered[0]


def _result(
    read: "ObjectReader",
    evaluation: Evaluation,
    result: Any,
    returns: Document,
    implementation: Document,
) -> Document:
    if returns["base"] == "struct":
        result = _struct_result(read, result, returns)
    else:
        checked(result, shape(returns))
    check_deadline(evaluation.deadline)
    assert evaluation.relations is not None
    sources = {}
    if any(
        f["apiName"] == "sourceRecords"
        and f["dataType"]["base"] == "string"
        and f["dataType"]["array"]
        for f in returns.get("fields", [])
    ):
        row_sources = []
        for row in result if returns["array"] else [result]:
            vouchers = []
            for ref in row["sourceRecords"] or []:
                system, _, record_id = ref.partition(" | ")
                if system and record_id:
                    times = evaluation.relations.source_times.get(ref, {})
                    vouchers.append({"system": system, "recordId": record_id, **times})
            row_sources.append(vouchers)
        sources["rowSources"] = row_sources
    return {
        "result": result,
        **sources,
        "returns": returns,
        "inputs": evaluation.inputs,
        "relationReads": evaluation.relations.evidence,
        "implementation": implementation,
    }


def evaluate_batch_on_reader(
    read: "ObjectReader",
    plan: FunctionPlan,
    inputs: list[tuple[Document, Document]],
    deadline: float,
) -> list[Document | DomainError]:
    """Evaluate bound rows in order, on one snapshot and one shared read budget."""
    from server.kernel.functions.trusted_registry import resolve_trusted, run_trusted_batch

    if not inputs:
        return []
    node = plan.node
    try:
        check_deadline(deadline)
        obj = read.object_type(plan.root_type)
        trusted = resolve_trusted(plan.release) if node.op == "trusted" else None
    except DomainError as exc:
        return [exc for _ in inputs]
    implementation = implementation_summary(plan.name, plan.release)
    returns = plan.release["returns"]
    results: dict[int, Document | DomainError] = {}
    for group in batched(enumerate(inputs), MAX_PAGE_SIZE):
        pending: list[tuple[int, Evaluation, Document]] = []
        for index, (values, row) in group:
            try:
                with read.derived.evaluating(row):
                    evaluation = _evaluation(read, plan, obj, values, row, deadline)
                    if trusted is None:
                        value = wire(evaluation.run(node))
                        results[index] = _result(read, evaluation, value, returns, implementation)
                    else:
                        # Only declared inputs cross the worker boundary.
                        payload = {
                            alias: read_rows(alias, child, evaluation)
                            if child.op == "rows"
                            else wire(evaluation.run(child))
                            for alias, child in zip(node.value, node.args, strict=True)
                        }
                        pending.append((index, evaluation, payload))
            except DomainError as exc:
                results[index] = exc
        if trusted is None or not pending:
            continue
        try:
            output = run_trusted_batch(trusted, [payload for _, _, payload in pending], deadline)
        except DomainError as exc:
            results.update((index, exc) for index, _, _ in pending)
            continue
        for (index, evaluation, _), value in zip(pending, output, strict=True):
            if isinstance(value, DomainError):
                results[index] = value
                continue
            try:
                results[index] = _result(read, evaluation, value, returns, implementation)
            except DomainError as exc:
                results[index] = exc
    return [results[index] for index in range(len(inputs))]


def evaluate_on_reader(
    read: "ObjectReader", plan: FunctionPlan, values: Document, row: Document, deadline: float
) -> Document:
    result = evaluate_batch_on_reader(read, plan, [(values, row)], deadline)[0]
    if isinstance(result, DomainError):
        raise result
    return result
