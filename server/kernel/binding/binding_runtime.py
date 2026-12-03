"""解析资产挂接并准备对象读取所需的映射和来源信息。"""

import json
import sqlite3
from copy import deepcopy
from typing import Any
from uuid import uuid4

from server.kernel.ontology.definition_comparison import same_data_definition
from server.kernel.storage.clock import Clock, timestamp
from server.kernel.storage.normalization import canonical_json, fingerprint

from .binding_checks import BindingInspector


def save_check(db: sqlite3.Connection, report: dict[str, Any], clock: Clock) -> dict[str, Any]:
    result = {**deepcopy(report), "id": str(uuid4()), "checkedAt": timestamp(clock)}
    db.execute(
        "INSERT INTO binding_checks VALUES (?,?,?)",
        (result["id"], result["bindingRid"], canonical_json(result)),
    )
    return result


def latest_check(db: sqlite3.Connection, binding: dict[str, Any]) -> dict[str, Any] | None:
    expected = fingerprint(binding)
    for row in db.execute(
        "SELECT document_json FROM binding_checks WHERE binding_rid=? ORDER BY rowid DESC",
        (binding["rid"],),
    ):
        report = json.loads(row[0])
        if report["bindingFingerprint"] == expected:
            return dict(report)
    return None


def _same_data_dependencies(
    db: sqlite3.Connection,
    documents: dict[str, dict[str, Any]],
    previous: dict[str, Any],
    current: dict[str, Any],
) -> bool:
    if (
        previous["assets"] != current["assets"]
        or previous["asOf"] != current["asOf"]
        or previous["resources"].keys() != current["resources"].keys()
    ):
        return False
    for rid, original_hash in previous["resources"].items():
        if original_hash == current["resources"][rid]:
            continue
        row = db.execute(
            "SELECT document_json FROM resource_versions "
            "WHERE resource_rid=? AND hash=? AND deleted=0 LIMIT 1",
            (rid, original_hash),
        ).fetchone()
        if row is None:
            return False
        original = json.loads(row[0])
        if fingerprint(original) != original_hash or not same_data_definition(
            original, documents[rid]
        ):
            return False
    return True


def current_health(
    db: sqlite3.Connection, inspector: BindingInspector, binding: dict[str, Any], clock: Clock
) -> dict[str, Any]:
    report = latest_check(db, binding)
    if not binding["enabled"]:
        return report or save_check(db, inspector.inspect(binding), clock)
    if report is None:
        return save_check(db, inspector.inspect(binding), clock)
    dependencies = inspector.dependencies(binding)
    digest = fingerprint(dependencies)
    if digest == report["dependencyFingerprint"] or _same_data_dependencies(
        db, inspector.documents, report["dependencies"], dependencies
    ):
        return report
    changes = []
    previous_assets = report["dependencies"]["assets"]
    current_assets = dependencies["assets"]
    for asset_id in sorted(previous_assets.keys() | current_assets.keys()):
        before, after = previous_assets.get(asset_id), current_assets.get(asset_id)
        if before != after:
            changes.append(
                {
                    "assetId": asset_id,
                    "previousSchemaHash": before.get("schemaHash") if before else None,
                    "currentSchemaHash": after.get("schemaHash") if after else None,
                    "previous": before,
                    "current": after,
                }
            )
    alert = {
        "id": str(uuid4()),
        "bindingRid": binding["rid"],
        "changes": changes,
        "changeType": "assetOrDependencyChanged",
        "severity": "Error",
        "detectedAt": timestamp(clock),
        "acknowledgedAt": None,
        "resolution": "修复资产或挂接后重新检查；确认已看不解除阻断",
    }
    db.execute(
        "INSERT OR IGNORE INTO drift_alerts VALUES (?,?,?,?)",
        (alert["id"], binding["rid"], digest, canonical_json(alert)),
    )
    return {
        **report,
        "state": "stale",
        "valid": False,
        "currentFindings": inspector.inspect(binding)["findings"],
        "observedAt": timestamp(clock),
        "currentDependencies": dependencies,
        "currentDependencyFingerprint": digest,
        "drift": changes,
        "message": "资产或挂接依赖已变化，须重新检查",
    }
