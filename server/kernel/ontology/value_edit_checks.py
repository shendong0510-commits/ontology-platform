"""检查新值类型版本与已经保存的对象编辑是否相容。"""

import sqlite3
from typing import Any

from server.kernel.storage.edit_storage import current_patches, edit_storage_format
from server.kernel.storage.normalization import canonical_json, fingerprint, pointer

from .models import object_properties
from .value_types import ConstraintFinding, ValueContracts


def stored_edit_value_checks(
    db: sqlite3.Connection, base: dict[str, dict[str, Any]], documents: dict[str, dict[str, Any]]
) -> tuple[list[ConstraintFinding], dict[str, str]]:
    contracts = ValueContracts(documents)
    issues: list[ConstraintFinding] = []
    dependencies: dict[str, str] = {}
    for rid, document in documents.items():
        props = object_properties(document)
        if not props:
            continue
        previous = {p["rid"]: p for p in object_properties(base.get(rid, {}))}
        changed = [
            prop
            for prop in props
            if prop["valueType"] is not None
            and prop["valueType"] != previous.get(prop["rid"], {}).get("valueType")
        ]
        if not changed:
            continue
        storage_format = edit_storage_format(db)
        facts: list[dict[str, Any]] = []
        failed: set[str] = set()
        patches = current_patches(db, document, storage_format) if storage_format else {}
        for key, patch in patches.items():
            if patch.state == "deleted":
                continue
            for prop in changed:
                prop_rid = prop["rid"]
                value: Any
                if patch.state == "created" and prop["apiName"] == document["primaryKey"]:
                    value = key
                elif patch.state == "created" or prop_rid in patch.values:
                    value = patch.values.get(prop_rid)
                else:
                    continue
                facts.append({"key": key, "property": prop_rid, "value": value})
                try:
                    contracts.check(value, prop)
                except (ValueError, TypeError, OverflowError):
                    failed.add(prop_rid)
        for prop in changed:
            if prop["rid"] in failed:
                ref = prop["valueType"]
                issues.append(
                    (
                        rid,
                        "/properties/" + pointer(prop["rid"]) + "/valueType",
                        f"已有对象编辑与精确契约 {ref['apiName']}@{ref['version']} 不兼容",
                    )
                )
        # Ignore unrelated edits in the same object, including their batch IDs.
        facts.sort(key=lambda item: canonical_json(item, metadata_aliases=False))
        dependencies[rid] = fingerprint(facts, metadata_aliases=False)
    return issues, dependencies
