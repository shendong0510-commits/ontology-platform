"""把共享属性契约展开到候选本体，供版本化和校验使用。"""

from copy import deepcopy
from typing import Any

from server.kernel.storage.normalization import pointer

from .models import interface_properties, object_properties

INHERITED_FIELDS = ("displayName", "description", "dataType", "visibility")


def _slots(document: dict[str, Any]) -> dict[str, dict[str, Any]]:
    if document.get("kind") == "interfaceType":
        return {prop["apiName"]: prop for prop in interface_properties(document)}
    return {prop["rid"]: prop for prop in object_properties(document)}


def apply_shared_properties(
    baseline: dict[str, dict[str, Any]],
    documents: dict[str, dict[str, Any]],
) -> tuple[set[str], list[tuple[str, str, str]]]:
    shared = {
        doc["apiName"]: doc for doc in documents.values() if doc["kind"] == "sharedPropertyType"
    }
    prior_shared = {
        doc["apiName"]: doc for doc in baseline.values() if doc["kind"] == "sharedPropertyType"
    }
    changed: set[str] = set()
    issues: list[tuple[str, str, str]] = []
    for rid, doc in documents.items():
        old_properties = _slots(baseline.get(rid, {}))
        used: set[str] = set()
        for identity, prop in _slots(doc).items():
            name = prop["sharedPropertyType"]
            if name is None:
                continue
            path = "/properties/" + pointer(identity)
            if doc["kind"] == "objectType" and name in used:
                issues.append((rid, path + "/sharedPropertyType", "同一对象只能引用此共享属性一次"))
            used.add(name)
            contract = shared.get(name)
            if contract is None:
                continue  # The general reference rule reports the unresolved reference.
            old = old_properties.get(identity)
            original = old if old is not None and old["sharedPropertyType"] == name else None
            conflicts = [
                key
                for key in INHERITED_FIELDS
                if prop[key] != contract[key]
                and not (original is not None and prop[key] == original[key])
            ]
            pin = contract.get("valueType")
            inherited: tuple[str, ...] = INHERITED_FIELDS
            if pin is not None:
                inherited += ("valueType",)
                before_pin = prior_shared.get(name, {}).get("valueType")
                if prop["valueType"] != pin and (
                    original is None
                    and prop["valueType"] is not None
                    or original is not None
                    and (
                        prop["valueType"] != original["valueType"]
                        or prop["valueType"] != before_pin
                    )
                ):
                    conflicts.append("valueType")
            if conflicts:
                issues.extend(
                    (rid, path + "/" + key, "字段继承自共享属性，请修改共享定义或移除引用")
                    for key in conflicts
                )
                continue
            if any(prop[key] != contract[key] for key in inherited):
                for key in inherited:
                    prop[key] = deepcopy(contract[key])
                changed.add(rid)
    return changed, issues
