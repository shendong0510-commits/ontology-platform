"""校验行动定义，并为预览准备可索引的引用与编辑规则。"""

import operator
from collections.abc import Iterator
from datetime import datetime
from typing import TYPE_CHECKING, Annotated, Any, Literal

from pydantic import Field, ValidationError

from server.kernel.ontology.models import StrictModel
from server.kernel.ontology.value_types import ValueContracts
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import (
    comparison_key,
    identifier_property,
    normalize_identifier,
    pointer,
)
from server.kernel.storage.values import compatible, typed_value

from .action_function_rules import check_function_shape, validate_function_rule
from .action_inputs import (
    Doc,
    Docs,
    Name,
    checked_constraints,
    checked_parameter,
    invalid,
    param_value,
)
from .action_inputs import (
    bind_action_parameters as bind_action_parameters,
)
from .action_relation_rules import RELATION_RULES, relation_shape, validate_relation_rule

if TYPE_CHECKING:
    from server.kernel.access.identity import Principal

COMPARISONS = {
    "eq": operator.eq,
    "ne": operator.ne,
    "lt": operator.lt,
    "lte": operator.le,
    "gt": operator.gt,
    "gte": operator.ge,
}


class _ObjectRule(StrictModel):
    kind: str
    targetParameter: Name


class _Rule(_ObjectRule):
    set: dict[Name, Doc] = Field(min_length=1, max_length=200)


class _GeneratedKey(StrictModel):
    prefix: str = Field(min_length=1, max_length=64, pattern=r"^[\w-]+$")


class _CreateRule(_ObjectRule):
    generatedPrimaryKey: _GeneratedKey | None = None
    set: dict[Name, Doc] = Field(default_factory=dict, max_length=200)


class _Condition(StrictModel):
    op: Literal["eq", "ne", "lt", "lte", "gt", "gte"]
    left: Doc
    right: Doc
    failureMessage: Annotated[str, Field(min_length=1, max_length=500)]


class _Criteria(StrictModel):
    all: list[_Condition] = Field(max_length=100)


def _property_operand(expr: Doc) -> bool:
    ref = expr.get("objectProperty")
    return (
        set(expr) == {"objectProperty"}
        and isinstance(ref, dict)
        and set(ref) == {"parameter", "property"}
        and all(isinstance(field, str) and field for field in ref.values())
    )


def _shape(action: Doc) -> None:
    for i, p in enumerate(action["parameters"]):
        checked_parameter(p, f"/parameters/{i}")
    try:
        for i, rule in enumerate(action["rules"]):
            path = f"/rules/{i}"
            kind = rule.get("kind")
            if kind == "function":
                check_function_shape(action, rule, path)
                continue
            if isinstance(kind, str) and kind in RELATION_RULES:
                relation_shape(rule)
                continue
            if kind == "modifyObject":
                _Rule.model_validate(rule)
            elif kind == "createObject":
                _CreateRule.model_validate(rule)
            elif kind == "deleteObject":
                _ObjectRule.model_validate(rule)
            else:
                invalid("ACTION_RULE_UNSUPPORTED", path + "/kind", "不支持的行动规则种类")
            for name, expr in rule.get("set", {}).items():
                if not (
                    set(expr) == {"literal"}
                    or (set(expr) == {"parameter"} and isinstance(expr["parameter"], str))
                    or (set(expr) == {"context"} and expr["context"] in ("actorId", "submittedAt"))
                    or _property_operand(expr)
                ):
                    invalid(
                        "ACTION_RULE_UNSUPPORTED",
                        path + "/set/" + pointer(name),
                        "属性值须取自参数、常量、提交信息或对象属性",
                    )
        path = "/submissionCriteria"
        _Criteria.model_validate(action["submissionCriteria"])
        for i, condition in enumerate(action["submissionCriteria"]["all"]):
            for side in ("left", "right"):
                expr = condition[side]
                if set(expr) == {"literal"}:
                    continue
                if set(expr) == {"parameter"} and isinstance(expr["parameter"], str):
                    continue
                if set(expr) == {"context"} and expr["context"] in (
                    "role",
                    "actorId",
                    "asOf",
                    "submittedAt",
                ):
                    continue
                if _property_operand(expr):
                    continue
                invalid(
                    "ACTION_CONDITION_INVALID", f"{path}/all/{i}/{side}", "未知的提交条件操作数"
                )
    except ValidationError as exc:
        err = exc.errors(include_url=False, include_input=False)[0]
        field = path + "/" + "/".join(map(str, err["loc"]))
        code = "ACTION_RULE_INVALID" if path.startswith("/rules/") else "ACTION_CONDITION_INVALID"
        invalid(code, field, err["msg"])


def _property_refs(action: Doc) -> Iterator[tuple[str, str, str]]:
    for i, rule in enumerate(action["rules"]):
        if rule["kind"] == "function":
            yield f"/rules/{i}/property", rule["targetParameter"], rule["property"]
        for name, expr in rule.get("set", {}).items():
            path = f"/rules/{i}/set/{pointer(name)}"
            yield path, rule["targetParameter"], name
            if ref := expr.get("objectProperty"):
                yield path + "/objectProperty/property", ref["parameter"], ref["property"]
    for i, cond in enumerate(action["submissionCriteria"]["all"]):
        for side in ("left", "right"):
            if ref := cond[side].get("objectProperty"):
                yield (
                    f"/submissionCriteria/all/{i}/{side}/objectProperty/property",
                    ref["parameter"],
                    ref["property"],
                )


def action_object_fields(action: Doc) -> dict[str, set[str]]:
    result: dict[str, set[str]] = {
        p["apiName"]: set() for p in action["parameters"] if p["dataType"]["base"] == "objectRef"
    }
    for _, param, name in _property_refs(action):
        if param in result:
            result[param].add(name)
    return result


def action_visible(doc: Doc, scope: Doc | None) -> bool:
    if scope is None:
        return True
    if doc["apiName"] not in scope["actionTypes"]:
        return False
    for rule in doc["rules"]:
        if rule["kind"] in RELATION_RULES and rule["linkType"] not in scope["linkTypes"]:
            return False
        if rule["kind"] == "function" and rule["function"] not in scope["functionSignatures"]:
            return False
    fields = action_object_fields(doc)
    return all(
        p["dataType"]["objectType"] in scope["objectTypes"]
        and fields[p["apiName"]] <= set(scope["properties"].get(p["dataType"]["objectType"], []))
        for p in doc["parameters"]
        if p["apiName"] in fields
    )


def action_references(doc: Doc, by_name: Docs) -> list[Doc]:
    try:
        _shape(doc)
    except DomainError:
        return []  # Invalid candidates are identified by the definition rules.
    objects: Docs = {}
    refs = []

    def ref(
        path: str, name: str, kind: str, target: Doc | None, version: str | None = None
    ) -> None:
        refs.append(
            {
                "sourceRid": doc["rid"],
                "path": path,
                "name": name,
                "kind": kind,
                "targetRid": target["rid"] if target else None,
                "targetVersion": version,
                "resolved": target is not None,
            }
        )

    for i, p in enumerate(doc["parameters"]):
        dt = p["dataType"]
        if dt["base"] == "objectRef":
            obj = by_name.get(dt["objectType"])
            if obj is not None and obj["kind"] == "objectType":
                objects[p["apiName"]] = obj
            ref(
                f"/parameters/{i}/dataType/objectType",
                dt["objectType"],
                "objectType",
                objects.get(p["apiName"]),
            )
    for i, rule in enumerate(doc["rules"]):
        if rule["kind"] in RELATION_RULES:
            name = rule["linkType"]
            link = by_name.get(name)
            ref(
                f"/rules/{i}/linkType",
                name,
                "linkType",
                link if link and link["kind"] == "linkType" else None,
            )
        elif rule["kind"] == "function":
            name = rule["function"]
            fn = by_name.get(name)
            ref(
                f"/rules/{i}/function",
                name,
                "functionSignature",
                fn if fn and fn["kind"] == "functionSignature" else None,
                rule["implementationVersion"],
            )
    for path, param, name in _property_refs(doc):
        obj = objects.get(param, {})
        prop = next((p for p in obj.get("properties", []) if p["apiName"] == name), None)
        ref(path, name, "property", prop)
    return refs


class _Definition:
    def __init__(self, action: Doc, documents: Docs) -> None:
        self.doc = action
        self.params = {p["apiName"]: p for p in action["parameters"]}
        self.by_name = {d["apiName"]: d for d in documents.values()}
        self.contracts = ValueContracts(documents)

    def object_type(self, param: str, path: str) -> Doc:
        dt = self.params.get(param, {}).get("dataType", {})
        obj = self.by_name.get(dt.get("objectType"))
        if dt.get("base") != "objectRef" or not obj or obj["kind"] != "objectType":
            invalid("ACTION_REFERENCE_INVALID", path, "须引用已声明的对象参数及有效对象类型")
        return obj

    def prop(self, param: str, name: str, path: str) -> Doc:
        obj = self.object_type(param, path)
        prop: Doc | None = next((p for p in obj["properties"] if p["apiName"] == name), None)
        if prop is None:
            invalid("ACTION_REFERENCE_INVALID", path, f"{obj['apiName']} 没有属性 {name}")
        return prop

    def operand_type(self, expr: Doc, path: str) -> Doc | None:
        if "literal" in expr:
            return None
        if "context" in expr:
            base = "timestamp" if expr["context"] in {"asOf", "submittedAt"} else "string"
            return {"base": base, "array": False}
        if ref := expr.get("objectProperty"):
            dt: Doc = self.prop(ref["parameter"], ref["property"], path)["dataType"]
            return dt
        param = self.params.get(expr["parameter"])
        if param is None:
            invalid("ACTION_REFERENCE_INVALID", path, "引用的参数未声明")
        param_type: Doc = param["dataType"]
        return param_type

    def comparison_type(self, cond: Doc, path: str) -> Doc:
        left = self.operand_type(cond["left"], path + "/left")
        right = self.operand_type(cond["right"], path + "/right")
        if left and right and not (compatible(left, right) or compatible(right, left)):
            invalid("ACTION_CONDITION_INVALID", path, "提交条件两侧类型不兼容")
        dt = right if left is None or (right and right["base"] == "double") else left
        if dt is None:
            invalid(
                "ACTION_CONDITION_INVALID", path, "提交条件至少一侧须引用参数、属性或当前身份/时间"
            )
        if cond["op"] not in {"eq", "ne"} and (
            dt["base"] in {"objectRef", "boolean"} or dt["array"]
        ):
            invalid("ACTION_CONDITION_INVALID", path, "此操作数类型只支持相等或不等比较")
        for side in ("left", "right"):
            if "literal" in cond[side]:
                self.comparable(cond[side]["literal"], dt, path + "/" + side)
        return dt

    def comparable(self, value: Any, dt: Doc, path: str) -> Any:
        if dt["base"] == "objectRef":
            return param_value(
                {"apiName": "objectRef", "dataType": dt, "required": False},
                value,
                self.by_name,
                path,
            )
        try:
            logical = typed_value(value, dt)
            return comparison_key(logical) if dt["base"] == "string" else logical
        except (ValueError, TypeError, OverflowError) as exc:
            invalid("ACTION_CONDITION_INVALID", path, f"比较值不符合提交条件类型：{exc}")

    def check_value(self, prop: Doc, value: Any, path: str) -> Any:
        if identifier_property(prop["apiName"]):
            value = normalize_identifier(value)
        try:
            self.contracts.check(value, prop)
        except (ValueError, TypeError, OverflowError) as exc:
            invalid("ACTION_VALUE_INVALID", path, f"属性 {prop['apiName']} 的值不符合定义：{exc}")
        return value

    def validate(self) -> None:
        doc = self.doc
        params = doc["parameters"]
        order = doc.get("parameterOrder", [])
        if len(self.params) != len(params):
            invalid("ACTION_PARAMETER_INVALID", "/parameters", "参数 API 名重复")
        if order and (len(order) != len(params) or set(order) != self.params.keys()):
            invalid(
                "ACTION_PARAMETER_INVALID", "/parameterOrder", "参数顺序须恰好列出全部参数各一次"
            )
        for i, p in enumerate(params):
            path = f"/parameters/{i}"
            if p["dataType"]["base"] == "objectRef":
                self.object_type(p["apiName"], path + "/dataType/objectType")
            checked_constraints(p, path)
            if p.get("defaultValue") is not None:
                param_value(p, p["defaultValue"]["literal"], self.by_name, path + "/defaultValue")
        assigned = set()
        for i, rule in enumerate(doc["rules"]):
            path = f"/rules/{i}"
            if rule["kind"] in RELATION_RULES:
                validate_relation_rule(rule, path, self.params, self.by_name)
                continue
            target = rule["targetParameter"]
            obj = self.object_type(target, path + "/targetParameter")
            if rule.get("generatedPrimaryKey"):
                pk = self.prop(target, obj["primaryKey"], path)
                if pk["dataType"] != {"base": "string", "array": False}:
                    invalid("ACTION_RULE_INVALID", path, "平台生成的主键须为单个字符串")
                if self.params[target].get("defaultValue") is not None:
                    invalid("ACTION_RULE_INVALID", path, "平台生成的主键不能指定默认值")
            if not self.params[target]["required"] and not rule.get("generatedPrimaryKey"):
                invalid(
                    "ACTION_RULE_INVALID", path + "/targetParameter", "规则目标须为必填对象参数"
                )
            if rule["kind"] == "function":
                if self.prop(target, rule["property"], path + "/property").get("derived"):
                    invalid("ACTION_RULE_INVALID", path + "/property", "不能向派生属性赋值")
                if rule["property"] == obj["primaryKey"]:
                    invalid("ACTION_RULE_INVALID", path + "/property", "禁止修改主键")
                validate_function_rule(doc, rule, self.by_name, path)
            for name, expr in rule.get("set", {}).items():
                loc = path + "/set/" + pointer(name)
                prop = self.prop(target, name, loc)
                if prop.get("derived"):
                    invalid("ACTION_RULE_INVALID", loc, "不能向派生属性赋值")
                if name == obj["primaryKey"] or (target, name) in assigned:
                    invalid("ACTION_RULE_INVALID", loc, "禁止修改主键或对同一目标属性重复赋值")
                assigned.add((target, name))
                if "literal" in expr:
                    self.check_value(prop, expr["literal"], loc)
                else:
                    dt = self.operand_type(expr, loc)
                    if dt is None or not compatible(dt, prop["dataType"]):
                        invalid("ACTION_RULE_INVALID", loc, "参数类型不能赋给目标属性")
        for i, cond in enumerate(doc["submissionCriteria"]["all"]):
            self.comparison_type(cond, f"/submissionCriteria/all/{i}")


def action_findings(documents: Docs) -> list[Doc]:
    findings = []
    for doc in documents.values():
        if doc["kind"] == "actionType":
            try:
                _shape(doc)
                _Definition(doc, documents).validate()
            except DomainError as exc:
                findings.append(
                    {
                        "resourceRid": doc["rid"],
                        "path": exc.details[0]["path"],
                        "code": exc.code,
                        "message": exc.message,
                        "evidenceRefs": [],
                        "suggestedFix": "修改字段后重新校验",
                    }
                )
    return findings


def action_value(expr: Doc, values: Doc, objects: Docs, context: Doc) -> Any:
    if "literal" in expr:
        return expr["literal"]
    if "parameter" in expr:
        return values[expr["parameter"]]
    if "context" in expr:
        return context[expr["context"]]
    ref = expr["objectProperty"]
    return objects.get(ref["parameter"], {}).get(ref["property"])


def action_assignments(
    action: Doc, values: Doc, objects: Docs, context: Doc, documents: Docs
) -> list[tuple[str, str, Any]]:
    definition = _Definition(action, documents)
    result = []
    for i, rule in enumerate(action["rules"]):
        if rule["kind"] != "modifyObject":
            continue
        target = rule["targetParameter"]
        for name, expr in rule["set"].items():
            path = f"/rules/{i}/set/" + pointer(name)
            value = action_value(expr, values, objects, context)
            value = definition.check_value(definition.prop(target, name, path), value, path)
            result.append((target, name, value))
    return result


def evaluate_submission_criteria(
    action: Doc,
    values: Doc,
    objects: Docs,
    principal: "Principal",
    as_of: str | None,
    documents: Docs,
    submission: Doc,
) -> list[Doc]:
    definition = _Definition(action, documents)
    context = {
        **submission,
        "role": principal.role,
        "actorId": principal.actor_id,
        "asOf": datetime.fromisoformat(as_of)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
        if as_of is not None
        else None,
    }

    results = []
    for i, cond in enumerate(action["submissionCriteria"]["all"]):
        path = f"/submissionCriteria/all/{i}"
        dt = definition.comparison_type(cond, path)
        left, right = (
            definition.comparable(action_value(cond[s], values, objects, context), dt, path)
            for s in ("left", "right")
        )
        op = cond["op"]
        missing_time = as_of is None and any(
            cond[side].get("context") == "asOf" for side in ("left", "right")
        )
        passed = (
            not missing_time
            and (op in {"eq", "ne"} or (left is not None and right is not None))
            and COMPARISONS[op](left, right)
        )
        results.append(
            {"index": i, "passed": passed, "reason": None if passed else cond["failureMessage"]}
        )
    return results
