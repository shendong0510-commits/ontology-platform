"""比对跨档案本体包中的发布契约、实现和迁移要求。"""

from typing import Any

from server.kernel.functions.function_definitions import (
    exact_contract,
    function_releases,
    release_key,
)
from server.kernel.functions.trusted_registry import resolve_trusted
from server.kernel.ontology.candidate import references
from server.kernel.ontology.value_types import released_contracts
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint

type Document = dict[str, Any]


def contract_hashes(documents: dict[str, Document]) -> dict[str, dict[str, str]]:
    hashes: dict[str, dict[str, str]] = {}
    for rid, doc in documents.items():
        if doc["kind"] == "valueType":
            hashes[rid] = {
                "value:" + release["valueVersion"]: fingerprint(release, metadata_aliases=False)
                for release in released_contracts(doc)
            }
        elif doc["kind"] == "functionSignature":
            hashes[rid] = {
                ":".join(release_key(release)): fingerprint(
                    exact_contract(release), metadata_aliases=False
                )
                for release in function_releases(doc)
            }
    return hashes


def verify_contract_closure(
    original: dict[str, dict[str, str]],
    incoming: dict[str, Document],
    baseline: dict[str, Document],
) -> None:
    if not original:
        return
    supplied = contract_hashes(incoming)
    existing = contract_hashes(baseline)
    issues = []
    for rid in sorted(original.keys() & incoming.keys()):
        for key, expected in sorted(original[rid].items()):
            # A same-profile edit may publish a new head and inherit the previous
            # immutable release from its baseline. A fresh profile needs the release itself.
            actual = supplied.get(rid, {}).get(key, existing.get(rid, {}).get(key))
            if actual == expected:
                continue
            missing = actual is None
            issues.append(
                {
                    "category": "missingDependencies" if missing else "conflicts",
                    "code": "IMPORT_CONTRACT_MISSING" if missing else "IMPORT_CONTRACT_CONFLICT",
                    "resourceRid": rid,
                    "apiName": incoming[rid]["apiName"],
                    "path": "/contracts/"
                    + (
                        "valueTypes"
                        if incoming[rid]["kind"] == "valueType"
                        else "functionSignatures"
                    ),
                    "releaseKey": key,
                    "message": "缺少清单中的精确契约" if missing else "精确契约内容与原导出不一致",
                    "suggestedFix": "保留原精确版本；新契约使用新版本号",
                }
            )
    if issues:
        raise DomainError(issues[0]["code"], "请修复包中的精确契约后重新预览", 409, issues)


def unsupported_implementations(incoming: dict[str, Document]) -> list[Document]:
    issues = []
    for doc in incoming.values():
        if doc["kind"] != "functionSignature":
            continue
        for i, release in enumerate(function_releases(doc)):
            if release["implementationState"] != "trusted":
                continue
            try:
                resolve_trusted(release)
            except DomainError as exc:
                issues.append(
                    {
                        "category": "unsupportedImplementations",
                        "code": exc.code,
                        "resourceRid": doc["rid"],
                        "apiName": doc["apiName"],
                        "path": (f"/releases/{i - 1}" if i else "") + "/trustedImplementation",
                        "implementationVersion": release.get("implementationVersion"),
                        "registrationId": (release.get("trustedImplementation") or {}).get("id"),
                        "message": exc.message,
                        "suggestedFix": "在目标环境核对开发者登记和摘要后重新预览",
                    }
                )
    return issues


def migration_issues(report: Document | None, unsupported: list[Document]) -> Document:
    issues: Document = {
        "conflicts": [],
        "missingDependencies": [],
        "unsupportedImplementations": unsupported,
        "otherErrors": [],
    }
    if report is None or report["valid"]:
        return issues
    documents = {d["rid"]: d for d in report["candidate"]}
    unresolved = {
        (r["sourceRid"], r["path"]): r for r in references(documents) if not r["resolved"]
    }
    unavailable = {(item["resourceRid"], item["path"]) for item in unsupported}
    for rule in report["ledger"]:
        if rule["severity"] != "Error" or rule["status"] != "failed":
            continue
        for finding in rule["findings"]:
            rule_id = rule["id"]
            path = finding["path"]
            if (
                finding["resourceRid"],
                path,
            ) in unavailable and rule_id == "FUNCTION_VERSION_VALID":
                continue
            code = finding.get("code", rule_id)
            missing = unresolved.get((finding["resourceRid"], path))
            info = {}
            if missing:
                info = {
                    "targetKind": missing["kind"],
                    "targetApiName": missing["name"],
                    "targetVersion": missing["targetVersion"],
                }
            if rule_id == "NAME_UNIQUE" and path == "/apiName":
                name = documents[finding["resourceRid"]]["apiName"]
                info = {
                    "apiName": name,
                    "relatedRids": sorted(
                        d["rid"] for d in documents.values() if d["apiName"] == name
                    ),
                }
            if rule_id in {"NAME_UNIQUE", "RID_IMMUTABLE", "RESOURCE_VERSION", "CONCURRENCY_BASE"}:
                group = "conflicts"
            elif rule_id in {"REFERENCE_RESOLVE", "ASSET_REFERENCE_VALID", "BIND_TARGET_EXISTS"}:
                group = "missingDependencies"
            elif missing or code == "ACTION_REFERENCE_INVALID":
                group = "missingDependencies"
            elif rule_id in {"FUNCTION_VERSION_VALID", "VALUE_VERSION_VALID"} and path.endswith(
                ("/valueVersion", "/signatureVersion", "/implementationVersion")
            ):
                group = "conflicts"
            else:
                group = "otherErrors"
            issues[group].append(
                {**finding, **info, "category": group, "code": code, "ruleId": rule_id}
            )
    return issues
