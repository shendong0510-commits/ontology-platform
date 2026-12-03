"""按当前权限、基线和证据完成本体包的导入或导出。"""

import hashlib
import json
import sqlite3
from collections.abc import Callable
from typing import Any

import yaml
from pydantic import ValidationError
from yaml.nodes import MappingNode, Node, ScalarNode, SequenceNode

from server.kernel.access.identity import AuthContext, EntryPoint
from server.kernel.functions.function_definitions import trusted_dependencies
from server.kernel.ontology.candidate import Candidate
from server.kernel.ontology.models import body_fields
from server.kernel.ontology.yaml_codec import dumps, loads
from server.kernel.storage.api_storage import ensure_api_schema
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import (
    MAX_BYTES,
    canonical_json,
    fingerprint,
    normalize,
    snapshot,
)
from server.kernel.storage.profile_store import ProfileStore, head_version
from server.kernel.storage.records import _load

from .changes import ChangeService
from .exchange_contracts import (
    contract_hashes,
    migration_issues,
    unsupported_implementations,
    verify_contract_closure,
)
from .impact import impact_scope
from .rules import RuleRegistry


class _ImportPreview(Exception):
    def __init__(self, result: dict[str, Any]) -> None:
        self.result = result


class ExchangeService(ChangeService):
    def __init__(
        self,
        store: ProfileStore,
        *,
        entry: EntryPoint = EntryPoint.HUMAN,
        registry: RuleRegistry | None = None,
        evidence_registry: dict[str, frozenset[str]] | None = None,
        fault_injector: Callable[[str], None] | None = None,
        initialize_schema: bool = True,
    ) -> None:
        super().__init__(
            store,
            entry=entry,
            registry=registry,
            evidence_registry=evidence_registry,
            fault_injector=fault_injector,
            initialize_schema=initialize_schema,
        )
        with store.read() as db:
            self._reload_import_evidence(db)

    def _reload_import_evidence(self, db: sqlite3.Connection) -> None:
        if db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='import_evidence'"
        ).fetchone():
            for row in db.execute("SELECT source_id, document_json FROM import_evidence"):
                self.evidence_registry[row[0]] = frozenset(json.loads(row[1])["locators"])

    def export_yaml(
        self, ctx: AuthContext, version: int | None = None, *, change_set: str | None = None
    ) -> dict[str, Any]:
        from server.kernel.ontology.package import (
            COLLECTIONS,
            OPEN_COLLECTIONS,
            candidate_resource_hashes,
            validate_package,
        )

        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:export")
            manifest: dict[str, Any]
            if change_set is not None:
                self._auth(db, ctx, "models:read")
                if version is not None or not change_set:
                    raise DomainError("SCHEMA_INVALID", "请选择已合并版本或一个改动单 ID")
                cs = _load(db, "changesets", change_set)
                if cs["state"] in {"merged", "closed"}:
                    raise DomainError("CANDIDATE_CLOSED", "改动单已合并或关闭", 409)
                candidate = self._candidate(db, cs)
                findings = (
                    candidate.schema_errors
                    + candidate.conflicts
                    + candidate.missing_targets
                    + candidate.resource_version_errors()
                )
                if findings:
                    raise DomainError(
                        "CANDIDATE_EXPORT_INVALID",
                        "改动无法完整应用到基线，请修正后导出",
                        422,
                        findings,
                    )
                documents = candidate.documents
                selected = cs["base_version"]
                as_of = cs["updatedAt"]
                manifest = {
                    "kind": "draftCandidate",
                    "changeSetId": change_set,
                    "revision": cs["revision"],
                    "baseVersion": selected,
                    "baseResourceHashes": {
                        rid: fingerprint(doc) for rid, doc in candidate.base.items()
                    },
                }
            else:
                selected = head_version(db) if version is None else version
                documents = self._baseline(db, selected)
                manifest = {"ontologyVersion": selected}
                as_of = self._export_commit_time(db, selected)
            manifest["contractHashes"] = contract_hashes(documents)
            collections: dict[str, list[dict[str, Any]]] = {name: [] for name in COLLECTIONS}
            names = {kind: name for name, kind in COLLECTIONS.items()}
            bindings: list[dict[str, Any]] = []
            value_releases: list[dict[str, Any]] = []
            function_releases: list[dict[str, Any]] = []
            scopes: list[dict[str, Any]] = []
            for document in snapshot(documents):
                if document["kind"] in {"binding", "scope"}:
                    (bindings if document["kind"] == "binding" else scopes).append(document)
                    continue
                if names.get(document["kind"]) not in OPEN_COLLECTIONS:
                    raise DomainError("RESOURCE_KIND_DISABLED", "暂不支持导出此资源种类")
                if document["kind"] in {"valueType", "functionSignature"}:
                    history = (
                        value_releases if document["kind"] == "valueType" else function_releases
                    )
                    history.extend(
                        {"rid": document["rid"], "apiName": document["apiName"], **release}
                        for release in document.get("releases", [])
                    )
                    document = {key: value for key, value in document.items() if key != "releases"}
                collections[names[document["kind"]]].append(document)
            payload = {
                "formatVersion": "1.0",
                "packageId": "profile:" + self.store.profile_id,
                "displayName": "Ontology Platform · " + self.store.profile_id,
                "asOf": as_of,
                "ontology": collections,
                "contracts": {
                    "valueTypes": value_releases,
                    "functionSignatures": function_releases,
                },
                "bindings": bindings,
                "scopes": scopes,
            }
            if change_set is None:
                manifest["resourceHashes"] = {
                    rid: fingerprint(doc) for rid, doc in documents.items()
                }
            else:
                # Fingerprint what a reader reconstructs, including defaults on older profiles
                # and the release families assembled from the package's separate collections.
                _, portable = validate_package(normalize(payload))
                manifest["resourceHashes"] = candidate_resource_hashes(portable)
            payload["manifest"] = manifest
            text = dumps(payload)
            if change_set is not None:
                self._audit(db, ctx, principal, "candidateExported", change_set, version=selected)
                return {"yaml": text, "manifest": manifest}
            self._audit(db, ctx, principal, "exported", self.store.profile_id, version=selected)
            return {"yaml": text, "manifest": manifest, "ontologyVersion": selected}

    @staticmethod
    def _export_commit_time(db: sqlite3.Connection, version: int) -> str:
        if version:
            row = db.execute(
                "SELECT document_json FROM ontology_commits WHERE ontology_version=?",
                (version,),
            ).fetchone()
            return str(json.loads(row[0])["createdAt"])
        return str(db.execute("SELECT value FROM profile_meta WHERE key='createdAt'").fetchone()[0])

    def import_yaml(
        self, ctx: AuthContext, body: dict[str, Any], *, preview: bool = False
    ) -> dict[str, Any]:
        from server.kernel.ontology.package import (
            CandidateManifest,
            candidate_resource_hashes,
            manifest_adapter,
            migration_projection,
            validate_package,
        )

        with self.store.transaction() as db:
            self._auth(db, ctx, "models:propose")
            data = body_fields(body, {"base_version", "yaml", "sourceManifest", "previewHash"})
            base_version = data.get("base_version")
            if type(base_version) is not int:
                raise DomainError("IMPORT_BASE_REQUIRED", "导入请求必须明确给出 base_version", 409)
            if "previewHash" in data and base_version != head_version(db):
                raise DomainError(
                    "IMPORT_PREVIEW_STALE", "本体基线已变化，请读取当前版本后重新预览", 409
                )
            if not isinstance(data.get("yaml"), str):
                raise DomainError("SCHEMA_INVALID", "yaml 必须为 UTF-8 文本字符串")
            try:
                payload, documents = validate_package(loads(data["yaml"]))
            except DomainError as exc:
                raise _located_error(exc, data["yaml"]) from exc
            baseline = self._baseline(db, base_version)
            manifest = data.get("sourceManifest", payload.get("manifest"))
            if (
                "sourceManifest" in data
                and payload.get("manifest") is not None
                and canonical_json(data["sourceManifest"]) != canonical_json(payload["manifest"])
            ):
                raise DomainError("IMPORT_BASE_MISMATCH", "两个来源 manifest 不一致", 409)
            incoming = {d["rid"]: d for d in documents}
            changed = {
                rid
                for rid, doc in incoming.items()
                if rid not in baseline
                or canonical_json(migration_projection([doc]))
                != canonical_json(migration_projection([baseline[rid]]))
            }
            replacing = changed & baseline.keys()
            deleted: set[str] = set()
            source_candidate = None
            source_version = None
            original_hashes: dict[str, str] = {}
            if manifest is not None:
                try:
                    parsed = manifest_adapter.validate_python(manifest)
                except ValidationError as exc:
                    raise DomainError("SCHEMA_INVALID", "来源 manifest 字段无效") from exc
                if isinstance(parsed, CandidateManifest):
                    actual = candidate_resource_hashes(documents)
                    if parsed.resourceHashes != actual:
                        code = "IMPORT_CANDIDATE_MISMATCH"
                        raise DomainError(
                            code,
                            "候选资源与导出清单不符，请重新导出所选修订",
                            409,
                            [
                                _baseline_conflict(rid, code)
                                for rid in sorted(parsed.resourceHashes.keys() | actual.keys())
                                if parsed.resourceHashes.get(rid) != actual.get(rid)
                            ],
                        )
                    if not preview and "previewHash" not in data:
                        raise DomainError(
                            "IMPORT_PREVIEW_REQUIRED", "请先预览候选包，再生成草稿", 409
                        )
                    source_candidate = {
                        "kind": parsed.kind,
                        "changeSetId": parsed.changeSetId,
                        "revision": parsed.revision,
                        "baseVersion": parsed.baseVersion,
                    }
                    source_version = parsed.baseVersion
                    original_hashes = parsed.baseResourceHashes
                    # An absent source deletion is already satisfied in a new target profile.
                    deleted = (original_hashes.keys() - incoming.keys()) & baseline.keys()
                else:
                    source_version = parsed.ontologyVersion
                    original_hashes = parsed.resourceHashes
                    deleted = original_hashes.keys() - incoming.keys()
                verify_contract_closure(parsed.contractHashes or {}, incoming, baseline)
            if replacing or deleted:
                if manifest is None:
                    raise DomainError(
                        "IMPORT_BASE_REQUIRED",
                        "覆盖或删除已有资源必须带原导出 manifest",
                        409,
                        [
                            _baseline_conflict(rid, "IMPORT_BASE_REQUIRED")
                            for rid in sorted(replacing)
                        ],
                    )
                if source_version != base_version:
                    raise DomainError(
                        "IMPORT_BASE_MISMATCH",
                        "manifest 与请求基线不一致",
                        409,
                        [
                            _baseline_conflict(rid, "IMPORT_BASE_MISMATCH")
                            for rid in sorted(replacing | deleted)
                        ],
                    )
                conflicts = []
                for rid in sorted(replacing | deleted):
                    if rid not in baseline or original_hashes.get(rid) != fingerprint(
                        baseline[rid]
                    ):
                        conflicts.append(_baseline_conflict(rid, "IMPORT_BASE_MISMATCH"))
                if conflicts:
                    raise DomainError(
                        "IMPORT_BASE_MISMATCH", "原定义指纹与目标档案基线不符", 409, conflicts
                    )
            for rid in changed - baseline.keys():
                if db.execute("SELECT 1 FROM rid_registry WHERE rid=?", (rid,)).fetchone():
                    raise DomainError(
                        "RID_IMMUTABLE",
                        "目标档案已预留或删除此 RID，不能按新资源导入",
                        409,
                        [_baseline_conflict(rid, "RID_IMMUTABLE")],
                    )
            source_hash = hashlib.sha256(data["yaml"].encode("utf-8")).hexdigest()
            source_id = "import-" + source_hash
            operations = []
            for rid in sorted(changed | deleted):
                locator = "/resources/" + rid
                op: dict[str, Any] = {
                    "opId": rid,
                    "rationale": "从 YAML 生成候选，等待人工审阅",
                    "sourceRefs": [{"sourceId": source_id, "locator": locator}],
                }
                if rid in deleted:
                    op.update(
                        op="deleteResource",
                        resourceKind=baseline[rid]["kind"],
                        targetRid=rid,
                        expectedResourceVersion=baseline[rid]["version"],
                    )
                else:
                    op.update(
                        op="replaceResource" if rid in baseline else "createResource",
                        resourceKind=incoming[rid]["kind"],
                        value=incoming[rid],
                    )
                    if rid in baseline:
                        op.update(targetRid=rid, expectedResourceVersion=baseline[rid]["version"])
                operations.append(op)
            summary = {
                "sourceHash": source_hash,
                "baseVersion": base_version,
                "ontologyVersion": head_version(db),
                "operationCount": len(operations),
                "operationsHash": fingerprint(operations),
            }
            if source_candidate is not None:
                summary["sourceCandidate"] = source_candidate
            if operations and any(
                d["kind"] == "functionSignature"
                and (
                    d.get("trustedImplementation")
                    or any(r.get("trustedImplementation") for r in d.get("releases", []))
                )
                for docs in (baseline, incoming)
                for d in docs.values()
            ):
                candidate = Candidate(baseline, operations)
                if not candidate.schema_errors:
                    packages = trusted_dependencies(
                        candidate.documents[rid]
                        for rid in impact_scope(candidate).resources
                        if rid in candidate.documents
                    )
                    if packages:
                        summary["trustedImplementations"] = packages
            unsupported = unsupported_implementations(incoming)
            if unsupported:
                summary["unsupportedImplementations"] = unsupported
            preview_hash = fingerprint(summary)
            if "previewHash" in data and data["previewHash"] != preview_hash:
                raise DomainError(
                    "IMPORT_PREVIEW_STALE", "文件、基线或实现依赖已变化，请重新预览后生成草稿", 409
                )
            result = {
                "sourceHash": source_hash,
                "candidateSummary": summary,
                "previewHash": preview_hash,
            }
            if not operations:
                return {**result, "changeSet": None, "noOp": True}
            ensure_api_schema(db)
            locators = [op["sourceRefs"][0]["locator"] for op in operations]
            existing = db.execute(
                "SELECT document_json FROM import_evidence WHERE source_id=?", (source_id,)
            ).fetchone()
            if existing:
                locators = sorted(set(locators) | set(json.loads(existing[0])["locators"]))
            db.execute(
                "INSERT INTO import_evidence VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE "
                "SET document_json=excluded.document_json",
                (source_id, canonical_json({"hash": source_hash, "locators": locators})),
            )
            importer = type(self)(
                self.store,
                entry=EntryPoint.IMPORT,
                registry=self.registry,
                evidence_registry=self.evidence_registry,
            )
            cs = importer.create_changeset(
                ctx,
                {
                    "base_version": base_version,
                    "summary": "导入 YAML",
                    "operations": operations,
                    "observations": [{"sourceId": source_id, "sourceHash": source_hash}],
                },
            )
            principal = importer._auth(db, ctx, "models:propose")
            importer._audit(db, ctx, principal, "imported", cs["id"], version=base_version)
            self._reload_import_evidence(db)
            return {**result, "changeSet": cs, "noOp": False}

    def preview_import_yaml(self, ctx: AuthContext, body: dict[str, Any]) -> dict[str, Any]:
        from .reading import ReadService
        from .validation import ValidationService

        evidence = dict(self.evidence_registry)
        try:
            # Like MCP validate_changeset, use real services in a savepoint and
            # roll back the draft, audit, evidence, validation and RID reservations.
            with self.store.transaction() as db:
                self._auth(db, ctx, "models:propose")
                self._auth(db, ctx, "models:validate")
                self._auth(db, ctx, "models:read")
                imported = self.import_yaml(ctx, body, preview=True)
                cs = imported["changeSet"]
                base = imported["candidateSummary"]["baseVersion"]
                if base != head_version(db):
                    raise DomainError(
                        "IMPORT_PREVIEW_STALE", "本体基线已变化，请读取当前版本后重新预览", 409
                    )
                baseline = self._baseline(db, base)
                operations = cs["operations"] if cs else []
                changed = {
                    op.get("targetRid", op.get("value", {}).get("rid")): op for op in operations
                }
                resources: list[dict[str, Any]] = []
                counts = dict.fromkeys(("added", "modified", "deleted", "unchanged"), 0)
                for rid in sorted(baseline.keys() | changed.keys()):
                    op = changed.get(rid)
                    change = (
                        "unchanged"
                        if op is None
                        else "deleted"
                        if op["op"] == "deleteResource"
                        else "modified"
                        if rid in baseline
                        else "added"
                    )
                    document = op.get("value") if op else None
                    document = document or baseline[rid]
                    resources.append({"resource": document, "change": change})
                    counts[change] += 1
                report = None
                if cs:
                    validator = ValidationService(
                        self.store,
                        entry=EntryPoint.IMPORT,
                        registry=self.registry,
                        evidence_registry=self.evidence_registry,
                    )
                    report = validator.validate(ctx, cs["id"], cs["revision"])
                    actual = {doc["rid"]: doc for doc in report["candidate"]}
                    diff_rids = {item["resourceRid"] for item in report["diff"]}
                    for item in resources:
                        rid = item["resource"]["rid"]
                        if rid in diff_rids and rid in actual:
                            item["resource"] = actual[rid]
                            if item["change"] == "unchanged":
                                item["change"] = "modified"
                                counts["unchanged"] -= 1
                                counts["modified"] += 1
                    # Reading through the same public service also checks the
                    # preview caller's actual draft-read capability.
                    ReadService(self.store).changeset(ctx, cs["id"])
                raise _ImportPreview(
                    {
                        **imported,
                        "changeSet": None,
                        "persisted": False,
                        "counts": counts,
                        "resources": resources,
                        "operations": operations,
                        "validation": report,
                        "migrationIssues": migration_issues(
                            report,
                            imported["candidateSummary"].get("unsupportedImplementations", []),
                        ),
                        "diff": report["diff"] if report else [],
                    }
                )
        except _ImportPreview as preview:
            return preview.result
        finally:
            self.evidence_registry = evidence


def _baseline_conflict(rid: str, code: str) -> dict[str, Any]:
    return {"category": "conflicts", "code": code, "resourceRid": rid, "path": "/rid"}


def _located_error(error: DomainError, text: str) -> DomainError:
    details: list[dict[str, Any]] = list(error.details)
    cause = error.__cause__
    mark = getattr(cause, "problem_mark", None)
    if mark is not None:
        details.append({"line": mark.line + 1, "column": mark.column + 1})
    elif isinstance(cause, ValidationError):
        details.extend(
            {
                "path": "/" + "/".join(map(str, e["loc"])),
                "message": "字段、类型或元数据不符合 YAML 包约定",
                **(
                    {"category": "unsupportedImplementations", "code": "FUNCTION_STATE_UNSUPPORTED"}
                    if e["loc"] and e["loc"][-1] == "implementationState"
                    else {}
                ),
            }
            for e in cause.errors(include_input=False, include_url=False)
        )
    elif error.code == "YAML_DUPLICATE_KEY":
        # The main parser has already bounded size/depth and rejected aliases.
        # This inert tree is inspected only to locate a duplicate it rejected.
        def duplicate(node: Node, path: str = "") -> dict[str, Any] | None:
            if isinstance(node, MappingNode):
                seen: set[str] = set()
                for key, value in node.value:
                    if not isinstance(key, ScalarNode):
                        continue
                    name = str(normalize(key.value))
                    child_path = path + "/" + name.replace("~", "~0").replace("/", "~1")
                    if name in seen:
                        return {
                            "key": name,
                            "path": child_path,
                            "line": key.start_mark.line + 1,
                            "column": key.start_mark.column + 1,
                        }
                    seen.add(name)
                    found = duplicate(value, child_path)
                    if found:
                        return found
            elif isinstance(node, SequenceNode):
                for index, child in enumerate(node.value):
                    found = duplicate(child, path + "/" + str(index))
                    if found:
                        return found
            return None

        root = yaml.compose(text, Loader=yaml.BaseLoader)
        found = duplicate(root) if root else None
        if found:
            details.append(found)
    elif error.code == "YAML_UNSAFE" and len(text.encode("utf-8")) <= MAX_BYTES:
        for token in yaml.scan(text):
            if isinstance(
                token, (yaml.tokens.AnchorToken, yaml.tokens.AliasToken, yaml.tokens.TagToken)
            ):
                details.append(
                    {"line": token.start_mark.line + 1, "column": token.start_mark.column + 1}
                )
                break
    elif error.code == "RESOURCE_KIND_DISABLED":
        details.append(
            {
                "path": "/ontology 或 /contracts",
                "message": "含当前尚未开放的原语或精确契约；请使用已开放的子集包",
            }
        )
    return DomainError(error.code, error.message, error.status, details)
