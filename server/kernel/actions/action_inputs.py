"""定义行动参数和表单校验，供本体审阅和行动预览共用。"""

from typing import Annotated, Any, Literal, Never

from pydantic import Field, ValidationError

from server.kernel.ontology.models import StrictModel
from server.kernel.ontology.value_labels import ValueLabels, allowed_codes
from server.kernel.ontology.value_types import ValueContract, ValueContractError, compile_contract
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import normalize, normalize_identifier, pointer
from server.kernel.storage.values import BASES, typed_value

type Doc = dict[str, Any]
type Docs = dict[str, Doc]
Name = Annotated[str, Field(pattern=r"^[a-z][A-Za-z0-9]{0,99}$")]
TypeName = Annotated[str, Field(pattern=r"^[A-Z][A-Za-z0-9]{0,99}$")]


def invalid(code: str, path: str, message: str) -> Never:
    raise DomainError(code, message, details=[{"path": path, "message": message}])


class _Type(StrictModel):
    base: str
    array: bool
    objectType: TypeName | None = None


class _Literal(StrictModel):
    literal: Any


class _Parameter(StrictModel):
    apiName: Name
    displayName: str | None = Field(default=None, min_length=1, max_length=120)
    description: str = Field(default="", max_length=4000)
    dataType: _Type
    required: bool
    visibility: Literal["visible", "hidden"] = "visible"
    defaultValue: _Literal | None = None
    validation: Doc = Field(default_factory=dict)
    valueLabels: ValueLabels | None = None


def checked_parameter(param: Doc, path: str) -> None:
    try:
        _Parameter.model_validate(param)
    except ValidationError as exc:
        err = exc.errors(include_input=False, include_url=False)[0]
        invalid("ACTION_PARAMETER_INVALID", path + "/" + "/".join(map(str, err["loc"])), err["msg"])
    dt = param["dataType"]
    if dt["base"] == "objectRef":
        if dt["array"] or not dt.get("objectType") or param.get("validation"):
            invalid("ACTION_PARAMETER_INVALID", path, "对象引用须指定单一对象类型，由主键校验")
    elif dt["base"] not in BASES or "objectType" in dt:
        invalid("ACTION_PARAMETER_INVALID", path + "/dataType", "不支持的参数类型")


def checked_constraints(param: Doc, path: str) -> None:
    if param.get("validation"):
        try:
            _contract(param)
        except ValueContractError as exc:
            invalid("ACTION_PARAMETER_INVALID", path + "/validation", str(exc))
    if labels := param.get("valueLabels"):
        codes = allowed_codes(param.get("validation", {}).get("allowedValues", []))
        for code in sorted(labels.keys() - codes):
            invalid(
                "ACTION_PARAMETER_INVALID",
                path + "/valueLabels/" + pointer(code),
                "值标签代码不在参数枚举中",
            )


def _contract(param: Doc) -> ValueContract:
    return compile_contract(
        param["apiName"],
        {
            "valueVersion": "1.0.0",
            "baseType": param["dataType"]["base"],
            "constraints": param.get("validation", {}),
        },
    )


def param_value(param: Doc, value: Any, by_name: Docs, path: str) -> Any:
    dt = param["dataType"]
    try:
        if value is None:
            if param["required"]:
                raise ValueError("必填参数缺少值")
            return None
        if dt["base"] == "objectRef":
            if (
                not isinstance(value, dict)
                or set(value) != {"objectType", "primaryKey"}
                or value["objectType"] != dt["objectType"]
            ):
                raise ValueError("对象引用须提供匹配的 objectType 与类型化 primaryKey")
            obj = by_name.get(dt["objectType"])
            if not obj or obj["kind"] != "objectType":
                raise ValueError("引用对象类型不存在")
            pk = next((p for p in obj["properties"] if p["apiName"] == obj["primaryKey"]), None)
            if pk is None or value["primaryKey"] == "":
                raise ValueError("对象引用的主键无效")
            value = {**value, "primaryKey": normalize_identifier(value["primaryKey"])}
            typed_value(value["primaryKey"], pk["dataType"], nullable=False)
        else:
            if dt["base"] == "string":
                value = normalize(value, metadata_aliases=False, preserve_text=True)
            logical = typed_value(value, dt, nullable=False)
            if param.get("validation"):
                contract = _contract(param)
                for item in logical if dt["array"] else (logical,):
                    contract.check(item)
    except (ValueError, TypeError, OverflowError) as exc:
        invalid("ACTION_PARAMETER_INVALID", path, f"参数 {param['apiName']}：{exc}")
    return value


def bind_action_parameters(action: Doc, supplied: Doc, documents: Docs) -> Doc:
    by_name = {d["apiName"]: d for d in documents.values()}
    declared = {p["apiName"]: p for p in action["parameters"]}
    if not isinstance(supplied, dict) or supplied.keys() - declared.keys():
        invalid("ACTION_PARAMETER_INVALID", "/parameters", "参数必须为对象且只能包含已声明的参数")
    result = {}
    for name, param in declared.items():
        default = param.get("defaultValue") or {}
        raw = supplied.get(name, default.get("literal"))
        result[name] = param_value(param, raw, by_name, "/parameters/" + pointer(name))
    return result
