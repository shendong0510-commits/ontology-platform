"""绑定行动选定的函数版本，将有类型的结果用于编辑。"""

import sqlite3
import time
from typing import TYPE_CHECKING, Annotated, Any, Literal

from pydantic import Field

from server.kernel.functions.function_definitions import function_releases
from server.kernel.functions.function_expression import TIMEOUT_SECONDS
from server.kernel.ontology.models import StrictModel
from server.kernel.ontology.value_types import VERSION_PATTERN, ValueContracts
from server.kernel.storage.values import compatible

from .action_inputs import Doc, Docs, Name, TypeName, invalid

if TYPE_CHECKING:
    from server.kernel.access.identity import Principal
    from server.kernel.functions.function_service import FunctionService
    from server.kernel.objects.object_reader import ObjectReader


class _BooleanValues(StrictModel):
    onTrue: Any
    onFalse: Any


class _FunctionRule(StrictModel):
    kind: Literal["function"]
    function: TypeName
    implementationVersion: Annotated[str, Field(pattern=f"^{VERSION_PATTERN}$")]
    arguments: dict[Name, Name] = Field(min_length=1, max_length=200)
    targetParameter: Name
    property: Name
    booleanValues: _BooleanValues | None = None


def check_function_shape(action: Doc, rule: Doc, path: str) -> None:
    _FunctionRule.model_validate(rule)
    if len(action["rules"]) != 1:
        invalid("ACTION_RULE_INVALID", path, "函数行动须使用唯一的函数规则")


def validate_function_rule(action: Doc, rule: Doc, by_name: Docs, path: str) -> None:
    function = by_name.get(rule["function"])
    if function is None or function["kind"] != "functionSignature":
        invalid("ACTION_REFERENCE_INVALID", path + "/function", "引用的函数签名不存在")
    release = next(
        (
            r
            for r in function_releases(function)
            if r.get("implementationVersion") == rule["implementationVersion"]
        ),
        None,
    )
    if release is None:
        invalid("ACTION_REFERENCE_INVALID", path + "/implementationVersion", "函数实现版本未发布")
    if release["returns"]["base"] == "struct":
        invalid("FUNCTION_STRUCT_UNSUPPORTED", path + "/function", "函数行动不能绑定结构化结果")
    params = {p["apiName"]: p for p in action["parameters"]}
    formal = {p["apiName"]: p for p in release["parameters"]}
    arguments = rule["arguments"]
    if arguments.keys() - formal.keys() or any(
        p["required"] and name not in arguments for name, p in formal.items()
    ):
        invalid("ACTION_RULE_INVALID", path + "/arguments", "请按函数签名绑定所有必填输入")
    for name, source in arguments.items():
        param = params.get(source)
        expected = formal[name]
        if (
            param is None
            or not compatible(param["dataType"], expected["dataType"])
            or (expected["required"] and not param["required"])
        ):
            invalid("ACTION_RULE_INVALID", f"{path}/arguments/{name}", "行动参数与函数输入不兼容")

    obj_name = params.get(rule["targetParameter"], {}).get("dataType", {}).get("objectType")
    obj = by_name.get(obj_name, {})
    prop = next((p for p in obj.get("properties", []) if p["apiName"] == rule["property"]), None)
    if prop is None:
        invalid("ACTION_REFERENCE_INVALID", path + "/property", "目标属性不存在")
    mapping = rule.get("booleanValues")
    if mapping is None:
        if not compatible(release["returns"], prop["dataType"]):
            invalid("ACTION_RULE_INVALID", path + "/property", "函数结果不能赋给目标属性")
        return
    if release["returns"] != {"base": "boolean", "array": False}:
        invalid("ACTION_RULE_INVALID", path + "/booleanValues", "布尔映射需要单一布尔返回值")
    contracts = ValueContracts(by_name)
    for key, value in mapping.items():
        try:
            contracts.check(value, prop)
        except (ValueError, TypeError, OverflowError) as exc:
            invalid("ACTION_VALUE_INVALID", f"{path}/booleanValues/{key}", str(exc))


def evaluate_function_rule(
    service: "FunctionService",
    db: sqlite3.Connection,
    actor: "Principal",
    rule: Doc,
    values: Doc,
    documents: Docs,
) -> tuple["ObjectReader", tuple[str, str, Any], Doc]:
    parameters = {name: values[source] for name, source in rule["arguments"].items()}
    reader, run = service.evaluate_function(
        db,
        actor,
        rule["function"],
        {"implementationVersion": rule["implementationVersion"], "parameters": parameters},
        documents,
        time.monotonic() + TIMEOUT_SECONDS,
    )
    function = reader.by_name[rule["function"]]
    result = run["result"]
    value = result
    if mapping := rule.get("booleanValues"):
        value = mapping["onTrue" if result else "onFalse"]
    evidence = {
        "implementation": run["implementation"],
        "functionDefinitionVersion": function["version"],
        "activeImplementationVersion": function.get("implementationVersion"),
        "parameters": parameters,
        "inputs": run["inputs"],
        "relationReads": [
            {k: v for k, v in item.items() if k != "sourceState"} for item in run["relationReads"]
        ],
        "dependencyFingerprint": reader.context["dependencyFingerprint"],
        "result": result,
        "returns": run["returns"],
    }
    return reader, (rule["targetParameter"], rule["property"], value), evidence
