"""根据当前候选核对历史定义的契约和引用。"""

import json
import sqlite3
from collections import defaultdict
from collections.abc import Iterator
from typing import Any

from pydantic import ValidationError

from server.kernel.functions.function_definitions import exact_contract, function_releases
from server.kernel.ontology.candidate import Candidate, finding, references
from server.kernel.ontology.models import RESOURCE_MODELS
from server.kernel.ontology.value_types import released_contracts
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json


def historical_definition(raw: dict[str, Any]) -> dict[str, Any]:
    identity = {"rid": raw["rid"], "version": raw["version"], "kind": raw["kind"]}
    model = RESOURCE_MODELS.get(raw["kind"])
    if model is None:
        raise DomainError(
            "HISTORY_VERSION_UNSUPPORTED", "此历史种类当前不支持恢复，请另选版本", 422, [identity]
        )
    try:
        return model.model_validate(raw).model_dump()
    except ValidationError as exc:
        raise DomainError(
            "HISTORY_VERSION_UNSUPPORTED",
            "此历史定义与当前格式不兼容，请另选版本",
            422,
            [
                {**identity, "path": "/" + "/".join(map(str, e["loc"]))}
                for e in exc.errors(include_input=False, include_url=False)
            ],
        ) from exc


def exact_contracts(doc: dict[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
    if doc["kind"] == "valueType":
        for release in released_contracts(doc):
            yield release["valueVersion"], {"apiName": doc["apiName"], **release}
    elif doc["kind"] == "functionSignature":
        for raw_release in function_releases(doc):
            release = exact_contract(raw_release)
            yield (
                "signature/" + release["signatureVersion"],
                {k: release[k] for k in ("signatureVersion", "parameters", "returns")},
            )
            if release["implementationState"] != "registeredOnly":
                yield "implementation/" + release["implementationVersion"], release


def check_restored_references(
    db: sqlite3.Connection,
    candidate: Candidate,
    sources: list[dict[str, Any]],
    *,
    changed_only: bool = False,
) -> None:
    if candidate.schema_errors or candidate.conflicts:
        return
    by_commit: dict[int, set[str]] = defaultdict(set)
    for source in sources:
        if not source["deleted"] and source["rid"] in candidate.documents:
            by_commit[source["commitVersion"]].add(source["rid"])
    current = {(r["sourceRid"], r["path"]): r for r in references(candidate.documents)}
    previous = (
        {(r["sourceRid"], r["path"]): r for r in references(candidate.base)} if changed_only else {}
    )
    for commit, selected in by_commit.items():
        row = db.execute(
            "SELECT document_json FROM ontology_commits WHERE ontology_version=?", (commit,)
        ).fetchone()
        archived = {}
        for raw in json.loads(row[0])["snapshot"]:
            try:
                archived[raw["rid"]] = historical_definition(raw)
            except DomainError:
                if raw["rid"] in selected:
                    raise
                # Other retired formats matter only if a restored field references them.
        needed = set()
        for rid in selected:
            old_contracts = (
                dict(exact_contracts(candidate.base[rid]))
                if changed_only and rid in candidate.base
                else {}
            )
            proposed = dict(exact_contracts(candidate.documents[rid]))
            for key, contract in exact_contracts(archived[rid]):
                if not changed_only or (
                    proposed.get(key) == contract and old_contracts.get(key) != contract
                ):
                    needed.add((rid, key, rid, "/"))
        for ref in references(archived):
            rid, path, target = ref["sourceRid"], ref["path"], ref["targetRid"]
            if rid not in selected:
                continue
            match = current.get((rid, path))
            if match == previous.get((rid, path)):
                continue
            if not match or (match["name"], match["kind"]) != (ref["name"], ref["kind"]):
                continue  # The author explicitly revised this reference in the new draft.
            if not ref["resolved"]:
                candidate.missing_targets.append(
                    finding(rid, path, f"历史引用 {ref['name']} 缺失或契约格式已不受支持")
                )
                continue
            if match["targetRid"] and match["targetRid"] != target:
                issue = finding(rid, path, f"同名引用 {ref['name']} 现已指向另一资源，请修复引用")
                issue.update(historicalRid=target, currentRid=match["targetRid"])
                candidate.missing_targets.append(issue)
            version = ref["targetVersion"]
            if version and version == match["targetVersion"]:
                if ref["kind"] == "valueType":
                    needed.add((target, version, rid, path))
                elif ref["kind"] == "functionSignature":
                    needed.add((target, "implementation/" + version, rid, path))
        for target, key, rid, path in sorted(needed):
            original = dict(exact_contracts(archived[target])).get(key)
            stored = db.execute(
                "SELECT contract_json FROM contract_versions "
                "WHERE resource_rid=? AND semantic_version=?",
                (target, key),
            ).fetchone()
            if original is None or not stored or canonical_json(original) != stored[0]:
                issue = finding(
                    rid, path, f"历史精确契约 {archived[target]['apiName']}@{key} 缺失或不一致"
                )
                issue.update(contractRid=target, contractVersion=key)
                candidate.missing_targets.append(issue)
