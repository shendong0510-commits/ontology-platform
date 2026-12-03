"""将草稿操作叠加到基线定义上，为校验和差异预览提供同一份候选本体。"""

from copy import deepcopy
from dataclasses import dataclass, field
from functools import cached_property
from typing import Any

from pydantic import ValidationError

from server.kernel.actions.action_definitions import action_findings, action_references
from server.kernel.functions.derived_properties import derived_findings, property_inputs
from server.kernel.functions.function_definitions import (
    function_references,
    function_releases,
    prepare_function_releases,
)
from server.kernel.storage.normalization import (
    canonical_json,
    diff_resources,
    fingerprint,
    pointer,
    snapshot,
)

from .interface_types import InterfaceIndex, link_directions
from .models import ENABLED_KINDS, RESOURCE_MODELS, interface_properties, object_properties
from .shared_properties import apply_shared_properties
from .value_types import prepare_value_releases, reference_findings, released_contracts


def finding(rid: str | None, path: str, message: str) -> dict[str, Any]:
    return {
        "resourceRid": rid,
        "path": path,
        "message": message,
        "evidenceRefs": [],
        "suggestedFix": "修改对应字段后重新校验",
    }


def entities(doc: dict[str, Any]) -> list[tuple[dict[str, Any], str]]:
    return [(doc, "")] + [(p, "/properties/" + pointer(p["rid"])) for p in object_properties(doc)]


def semantic(doc: dict[str, Any]) -> dict[str, Any]:
    value = deepcopy(doc)
    value.pop("version", None)
    for prop in object_properties(value):
        prop.pop("version", None)
    return value


def raw_entities(operations: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for op in operations:
        value = op.get("value")
        if isinstance(value, dict):
            result.append(value)
            props = object_properties(value)
            if isinstance(props, list):
                result.extend(p for p in props if isinstance(p, dict))
    return result


@dataclass
class Candidate:
    base: dict[str, dict[str, Any]]
    operations: list[dict[str, Any]]
    # Only archive-backed restoration can carry identities through a deletion.
    restored_ids: set[str] = field(default_factory=set, kw_only=True)
    tombstone_versions: dict[str, int] = field(default_factory=dict, kw_only=True)
    documents: dict[str, dict[str, Any]] = field(init=False)
    schema_errors: list[dict[str, Any]] = field(default_factory=list)
    conflicts: list[dict[str, Any]] = field(default_factory=list)
    missing_targets: list[dict[str, Any]] = field(default_factory=list)
    touched: set[str] = field(default_factory=set)
    inherited_changes: set[str] = field(default_factory=set)
    shared_property_errors: list[dict[str, Any]] = field(default_factory=list)
    value_type_errors: list[dict[str, Any]] = field(default_factory=list)
    function_errors: list[dict[str, Any]] = field(default_factory=list)
    action_errors: list[dict[str, Any]] = field(default_factory=list)
    deleted: set[str] = field(default_factory=set)
    external_dependencies: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.documents = deepcopy(self.base)
        self._check_snapshot_schema()
        if self.schema_errors:
            return
        prepared = deepcopy(self.operations)
        for op in prepared:
            value = op.get("value")
            if value is None:
                continue
            model = RESOURCE_MODELS.get(value.get("kind", ""))
            try:
                if model is None:
                    raise ValueError("资源 kind 未开放")
                op["value"] = model.model_validate(value).model_dump()
            except ValidationError as exc:
                for err in exc.errors(include_input=False, include_url=False):
                    path = "/" + "/".join(map(str, err["loc"]))
                    # Schema errors also identify embedded properties by rid when possible.
                    props = value.get("properties")
                    if (
                        len(err["loc"]) >= 2
                        and err["loc"][0] == "properties"
                        and isinstance(props, list)
                        and type(err["loc"][1]) is int
                    ):
                        prop = props[err["loc"][1]]
                        if isinstance(prop, dict) and isinstance(prop.get("rid"), str):
                            path = (
                                "/properties/"
                                + pointer(prop["rid"])
                                + "/"
                                + "/".join(map(str, err["loc"][2:]))
                            )
                    self.schema_errors.append(finding(value.get("rid"), path, err["msg"]))
            except ValueError as exc:
                self.schema_errors.append(finding(value.get("rid"), "/kind", str(exc)))
        if self.schema_errors:
            return
        self._check_conflicts(prepared)
        if self.conflicts:
            return
        for op in prepared:
            if op["op"] == "createResource":
                rid = op["value"]["rid"]
                self.documents[rid] = op["value"]
                self.touched.add(rid)
        for op in prepared:
            operation = op["op"]
            if operation == "createResource":
                continue
            parent = op["objectTypeRid"] if "objectTypeRid" in op else op["targetRid"]
            doc = self.documents.get(parent)
            if doc is None:
                self.missing_targets.append(finding(parent, "/", "操作的目标资源不存在"))
                continue
            self.touched.add(parent)
            if operation == "replaceResource":
                self.documents[parent] = op["value"]
            elif operation == "deleteResource":
                del self.documents[parent]
                self.deleted.add(parent)
            elif operation == "setGroupMembers":
                if doc["kind"] != "typeGroup":
                    self.missing_targets.append(finding(parent, "/kind", "成员操作只适用于分组"))
                else:
                    doc["members"] = op["members"]
            else:
                if doc["kind"] != "objectType":
                    self.missing_targets.append(finding(parent, "/kind", "属性必须属于对象类型"))
                    continue
                props = doc["properties"]
                target = op.get("targetRid")
                index = next((i for i, prop in enumerate(props) if prop["rid"] == target), None)
                if operation == "createProperty":
                    props.append(op["value"])
                elif index is None:
                    self.missing_targets.append(finding(parent, "/properties", "目标属性不存在"))
                elif operation == "replaceProperty":
                    props[index] = op["value"]
                else:
                    del props[index]
        value_errors = prepare_value_releases(self.base, self.documents)
        projected, issues = apply_shared_properties(self.base, self.documents)
        self.function_errors = [
            finding(rid, path, message)
            for rid, path, message in (
                *prepare_function_releases(self.base, self.documents),
                *derived_findings(self.documents),
            )
        ]
        self.action_errors = action_findings(self.documents)
        self.value_type_errors = [
            finding(rid, path, message)
            for rid, path, message in (*value_errors, *reference_findings(self.documents))
        ]
        self.inherited_changes = projected - self.touched
        self.touched.update(projected)
        self.shared_property_errors = [finding(rid, path, message) for rid, path, message in issues]
        for rid in self.touched - self.deleted:
            doc = self.documents[rid]
            old = self.base.get(rid)
            if old is not None and semantic(doc) == semantic(old):
                self.documents[rid] = deepcopy(old)
                continue
            version = (old["version"] if old else self.tombstone_versions.get(rid, 0)) + 1
            doc["version"] = version
            for prop in object_properties(doc):
                prop["version"] = version
        self._check_snapshot_schema()

    def _check_snapshot_schema(self) -> None:
        # Untouched dependencies and shortcut results must also satisfy the full schema.
        for doc in self.documents.values():
            kind = doc.get("kind")
            if kind not in ENABLED_KINDS:
                self.schema_errors.append(
                    finding(doc.get("rid"), "/kind", "候选包含未开放的顶层种类")
                )
                continue
            try:
                RESOURCE_MODELS[kind].model_validate(doc)
            except ValidationError as exc:
                for error in exc.errors(include_input=False, include_url=False):
                    self.schema_errors.append(
                        finding(
                            doc.get("rid"), "/" + "/".join(map(str, error["loc"])), error["msg"]
                        )
                    )

    def _check_conflicts(self, operations: list[dict[str, Any]]) -> None:
        op_ids: set[str] = set()
        paths: dict[str, set[str]] = {}
        for op in operations:
            parent = op.get("objectTypeRid", op.get("targetRid", ""))
            if op["op"] == "createResource":
                parent = op["value"]["rid"]
            child = "*"
            if "Property" in op["op"]:
                child = op.get("targetRid", op.get("value", {}).get("rid", ""))
            previous = paths.setdefault(parent, set())
            if (
                op["opId"] in op_ids
                or "*" in previous
                or (child == "*" and previous)
                or child in previous
            ):
                self.conflicts.append(
                    finding(
                        parent, "/operations/" + pointer(op["opId"]), "同一资源操作重叠或 opId 重复"
                    )
                )
            previous.add(child)
            op_ids.add(op["opId"])

    @cached_property
    def interfaces(self) -> InterfaceIndex:
        return InterfaceIndex(self.documents)

    def resource_version_errors(self) -> list[dict[str, Any]]:
        result = []
        for op in self.operations:
            if op["op"] == "createResource":
                continue
            rid = op["objectTypeRid"] if "objectTypeRid" in op else op["targetRid"]
            old = self.base.get(rid)
            if old is None or old["version"] != op["expectedResourceVersion"]:
                result.append(finding(rid, "/expectedResourceVersion", "目标资源版本已经变化"))
        return result

    @property
    def changes(self) -> list[dict[str, Any]]:
        return diff_resources(self.base, self.documents)

    @property
    def candidate_hash(self) -> str:
        return fingerprint(snapshot(self.documents))

    @property
    def diff_hash(self) -> str:
        return fingerprint(self.changes)

    @property
    def dependency_hash(self) -> str:
        # 以完整基线作为保守的读集合。本机本体规模小，无需逐项追踪。
        if self.external_dependencies:
            return fingerprint(
                {"baseline": snapshot(self.base), "assets": self.external_dependencies}
            )
        return fingerprint(snapshot(self.base))

    @property
    def writes(self) -> set[str]:
        return {
            rid
            for rid in self.touched
            if canonical_json(self.base.get(rid)) != canonical_json(self.documents.get(rid))
        }


def references(documents: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    by_name = {doc["apiName"]: doc for doc in documents.values()}
    result: list[dict[str, Any]] = []
    directions = link_directions(documents)

    def record(
        doc: dict[str, Any],
        path: str,
        name: str,
        kind: str,
        target: dict[str, Any] | None,
        matched: bool,
        version: str | None,
    ) -> None:
        result.append(
            {
                "sourceRid": doc["rid"],
                "path": path,
                "targetRid": target["rid"] if target else None,
                "targetVersion": version,
                "name": name,
                "kind": kind,
                "resolved": matched,
            }
        )

    def add(
        doc: dict[str, Any], path: str, name: str, kind: str, exact_version: str | None = None
    ) -> None:
        target = by_name.get(name)
        matched = target is not None and target["kind"] == kind
        target_version = exact_version
        if matched and target is not None:
            if kind in {"sharedPropertyType", "interfaceType"}:
                target_version = str(target["version"])
            elif kind == "valueType":
                matched = any(
                    release["valueVersion"] == exact_version
                    for release in released_contracts(target)
                )
            elif kind == "functionSignature" and exact_version is not None:
                matched = any(
                    release.get("implementationVersion") == exact_version
                    for release in function_releases(target)
                )
        record(doc, path, name, kind, target, matched, target_version)

    def add_value_reference(doc: dict[str, Any], prop: dict[str, Any], path: str) -> None:
        if (reference := prop.get("valueType")) is not None:
            add(doc, path + "/valueType", reference["apiName"], "valueType", reference["version"])

    for doc in documents.values():
        if doc["kind"] == "actionType":
            result.extend(action_references(doc, by_name))
        elif doc["kind"] == "functionSignature":
            for path, kind, name, owner in function_references(doc):
                if owner is None:
                    add(doc, path, name, kind)
                else:
                    target = next(
                        (
                            p
                            for p in object_properties(by_name.get(owner, {}))
                            if p["apiName"] == name
                        ),
                        None,
                    )
                    record(
                        doc,
                        path,
                        name,
                        kind,
                        target,
                        target is not None,
                        str(target["version"]) if target else None,
                    )
        elif doc["kind"] == "sharedPropertyType":
            add_value_reference(doc, doc, "")
        elif doc["kind"] == "interfaceType":
            for parent in doc["extends"]:
                add(doc, "/extends/" + pointer(parent), parent, "interfaceType")
            for prop in interface_properties(doc):
                prefix = "/properties/" + pointer(prop["apiName"])
                if prop.get("sharedPropertyType") is not None:
                    add(
                        doc,
                        prefix + "/sharedPropertyType",
                        prop["sharedPropertyType"],
                        "sharedPropertyType",
                    )
                add_value_reference(doc, prop, prefix)
            for link in doc["linkConstraints"]:
                add(
                    doc,
                    "/linkConstraints/" + pointer(link["apiName"]) + "/target",
                    link["target"],
                    link["targetKind"],
                )
        elif doc["kind"] == "binding":
            kind = "objectType" if doc["bindingKind"] == "object" else "linkType"
            add(doc, "/target", doc["target"], kind)
            if doc.get("mode") == "foreignKey":
                add(doc, "/foreignKey/objectType", doc["foreignKey"]["objectType"], "objectType")
        elif doc["kind"] == "scope":
            for collection, kind in (
                ("objectTypes", "objectType"),
                ("linkTypes", "linkType"),
                ("actionTypes", "actionType"),
                ("interfaceTypes", "interfaceType"),
                ("functionSignatures", "functionSignature"),
            ):
                for name in doc[collection]:
                    add(doc, "/" + collection + "/" + pointer(name), name, kind)
        elif doc["kind"] == "linkType":
            if backing := doc.get("objectBacking"):
                for field, kind in (
                    ("objectType", "objectType"),
                    ("sourceLink", "linkType"),
                    ("targetLink", "linkType"),
                ):
                    add(doc, "/objectBacking/" + field, backing[field], kind)
            add(doc, "/source", doc["source"], "objectType")
            add(doc, "/target", doc["target"], "objectType")
        elif doc["kind"] == "typeGroup":
            for name in doc["members"]:
                add(doc, "/members/" + pointer(name), name, "objectType")
        elif doc["kind"] == "objectType":
            props = {p["apiName"]: p for p in doc["properties"]}
            for key in ("primaryKey", "titleProperty"):
                target = props.get(doc[key])
                record(doc, "/" + key, doc[key], "property", target, target is not None, None)
            for prop in doc["properties"]:
                prefix = "/properties/" + pointer(prop["rid"])
                if config := prop.get("derived"):
                    add(
                        doc,
                        prefix + "/derived/function",
                        config["function"],
                        "functionSignature",
                        config["implementationVersion"],
                    )
                    for param, field_name in property_inputs(config):
                        target = props.get(field_name)
                        record(
                            doc,
                            prefix + "/derived/inputs/" + pointer(param) + "/property",
                            field_name,
                            "property",
                            target,
                            target is not None,
                            None,
                        )
                if prop["sharedPropertyType"] is not None:
                    add(
                        doc,
                        prefix + "/sharedPropertyType",
                        prop["sharedPropertyType"],
                        "sharedPropertyType",
                    )
                add_value_reference(doc, prop, prefix)
            for item in doc["implements"]:
                prefix = "/implements/" + pointer(item["interfaceType"])
                add(doc, prefix, item["interfaceType"], "interfaceType")
                for alias, name in item["propertyMapping"].items():
                    target = props.get(name)
                    record(
                        doc,
                        prefix + "/propertyMapping/" + pointer(alias),
                        name,
                        "property",
                        target,
                        target is not None,
                        str(target["version"]) if target else None,
                    )
                for alias, name in (item.get("linkMapping") or {}).items():
                    direction = directions.get((doc["apiName"], name))
                    target = direction.definition if direction else None
                    record(
                        doc,
                        prefix + "/linkMapping/" + pointer(alias),
                        name,
                        "linkType",
                        target,
                        target is not None,
                        str(target["version"]) if target else None,
                    )
    return result
