"""合并已审批改动或直接发布，原子写入定义与历史。"""

import json
import sqlite3
from typing import Any

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.binding.binding_runtime import save_check
from server.kernel.ontology.candidate import references
from server.kernel.ontology.models import body_fields, object_properties
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint, snapshot
from server.kernel.storage.profile_store import head_version, insert_contract
from server.kernel.storage.records import _load, _save

from .history_contracts import exact_contracts
from .reviews import ReviewService
from .rules import CheckContext
from .state import transition

FAULT_POINTS = (
    "after_commit",
    "after_current",
    "after_history",
    "after_references",
    "after_proposal",
    "after_audit",
    "before_commit",
)


class MergeService(ReviewService):
    def _fault(self, point: str) -> None:
        if self._fault_injector:
            self._fault_injector(point)

    def merge(
        self,
        ctx: AuthContext,
        changeset_id: str,
        body: dict[str, Any],
        *,
        proposal_id: str | None = None,
    ) -> dict[str, Any]:
        commit: dict[str, Any] = {}
        error: DomainError | None
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:merge")
            data = body_fields(body, {"digest"})
            cs = _load(db, "changesets", changeset_id)
            transition(cs["state"], "merge_ok")
            self._require_active_proposal(cs, proposal_id)
            error = self._stale(db, ctx, principal, cs, merging=True)
            if error is None:
                db.execute("SAVEPOINT merge_publication")
                try:
                    error, commit = self._merge_candidate(
                        db, ctx, principal, cs, data.get("digest")
                    )
                except DomainError as exc:
                    if exc.code != "APPROVAL_STALE":
                        raise
                    # A late asset change must roll back every publication artifact while
                    # retaining the invalidated approval in the surrounding ontology transaction.
                    db.execute("ROLLBACK TO SAVEPOINT merge_publication")
                    cs = _load(db, "changesets", changeset_id)
                    cs["state"] = transition(cs["state"], "merge_invalid")
                    self._proposal_status(db, cs, "withdrawn")
                    self._clear_validation(cs)
                    cs.update(activeProposal=None, updatedAt=timestamp(self.clock))
                    _save(db, "changesets", cs)
                    self._audit(db, ctx, principal, "invalid", cs["id"], outcome="rejected")
                    error = exc
                finally:
                    db.execute("RELEASE SAVEPOINT merge_publication")
        # State-changing refusals must commit their stale/invalid records before raising.
        if error:
            raise error
        return commit

    def _merge_candidate(
        self,
        db: sqlite3.Connection,
        ctx: AuthContext,
        principal: Principal,
        cs: dict[str, Any],
        supplied_digest: Any,
    ) -> tuple[DomainError | None, dict[str, Any]]:
        proposal = _load(db, "proposals", cs["activeProposal"])
        approvals = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT document_json FROM reviews WHERE proposal_id=?", (proposal["id"],)
            )
        ]
        valid_approval = (
            proposal["status"] == "approved"
            and proposal["digest"] == cs["digest"]
            and proposal["revision"] == cs["revision"]
            and any(
                r["decision"] == "approve"
                and r["digest"] == cs["digest"]
                and r["reviewerId"] != cs["actorId"]
                for r in approvals
            )
        )
        if supplied_digest != cs["digest"] or not valid_approval:
            return DomainError("APPROVAL_REQUIRED", "缺少与当前内容绑定的批准", 409), {}
        check = self._check_context(db, cs, review_satisfied=valid_approval)
        report = self._report(db, cs, check)
        try:
            self._valid_report(db, cs)
            if report["digest"] != cs["digest"]:
                raise DomainError("APPROVAL_STALE", "合并重验摘要已变化", 409)
        except DomainError as exc:
            if exc.code != "APPROVAL_STALE":
                raise
            error: DomainError | None = exc
        else:
            error = (
                None
                if report["valid"]
                else DomainError(
                    "VALIDATION_FAILED",
                    "合并重验失败，请修改后重新送审",
                    422,
                    [
                        f
                        for r in report["ledger"]
                        for f in r["findings"]
                        if r["severity"] == "Error"
                    ],
                )
            )
        if error:
            cs["state"] = transition(cs["state"], "merge_invalid")
            self._proposal_status(db, cs, "withdrawn")
            self._clear_validation(cs)
            cs.update(activeProposal=None, updatedAt=timestamp(self.clock))
            _save(db, "changesets", cs)
            self._audit(db, ctx, principal, "invalid", cs["id"], outcome="rejected")
            return error, {}
        approval = next(
            r
            for r in approvals
            if r["decision"] == "approve"
            and r["digest"] == cs["digest"]
            and r["reviewerId"] != cs["actorId"]
        )
        publication = {
            "policy": "reviewed",
            "publisherId": principal.actor_id,
            "reviewId": approval["id"],
            "comment": approval.get("comment", ""),
        }
        return None, self._commit_candidate(db, ctx, principal, cs, check, report, publication)

    def _commit_candidate(
        self,
        db: sqlite3.Connection,
        ctx: AuthContext,
        principal: Principal,
        cs: dict[str, Any],
        check: CheckContext,
        report: dict[str, Any],
        publication: dict[str, Any],
    ) -> dict[str, Any]:
        c = check.candidate
        previous = head_version(db)
        version = previous + 1
        commit = {
            "ontologyVersion": version,
            "parentVersion": previous,
            "changeSetId": cs["id"],
            "actorId": principal.actor_id,
            "digest": cs["digest"],
            "createdAt": timestamp(self.clock),
            "snapshot": snapshot(c.documents),
            "changes": [
                {"rid": rid, "before": c.base.get(rid), "after": c.documents.get(rid)}
                for rid in sorted(c.writes)
            ],
            "validationRun": report["id"],
            "publication": publication,
        }
        db.execute(
            "INSERT INTO ontology_commits VALUES (?, ?, ?, ?)",
            (version, previous, cs["id"], canonical_json(commit)),
        )
        self._fault("after_commit")
        history_rows = []
        for rid in sorted(c.writes):
            deleted = rid in c.deleted
            document = c.documents.get(rid)
            if document is None:
                document = json.loads(canonical_json(c.base[rid]))
                document["version"] += 1
                for prop in object_properties(document):
                    prop["version"] = document["version"]
            if not deleted:
                for key, contract in exact_contracts(document):
                    insert_contract(db, rid, key, contract)
            encoded, content_hash = canonical_json(document), fingerprint(document)
            db.execute(
                "INSERT INTO resources VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(rid) "
                "DO UPDATE SET api_name=excluded.api_name, version=excluded.version, "
                "document_json=excluded.document_json, hash=excluded.hash, "
                "deleted=excluded.deleted",
                (
                    rid,
                    document["kind"],
                    document["apiName"],
                    document["version"],
                    encoded,
                    content_hash,
                    int(deleted),
                ),
            )
            history_rows.append(
                (rid, document["version"], encoded, content_hash, int(deleted), version)
            )
        self._fault("after_current")
        db.executemany("INSERT INTO resource_versions VALUES (?, ?, ?, ?, ?, ?)", history_rows)
        self._fault("after_history")
        db.execute("DELETE FROM reference_index")
        db.executemany(
            "INSERT INTO reference_index VALUES (?, ?, ?, ?)",
            [
                (r["sourceRid"], r["path"], r["targetRid"], r["targetVersion"])
                for r in references(c.documents)
            ],
        )
        db.execute("DELETE FROM name_registry")
        db.executemany(
            "INSERT INTO name_registry VALUES (?, ?)",
            [(doc["apiName"], rid) for rid, doc in c.documents.items()],
        )
        db.execute("UPDATE profile_meta SET value=? WHERE key='ontologyVersion'", (str(version),))
        self._fault("after_references")
        for binding_report in check.binding_reports.values():
            save_check(db, binding_report, self.clock)
        if publication["policy"] == "reviewed":
            self._proposal_status(db, cs, "merged")
        cs.update(
            state="merged",
            updatedAt=timestamp(self.clock),
            mergedVersion=version,
        )
        _save(db, "changesets", cs)
        self._fault("after_proposal")
        event = "publishedDirect" if publication["policy"] == "direct" else "merged"
        self._audit(db, ctx, principal, event, cs["id"], digest=cs["digest"], version=version)
        self._fault("after_audit")
        # Token expiry is checked again before commit, using the same injectable clock.
        self._fault("before_commit")
        if c.external_dependencies:
            fresh = self._check_context(db, cs)
            if fresh.candidate.dependency_hash != c.dependency_hash:
                if publication["policy"] == "direct":
                    raise DomainError("PUBLISH_DIGEST_MISMATCH", "来源已变化，请重新检查", 409)
                raise DomainError("APPROVAL_STALE", "提交前依赖已变化，旧批准失效", 409)
        if publication["policy"] == "direct":
            self._human_operator(db, ctx, "models:publish")
        else:
            self._auth(db, ctx, "models:merge")
        return commit

    @staticmethod
    def _policy(db: sqlite3.Connection) -> str:
        row = db.execute("SELECT value FROM profile_meta WHERE key='publishPolicy'").fetchone()
        # 旧档案保留原有的双人审阅要求。
        return str(row[0]) if row else "reviewed"

    def publish_settings(self, ctx: AuthContext) -> dict[str, str]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return {"publishPolicy": self._policy(db)}

    def set_publish_policy(self, ctx: AuthContext, policy: str) -> dict[str, str]:
        with self.store.transaction() as db:
            actor = self._human_operator(db, ctx, "profiles:configure")
            if policy not in {"direct", "reviewed"}:
                raise DomainError("SCHEMA_INVALID", "请选择单人直发或双人审阅")
            if self._policy(db) != policy:
                db.execute(
                    "INSERT OR REPLACE INTO profile_meta VALUES ('publishPolicy',?)", (policy,)
                )
                self._audit(
                    db, ctx, actor, "publishPolicyChanged", self.store.profile_id, outcome=policy
                )
            return {"publishPolicy": policy}

    def check_publication(
        self, ctx: AuthContext, identity: str, revision: int | None = None
    ) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:validate")
            cs = _load(db, "changesets", identity)
            if revision is not None:
                self._revision(cs, revision)
            report = self._report_data(cs, self._check_context(db, cs))
            return {
                "revision": cs["revision"],
                "base_version": cs["base_version"],
                "headVersion": head_version(db),
                "digest": report["digest"],
                "valid": report["valid"],
                "diff": report["diff"],
                "impact": report["impactScope"],
                "errors": self._failed_checks(report, "Error"),
                "warnings": self._failed_checks(report, "Warning"),
                "advisories": self._failed_checks(report, "Advisory"),
                "publishPolicy": self._policy(db),
            }

    @staticmethod
    def _failed_checks(report: dict[str, Any], severity: str) -> list[dict[str, Any]]:
        return [
            {"ruleId": entry["id"], "findings": entry["findings"]}
            for entry in report["ledger"]
            if entry["severity"] == severity and entry["status"] == "failed"
        ]

    def publish(self, ctx: AuthContext, identity: str, body: dict[str, Any]) -> dict[str, Any]:
        with self.store.transaction() as db:
            actor = self._human_operator(db, ctx, "models:publish")
            self._auth(db, ctx, "models:validate")
            if self._policy(db) != "direct":
                raise DomainError("REVIEW_REQUIRED", "请送审，由另一位审阅者批准", 409)
            cs = _load(db, "changesets", identity)
            self._revision(cs, body.get("revision"))
            if cs["base_version"] != head_version(db):
                raise DomainError("BASE_VERSION_STALE", "基线已变化，请先对齐改动单", 409)
            if cs["state"] not in {"draft", "validated", "invalid", "rejected"}:
                raise DomainError("STATE_TRANSITION_INVALID", "当前状态无法直发", 409)
            check = self._check_context(db, cs)
            report = self._report(db, cs, check)
            if report["digest"] != body["digest"]:
                raise DomainError("PUBLISH_DIGEST_MISMATCH", "内容已变化，请重新检查", 409)
            if not report["valid"]:
                raise DomainError(
                    "VALIDATION_FAILED",
                    "请修正校验错误后重试",
                    422,
                    self._failed_checks(report, "Error"),
                )
            warnings = self._failed_checks(report, "Warning")
            ids = sorted(item["ruleId"] for item in warnings)
            if sorted(body["acknowledgedWarnings"]) != ids:
                raise DomainError("WARNING_ACK_REQUIRED", "请逐项确认当前警告", 409, warnings)
            cs.update(
                digest=report["digest"],
                validationRun=report["id"],
                candidateHash=report["candidateHash"],
                diffHash=report["diffHash"],
            )
            publication = {
                "policy": "direct",
                "publisherId": actor.actor_id,
                "comment": body["comment"],
                "acknowledgedWarnings": ids,
            }
            return self._commit_candidate(db, ctx, actor, cs, check, report, publication)
