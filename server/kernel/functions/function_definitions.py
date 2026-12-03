"""管理函数签名和实现的精确版本及其引用。"""

import re
from collections.abc import Iterable, Iterator
from typing import Any

from server.kernel.ontology.value_types import VERSION_PATTERN
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint, pointer
from server.kernel.storage.values import BASES

from .function_expression import MAX_DEPTH, Document, Node, common_type, compile_expression, shape
from .function_rows import compile_rows

FIELDS = (
    "signatureVersion",
    "parameters",
    "returns",
    "implementationState",
    "implementationVersion",
    "expression",
    "trustedImplementation",
)


def exact_release(document: Document) -> Document:
    return {key: document[key] for key in FIELDS if document.get(key) is not None}


def signature_contract(parameters: list[Document], returns: Document) -> Document:
    def strip_labels(field: Document) -> Document:
        return {key: value for key, value in field.items() if key != "valueLabels"}

    if returns["base"] == "struct":
        returns = {**returns, "fields": [strip_labels(field) for field in returns["fields"]]}
    return {"parameters": [strip_labels(param) for param in parameters], "returns": returns}


def exact_contract(document: Document) -> Document:
    release = exact_release(document)
    return {**release, **signature_contract(release["parameters"], release["returns"])}


def function_releases(document: Document) -> list[Document]:
    return [exact_release(document), *document.get("releases", [])]


def release_key(release: Document) -> tuple[str, str]:
    if release["implementationState"] == "registeredOnly":
        return ("signature", release["signatureVersion"])
    return ("implementation", release.get("implementationVersion") or "")


def implementation_summary(name: str, release: Document) -> Document:
    summary = {
        "apiName": name,
        "signatureVersion": release["signatureVersion"],
        "implementationVersion": release["implementationVersion"],
        "digest": fingerprint(exact_contract(release), metadata_aliases=False),
    }
    if release["implementationState"] == "trusted":
        ref = release["trustedImplementation"]
        summary.update(trustedImplementation={"id": ref["id"], "digest": ref["digest"]})
    return summary


def object_parameters(release: Document) -> list[Document]:
    return [p for p in release["parameters"] if p["dataType"]["base"] == "objectRef"]


def uses_rows(release: Document) -> bool:
    inputs = (release.get("trustedImplementation") or {}).get("inputs", {})
    return any(isinstance(v, dict) and v.get("op") == "rows" for v in inputs.values())


def compile_release(release: Document, documents: dict[str, Document]) -> Node | None:
    objects = {d["apiName"]: d for d in documents.values() if d["kind"] == "objectType"}
    if not re.fullmatch(VERSION_PATTERN, release["signatureVersion"]):
        raise DomainError("FUNCTION_VERSION_INVALID", "签名版本必须是精确版本，如 1.0.0")
    returns_type = release["returns"]
    if returns_type["base"] == "struct":
        if release["implementationState"] != "trusted":
            raise DomainError("FUNCTION_STRUCT_UNSUPPORTED", "结构化结果仅用于可信函数")
        fields = returns_type.get("fields", [])
        if not 1 <= len(fields) <= 32 or len({f["apiName"] for f in fields}) != len(fields):
            raise DomainError("FUNCTION_TYPE_MISMATCH", "结果须声明 1–32 个不同名称的字段")
        for field in fields:
            dtype = field["dataType"]
            if dtype["base"] == "objectRef":
                if dtype["array"] or dtype.get("objectType") not in objects:
                    raise DomainError("FUNCTION_REFERENCE_INVALID", "结果字段须引用有效的单个类型")
            elif dtype["base"] not in BASES or dtype.get("objectType") is not None:
                raise DomainError("FUNCTION_TYPE_MISMATCH", "结果字段类型无效")
    elif returns_type["base"] not in BASES:
        raise DomainError("FUNCTION_TYPE_MISMATCH", "不支持此返回类型")
    params = release["parameters"]
    if len({p["apiName"] for p in params}) != len(params):
        raise DomainError("FUNCTION_TYPE_MISMATCH", "函数参数名不可重复")
    refs = object_parameters(release)
    for param in params:
        dt = param["dataType"]
        if dt["base"] == "objectRef":
            if dt.get("objectType") not in objects:
                raise DomainError("FUNCTION_REFERENCE_INVALID", "参数引用的对象类型不存在", 409)
        elif dt["base"] not in BASES or dt.get("objectType") is not None:
            raise DomainError("FUNCTION_TYPE_MISMATCH", "参数的基础类型或对象约束无效")
    state = release["implementationState"]
    if state != "trusted" and release.get("trustedImplementation") is not None:
        raise DomainError("FUNCTION_VERSION_INVALID", "仅可信实现可引用本机代码包")
    if state == "registeredOnly":
        if (
            release.get("expression") is not None
            or release.get("implementationVersion") is not None
        ):
            raise DomainError("FUNCTION_VERSION_INVALID", "仅登记签名时不能指定表达式或实现版本")
        return None
    if not re.fullmatch(VERSION_PATTERN, release.get("implementationVersion") or ""):
        raise DomainError("FUNCTION_VERSION_INVALID", "实现版本必须是精确版本，如 1.0.0")
    if (
        len(refs) > 1
        or (not refs and not uses_rows(release))
        or (refs and (refs[0]["dataType"]["array"] or not refs[0]["required"]))
    ):
        raise DomainError("FUNCTION_TYPE_MISMATCH", "实现需要且仅接受一个必填的单对象参数")
    root = refs[0]["dataType"]["objectType"] if refs else ""
    scalar_params = {
        p["apiName"]: shape(p["dataType"]) for p in params if p["dataType"]["base"] != "objectRef"
    }
    properties = {
        p["apiName"]: shape(p["dataType"]) for p in objects.get(root, {}).get("properties", [])
    }

    def compile_node(expression: Any) -> Node:
        return compile_expression(
            expression, scalar_params, properties, documents=documents, root_type=root
        )

    returns = shape(release["returns"])
    if state == "trusted":
        if release.get("expression") is not None or not release.get("trustedImplementation"):
            raise DomainError("FUNCTION_VERSION_INVALID", "可信实现需要唯一的本机登记引用")
        manifest = release["trustedImplementation"].get("inputs")
        if manifest is None:
            raise DomainError("FUNCTION_VERSION_INVALID", "可信实现缺少经过核对的读取声明")
        children = tuple(
            compile_rows(value, documents, refs[0] if refs else None, scalar_params)
            if isinstance(value, dict) and value.get("op") == "rows"
            else compile_node(value)
            for value in manifest.values()
        )
        return Node("trusted", returns, tuple(manifest), children)
    node = compile_node(release.get("expression"))
    if common_type(node.kind, returns) != returns:
        raise DomainError("FUNCTION_TYPE_MISMATCH", "表达式结果与声明的返回类型不兼容")
    return node


type FunctionRef = tuple[str, str, str, str | None]


def function_references(doc: Document) -> Iterator[FunctionRef]:
    def references(node: Any, path: str, root: str, depth: int) -> Iterator[FunctionRef]:
        if not isinstance(node, dict) or depth > MAX_DEPTH:
            return
        if node.get("op") == "property" and isinstance(node.get("name"), str):
            yield path + "/name", "property", node["name"], root
        if node.get("op") in ("relationAggregate", "rows"):
            target = root
            start = node.get("start")
            if isinstance(start, dict) and isinstance(start.get("objectType"), str):
                target = start["objectType"]
                yield path + "/start/objectType", "objectType", target, None
            steps = node.get("path")
            if not isinstance(steps, list):
                return
            for i, step in enumerate(steps):
                if not isinstance(step, dict):
                    return
                if isinstance(link := step.get("linkType"), str):
                    yield f"{path}/path/{i}/linkType", "linkType", link, None
                if not isinstance(next_target := step.get("targetType"), str):
                    return
                target = next_target
                yield f"{path}/path/{i}/targetType", "objectType", target, None
            if node["op"] == "rows":
                fields = node.get("fields")
                for i, name in enumerate(fields if isinstance(fields, list) else []):
                    if isinstance(name, str):
                        yield f"{path}/fields/{i}", "property", name, target
                for group in ("filters", "sort"):
                    members = node.get(group)
                    for i, item in enumerate(members if isinstance(members, list) else []):
                        if isinstance(item, dict) and isinstance(item.get("property"), str):
                            yield (
                                f"{path}/{group}/{i}/property",
                                "property",
                                item["property"],
                                target,
                            )
                return
            for key in ("metric", "filter"):
                field = node.get(key)
                if isinstance(field, dict) and isinstance(prop := field.get("property"), str):
                    yield f"{path}/{key}/property", "property", prop, target
            condition = node.get("filter")
            if isinstance(condition, dict):
                yield from references(
                    condition.get("value"), path + "/filter/value", root, depth + 1
                )
        args = node.get("args")
        if isinstance(args, list):
            for index, child in enumerate(args[:3]):
                yield from references(child, f"{path}/args/{index}", root, depth + 1)

    for index, release in enumerate(function_releases(doc)):
        prefix = "" if not index else f"/releases/{index - 1}"
        for pos, field in enumerate(release["returns"].get("fields", [])):
            dtype = field["dataType"]
            if dtype["base"] == "objectRef" and isinstance(name := dtype.get("objectType"), str):
                yield f"{prefix}/returns/fields/{pos}/dataType/objectType", "objectType", name, None
        targets = []
        for pos, param in enumerate(release["parameters"]):
            dt = param["dataType"]
            if dt["base"] == "objectRef" and isinstance(name := dt.get("objectType"), str):
                yield f"{prefix}/parameters/{pos}/dataType/objectType", "objectType", name, None
                targets.append(name)
        if len(targets) == 1:
            yield from references(release.get("expression"), prefix + "/expression", targets[0], 1)
        trusted = release.get("trustedImplementation") or {}
        for alias, node in (trusted.get("inputs") or {}).items():
            path = f"{prefix}/trustedImplementation/inputs/{pointer(alias)}"
            yield from references(node, path, targets[0] if len(targets) == 1 else "", 1)


def backing_links_visible(doc: Document, scope: Document, links: dict[str, Document]) -> bool:
    # 取行要读取复合链接的中间对象和两条实际链接，三者都必须已授权。
    pending = [
        hop["linkType"]
        for release in function_releases(doc)
        for value in (release.get("trustedImplementation") or {}).get("inputs", {}).values()
        if value.get("op") == "rows"
        for hop in value["path"]
    ]
    seen = set()
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        if name not in scope["linkTypes"]:
            return False
        if backing := links.get(name, {}).get("objectBacking"):
            if backing["objectType"] not in scope["objectTypes"]:
                return False
            pending.extend((backing["sourceLink"], backing["targetLink"]))
    return True


def function_visible(doc: Document, scope: Document | None) -> bool:
    if scope is None:
        return True
    if doc["apiName"] not in scope["functionSignatures"]:
        return False
    for _, kind, name, owner in function_references(doc):
        if kind == "property":
            if name not in scope["properties"].get(owner, []):
                return False
        elif name not in scope["linkTypes" if kind == "linkType" else "objectTypes"]:
            return False
    return True


def trusted_dependencies(documents: Iterable[Document]) -> dict[str, dict[str, str | None]]:
    from server.kernel.functions.trusted_registry import get_trusted_digest

    result: dict[str, dict[str, str | None]] = {}
    for doc in documents:
        if doc["kind"] != "functionSignature":
            continue
        for release in function_releases(doc):
            ref = release.get("trustedImplementation")
            if ref and (version := release.get("implementationVersion")):
                versions = result.setdefault(ref["id"], {})
                if version not in versions:
                    versions[version] = get_trusted_digest(ref["id"], version)
    return result


def _bind_trusted_inputs(release: Document, prior: Document | None) -> None:
    from server.kernel.functions.trusted_registry import resolve_trusted

    ref = release.get("trustedImplementation")
    if release["implementationState"] != "trusted" or not ref:
        return
    old = prior.get("trustedImplementation") if prior else None
    if old and (old["id"], old["digest"]) == (ref["id"], ref["digest"]):
        # Immutable contracts keep their reviewed read set even after a package is retired.
        manifest = old["inputs"]
    else:
        manifest = resolve_trusted(release).inputs
    if ref.get("inputs", manifest) != manifest:
        raise DomainError("FUNCTION_IMPLEMENTATION_CHANGED", "读取声明与登记包不符", 409)
    ref["inputs"] = manifest


def prepare_function_releases(
    base: dict[str, Document], documents: dict[str, Document]
) -> list[tuple[str, str, str]]:
    issues: list[tuple[str, str, str]] = []
    for rid, old in base.items():
        if old["kind"] == "functionSignature" and rid not in documents:
            issues.append((rid, "/", "已发布函数需保留精确版本，可通过改动单弃用"))
    for rid, doc in documents.items():
        if doc["kind"] != "functionSignature":
            continue
        versions: dict[tuple[str, str], Document] = {}
        signatures: dict[str, str] = {}
        prior = base.get(rid)
        current = function_releases(doc)
        previous = function_releases(prior) if prior and prior["kind"] == doc["kind"] else []
        previous_by_key = {release_key(r): r for r in previous}
        if previous and prior and prior["apiName"] != doc["apiName"]:
            issues.append((rid, "/apiName", "已发布函数的 API 名不可修改"))
        for index, release in enumerate([*current, *previous]):
            path = f"/releases/{index - 1}" if 0 < index < len(current) else ""
            key = release_key(release)
            if index < len(current):
                try:
                    # Selecting a release as the current implementation checks the installed
                    # package again. Retained history can outlive its installation.
                    historical = previous_by_key.get(key) if index or doc == prior else None
                    _bind_trusted_inputs(release, historical)
                except DomainError as exc:
                    issues.append(
                        (rid, path + "/trustedImplementation", f"{exc.code}：{exc.message}")
                    )
                    continue
            signature = canonical_json(
                signature_contract(release["parameters"], release["returns"])
            )
            if signatures.setdefault(release["signatureVersion"], signature) != signature:
                issues.append((rid, path + "/signatureVersion", "精确签名不可覆盖，请发布新版本"))
            if key in versions:
                if index < len(current) or canonical_json(
                    exact_contract(versions[key])
                ) != canonical_json(exact_contract(release)):
                    issues.append((rid, path + "/implementationVersion", "精确版本重复或被覆盖"))
                continue
            versions[key] = release
            try:
                compile_release(release, documents)
            except DomainError as exc:
                issues.append((rid, path + "/expression", f"{exc.code}：{exc.message}"))
        history = [value for key, value in sorted(versions.items()) if key != release_key(doc)]
        if len(history) > 100:
            issues.append((rid, "/releases", "每个函数最多保留 100 个历史版本"))
        if history:
            doc["releases"] = history
        else:
            doc.pop("releases", None)
    return issues
