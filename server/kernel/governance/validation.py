"""按候选本体、来源事实和发布规则产出可审阅的校验结果。"""

import sqlite3
from typing import Any
from uuid import uuid4

from server.kernel.access.identity import AuthContext
from server.kernel.functions.function_definitions import trusted_dependencies
from server.kernel.ontology.candidate import Candidate, finding
from server.kernel.ontology.status_consistency import status_suggestions
from server.kernel.ontology.value_edit_checks import stored_edit_value_checks
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint, snapshot
from server.kernel.storage.profile_store import head_version
from server.kernel.storage.records import _load, _save

from .changes import ChangeService
from .check_context import populate_binding_context, required_assets
from .impact import data_impact_scope, impact_scope
from .rules import CheckContext, RuleRegistry
from .state import transition


class ValidationService(ChangeService):
    def _check_context(
        self,
        db: sqlite3.Connection,
        cs: dict[str, Any],
        *,
        review_satisfied: bool | None = None,
        load_data: bool = True,
    ) -> CheckContext:
        from server.kernel.binding.source_reader import RegisteredSourceReader

        identities = {r["rid"]: dict(r) for r in db.execute("SELECT * FROM rid_registry")}
        check = CheckContext(
            self._candidate(db, cs),
            cs["id"],
            cs["base_version"],
            head_version(db),
            identities,
            cs["observations"],
            self._evidence_for(db, cs),
            review_satisfied,
        )
        if not check.candidate.schema_errors:
            scope = impact_scope(check.candidate)
            data_scope = data_impact_scope(check.candidate, scope)
            catalog: dict[str, Any] = {"tables": {}}
            if load_data and data_scope.bindings:
                try:
                    catalog = (
                        RegisteredSourceReader(self.store)
                        .snapshot(required_assets(check, data_scope), allow_uninitialized=True)
                        .catalog
                    )
                except DomainError as exc:
                    if exc.code != "ASSET_CATALOG_UNINITIALIZED":
                        raise
            populate_binding_context(
                check,
                catalog,
                scope=scope,
                data_scope=data_scope,
                unavailable=None if load_data else "实际数据在候选试读的来源快照中检查",
            )
            candidate = check.candidate
            packages = trusted_dependencies(
                candidate.documents[rid] for rid in scope.resources if rid in candidate.documents
            )
            if packages:
                candidate.external_dependencies["trustedImplementations"] = packages
            issues, dependencies = stored_edit_value_checks(db, candidate.base, candidate.documents)
            check.value_edit_findings = [
                finding(rid, path, message) for rid, path, message in issues
            ]
            if dependencies:
                candidate.external_dependencies["valueTypeEdits"] = dependencies
            else:
                check.rule_skips["VALUE_EDIT_CONTRACT"] = "本次未选择新的精确值类型引用"
        if cs["source"] == "llm":
            from server.kernel.storage.model_storage import job_input_dependencies

            model_inputs = job_input_dependencies(db, cs["id"])
            if model_inputs:
                check.candidate.external_dependencies["modelInputs"] = model_inputs
        return check

    def _report_data(
        self, cs: dict[str, Any], check: CheckContext, registry: RuleRegistry | None = None
    ) -> dict[str, Any]:
        registry = registry or self.registry
        c = check.candidate
        ledger = registry.evaluate(check)
        digest = self._digest(cs, c, check.evidence_registry, registry.version)
        checked_at = timestamp(self.clock)
        report = {
            "id": str(uuid4()),
            "changeSetId": cs["id"],
            "revision": cs["revision"],
            "base_version": cs["base_version"],
            "ruleSetVersion": registry.version,
            "candidateHash": c.candidate_hash,
            "diffHash": c.diff_hash,
            "dependencyHash": c.dependency_hash,
            "digest": digest,
            "createdAt": checked_at,
            "ledger": ledger,
            "candidate": snapshot(c.documents),
            "diff": c.changes,
            "impactScope": check.impact,
            "statusSuggestions": [] if c.schema_errors else status_suggestions(c.documents),
            "unaffectedDataHealth": {
                "endpoint": "/diagnostics",
                "message": "本次校验范围外的挂接数据健康请查看 GET /diagnostics",
            },
            "bindingChecks": [
                {**r, "checkedAt": checked_at} for r in check.binding_reports.values()
            ],
            "valid": not any(r["status"] == "failed" and r["severity"] == "Error" for r in ledger),
        }
        for result in ledger:
            result["runId"] = report["id"]
        return report

    def _report(
        self, db: sqlite3.Connection, cs: dict[str, Any], check: CheckContext
    ) -> dict[str, Any]:
        registry = self.registry
        if cs.get("validationRun") and check.review_satisfied:
            previous = _load(db, "validation_runs", cs["validationRun"])
            registry = registry.for_report(previous["ruleSetVersion"])
        report = self._report_data(cs, check, registry)
        db.execute(
            "INSERT INTO validation_runs VALUES (?, ?, ?, ?, ?)",
            (report["id"], cs["id"], cs["revision"], registry.version, canonical_json(report)),
        )
        db.executemany(
            "INSERT INTO rule_results VALUES (?, ?, ?)",
            [(report["id"], result["id"], canonical_json(result)) for result in report["ledger"]],
        )
        return report

    def changeset_status_suggestions(self, ctx: AuthContext, changeset_id: str) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            cs = _load(db, "changesets", changeset_id)
            candidate = self._candidate(db, cs)
            return {
                "changeSetId": cs["id"],
                "revision": cs["revision"],
                "base_version": cs["base_version"],
                "candidateHash": candidate.candidate_hash,
                "statusSuggestions": []
                if candidate.schema_errors
                else status_suggestions(candidate.documents),
                "schemaErrors": candidate.schema_errors,
                "note": "只读建议；须由作者加入同一改动单，仍须通过 ACTIVE_BREAKING 与人审门",
            }

    def _digest(
        self,
        cs: dict[str, Any],
        c: Candidate,
        evidence_registry: dict[str, frozenset[str]] | None = None,
        rule_version: str | None = None,
    ) -> str:
        return fingerprint(
            {
                "revision": cs["revision"],
                "base_version": cs["base_version"],
                "candidateHash": c.candidate_hash,
                "diffHash": c.diff_hash,
                "dependencyHash": c.dependency_hash,
                "ruleSetVersion": rule_version or self.registry.version,
                "operations": cs["operations"],
                "observations": cs["observations"],
                **({"historyRestore": cs["historyRestore"]} if cs.get("historyRestore") else {}),
                "summary": cs["summary"],
                "evidenceRegistry": {
                    key: sorted(locations)
                    for key, locations in (
                        evidence_registry
                        if evidence_registry is not None
                        else self.evidence_registry
                    ).items()
                },
            }
        )

    def validate(self, ctx: AuthContext, changeset_id: str, revision: int) -> dict[str, Any]:
        report: dict[str, Any] = {}
        error: DomainError | None = None
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:validate")
            cs = _load(db, "changesets", changeset_id)
            self._revision(cs, revision)
            if cs["state"] == "validated":
                error = self._stale(db, ctx, principal, cs)
                if error is None:
                    report = self._valid_report(db, cs)
            else:
                transition(cs["state"], "validate_ok")
                error = self._stale(db, ctx, principal, cs)
                if error is None:
                    report = self._report(db, cs, self._check_context(db, cs))
                    cs["state"] = transition(
                        cs["state"], "validate_ok" if report["valid"] else "validate_error"
                    )
                    cs.update(
                        validationRun=report["id"],
                        candidateHash=report["candidateHash"],
                        diffHash=report["diffHash"],
                        digest=report["digest"],
                        updatedAt=timestamp(self.clock),
                    )
                    _save(db, "changesets", cs)
                    self._audit(
                        db,
                        ctx,
                        principal,
                        "validated",
                        cs["id"],
                        outcome="valid" if report["valid"] else "invalid",
                        digest=cs["digest"],
                    )
        if error:
            raise error
        return report

    def _valid_report(self, db: sqlite3.Connection, cs: dict[str, Any]) -> dict[str, Any]:
        if not cs["validationRun"]:
            raise DomainError("APPROVAL_STALE", "校验已失效，请撤回或改稿后重新校验", 409)
        report = _load(db, "validation_runs", cs["validationRun"])
        check = self._check_context(db, cs)
        registry = self.registry.for_report(report["ruleSetVersion"])
        if (
            not report["valid"]
            or report["revision"] != cs["revision"]
            or report["ruleSetVersion"] != registry.version
            or report["dependencyHash"] != check.candidate.dependency_hash
            or report["candidateHash"] != check.candidate.candidate_hash
            or report["diffHash"] != check.candidate.diff_hash
            or report["digest"] != cs["digest"]
            or report["digest"]
            != self._digest(cs, check.candidate, check.evidence_registry, registry.version)
        ):
            raise DomainError("APPROVAL_STALE", "候选、依赖或规则版本已变，请重新校验送审", 409)
        return report
