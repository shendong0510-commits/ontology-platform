"""提供领域服务共用的身份、审计、基线和候选定义入口。"""

import json
import sqlite3
from collections.abc import Callable
from typing import Any
from uuid import uuid4

from pydantic import ValidationError

from server.kernel.access.identity import (
    AuthContext,
    EntryPoint,
    Principal,
    authenticate,
    migrate_publish_policy,
)
from server.kernel.governance.history_contracts import (
    check_restored_references,
    historical_definition,
)
from server.kernel.governance.rules import RuleRegistry
from server.kernel.ontology.candidate import Candidate, entities, semantic
from server.kernel.ontology.models import RESOURCE_MODELS
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json
from server.kernel.storage.profile_store import ProfileStore, current_documents, head_version


class ServiceBase:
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
        self.store = store
        self.clock = store.manager.clock
        self.entry = entry
        self.registry = registry or RuleRegistry()
        self.evidence_registry = dict(
            evidence_registry if evidence_registry is not None else {"manual": frozenset({"UI"})}
        )
        # Fault injection belongs to trusted test construction, never a request parameter.
        self._fault_injector = fault_injector
        from server.kernel.storage.api_storage import API_FORMAT, ensure_api_schema
        from server.kernel.storage.binding_storage import (
            BINDING_STORAGE_FORMAT,
            ensure_binding_schema,
        )

        if initialize_schema:
            with store.read() as db:
                markers = dict(
                    db.execute(
                        "SELECT key,value FROM profile_meta WHERE key IN "
                        "('s2FormatVersion','apiFormatVersion','publishPolicy')"
                    )
                )
            if (
                markers.get("s2FormatVersion") == BINDING_STORAGE_FORMAT
                and markers.get("apiFormatVersion") == API_FORMAT
                and "publishPolicy" in markers
            ):
                return
            with store.transaction() as db:
                ensure_binding_schema(db)
                ensure_api_schema(db)
                migrate_publish_policy(db)

    def _auth(self, db: sqlite3.Connection, ctx: AuthContext, operation: str | None) -> Principal:
        return authenticate(db, self.clock, self.store.profile_id, ctx, self.entry, operation)

    def _human_operator(
        self, db: sqlite3.Connection, ctx: AuthContext, operation: str
    ) -> Principal:
        principal = self._auth(db, ctx, operation)
        if principal.role != "operator" or principal.source != "human":
            raise DomainError("OPERATION_FORBIDDEN", "此操作仅限人工操作者", 403)
        return principal

    def _audit(
        self,
        db: sqlite3.Connection,
        ctx: AuthContext,
        principal: Principal,
        operation: str,
        target: str,
        *,
        outcome: str = "ok",
        digest: str | None = None,
        version: int | None = None,
    ) -> None:
        # Deliberately exclude request bodies, token hashes and source-document text.
        db.execute(
            "INSERT INTO audit_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                str(uuid4()),
                principal.actor_id,
                principal.source,
                operation,
                target,
                ctx.request_id,
                timestamp(self.clock),
                outcome,
                canonical_json({"digest": digest, "ontologyVersion": version}),
            ),
        )

    def _baseline(self, db: sqlite3.Connection, version: int) -> dict[str, dict[str, Any]]:
        if version == head_version(db):
            return current_documents(db)
        if version == 0:
            return {}
        row = db.execute(
            "SELECT document_json FROM ontology_commits WHERE ontology_version=?", (version,)
        ).fetchone()
        if row is None:
            raise DomainError("BASE_VERSION_INVALID", "指定的本体基线不存在", 409)
        return {doc["rid"]: doc for doc in json.loads(row[0])["snapshot"]}

    def _evidence_for(
        self, db: sqlite3.Connection, cs: dict[str, Any]
    ) -> dict[str, frozenset[str]]:
        if cs["source"] == "llm":
            from server.kernel.storage.model_storage import job_evidence

            registered = job_evidence(db, cs["id"])
            if registered is not None:
                return registered
        return self.evidence_registry

    def _candidate(self, db: sqlite3.Connection, cs: dict[str, Any]) -> Candidate:
        baseline = self._baseline(db, cs["base_version"])
        if not cs.get("historyRestore"):
            return Candidate(baseline, cs["operations"])
        # The origin is set by the restore service. Draft input cannot claim an
        # archived RID. A later edit may only revive a matching archived entity.
        restored: set[str] = set()
        versions: dict[str, int] = {}
        values = {
            op["value"]["rid"]: op["value"]
            for op in cs["operations"]
            if op["op"] in {"createResource", "replaceResource"}
            and isinstance(op["value"].get("rid"), str)
        }
        for source in cs["historyRestore"]:
            rid = source["rid"]
            if (
                source["deleted"]
                or source["commitVersion"] > cs["base_version"]
                or rid not in values
            ):
                continue
            row = db.execute(
                "SELECT document_json FROM resource_versions WHERE resource_rid=? AND version=?",
                (rid, source["version"]),
            ).fetchone()
            if row is None:
                raise DomainError("RESOURCE_NOT_FOUND", "改动单所选历史版本不存在", 404, [source])
            archive = historical_definition(json.loads(row[0]))
            model = RESOURCE_MODELS[archive["kind"]]
            try:
                proposed = model.model_validate(values[rid]).model_dump()
            except ValidationError:
                continue  # Malformed edits go through the normal candidate schema ledger.
            archived = {d["rid"]: semantic(d) for d, _ in entities(archive)}
            restored.update(
                doc["rid"]
                for doc, _ in entities(proposed)
                if archived.get(doc["rid"]) == semantic(doc)
            )
            if rid in restored and rid not in baseline:
                previous = db.execute(
                    "SELECT MAX(version) FROM resource_versions WHERE resource_rid=? "
                    "AND commit_version<=?",
                    (rid, cs["base_version"]),
                ).fetchone()[0]
                versions[rid] = previous
        candidate = Candidate(
            baseline, cs["operations"], restored_ids=restored, tombstone_versions=versions
        )
        check_restored_references(
            db, candidate, cs["historyRestore"], changed_only="revertedCommitVersion" in cs
        )
        return candidate
