"""定义派生属性及它对精确函数版本和字段的依赖。"""

from collections.abc import Iterator
from graphlib import CycleError, TopologicalSorter
from typing import Any

from server.kernel.binding.column_sources import mapped_fields
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import pointer

from .function_definitions import function_references, function_releases, uses_rows
from .function_expression import checked, shape

type Doc = dict[str, Any]
type Field = tuple[str, str]


def exact_implementation(function: Doc | None, version: str) -> Doc:
    if function is not None and function["kind"] == "functionSignature":
        for release in function_releases(function):
            if release.get("implementationVersion") == version:
                return release
    raise DomainError("FUNCTION_REFERENCE_INVALID", "找不到已发布的精确函数实现", 404)


def property_inputs(config: Doc) -> Iterator[tuple[str, str]]:
    for parameter, binding in config["inputs"].items():
        if "property" in binding:
            yield parameter, binding["property"]


def derived_findings(documents: dict[str, Doc]) -> Iterator[tuple[str, str, str]]:
    by_name = {d["apiName"]: d for d in documents.values()}
    graph: dict[Field, set[Field]] = {}
    locations: dict[Field, tuple[str, str]] = {}
    for obj in documents.values():
        if obj["kind"] != "objectType" or not any(p.get("derived") for p in obj["properties"]):
            continue
        name = obj["apiName"]
        props = {p["apiName"]: p for p in obj["properties"]}
        mapped = {
            key
            for binding in documents.values()
            if binding["kind"] == "binding"
            and binding["bindingKind"] == "object"
            and binding["target"] == name
            for key in mapped_fields(binding)
        }
        for field, prop in props.items():
            if not (config := prop.get("derived")):
                continue
            loc = (obj["rid"], "/properties/" + pointer(prop["rid"]) + "/derived")
            locations[name, field] = loc
            try:
                if field in {obj["primaryKey"], obj["titleProperty"]} or field in mapped:
                    raise DomainError(
                        "DERIVED_SOURCE_CONFLICT", "主键、挂接标题和来源映射不可使用派生属性"
                    )
                release = exact_implementation(
                    by_name.get(config["function"]), config["implementationVersion"]
                )
                if release["returns"]["base"] == "struct":
                    raise DomainError("FUNCTION_STRUCT_UNSUPPORTED", "派生属性不能绑定结构化结果")
                if uses_rows(release):
                    raise DomainError(
                        "FUNCTION_ROWS_DERIVED_UNSUPPORTED", "逐行派生属性不能绑定取行函数"
                    )
                if shape(release["returns"]) != shape(prop["dataType"]):
                    raise DomainError("FUNCTION_TYPE_MISMATCH", "函数返回类型与派生属性不一致")
                params = {p["apiName"]: p for p in release["parameters"]}
                inputs = config["inputs"]
                if inputs.keys() - params.keys() or any(
                    p["required"] and k not in inputs for k, p in params.items()
                ):
                    raise DomainError(
                        "FUNCTION_TYPE_MISMATCH", "输入绑定缺少必填参数或包含未知参数"
                    )
                for param, binding in inputs.items():
                    dtype = params[param]["dataType"]
                    if dtype["base"] == "objectRef":
                        if binding != {"object": True} or dtype.get("objectType") != name:
                            raise DomainError(
                                "FUNCTION_TYPE_MISMATCH", "对象参数须绑定当前对象且类型相同"
                            )
                    elif "literal" in binding:
                        checked(binding["literal"], shape(dtype), not params[param]["required"])
                    elif "property" not in binding or binding["property"] not in props:
                        raise DomainError(
                            "FUNCTION_REFERENCE_INVALID", "输入绑定引用的本对象属性不存在"
                        )
                    elif shape(props[binding["property"]]["dataType"]) != shape(dtype):
                        raise DomainError("FUNCTION_TYPE_MISMATCH", "输入属性与函数参数的类型不符")
                graph[name, field] = {
                    (owner, dep)
                    for _, kind, dep, owner in function_references(release)
                    if kind == "property" and owner is not None
                } | {(name, dep) for _, dep in property_inputs(config)}
            except DomainError as exc:
                yield *loc, f"{exc.code}：{exc.message}"
    try:
        TopologicalSorter(graph).prepare()
    except CycleError as exc:
        cycle = exc.args[1]
        rid, path = locations[cycle[0]]
        yield rid, path, "DERIVED_CYCLE：派生属性循环：" + " → ".join(f"{n}.{f}" for n, f in cycle)
