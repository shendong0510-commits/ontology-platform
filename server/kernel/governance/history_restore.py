"""依据当前本体将选定的历史定义写入新改动单。"""

import json
import sqlite3
from typing import Any

from server.kernel.access.identity import AuthContext
from server.kernel.ontology.candidate import semantic
from server.kernel.ontology.models import parse_draft
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.profile_store import current_documents, head_version
from server.kernel.storage.records import _save

from .commit_revert import inverse_definition
from .history_contracts import historical_definition
from .validation import ValidationService


def _source(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "rid": row["resource_rid"],
        "version": row["version"],
        "commitVersion": row["commit_version"],
        "hash": row["hash"],
        "deleted": bool(row["deleted"]),
    }


def _operation(
    current: dict[str, Any] | None, desired: dict[str, Any] | None, rationale: str
) -> dict[str, Any]:
    resource = current if current is not None else desired
    assert resource is not None
    op = {
        "opId": resource["rid"],
        "resourceKind": resource["kind"],
        "rationale": rationale,
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
    }
    if current is not None:
        op.update(targetRid=current["rid"], expectedResourceVersion=current["version"])
    if desired is None:
        op["op"] = "deleteResource"
    else:
        op.update(op="replaceResource" if current is not None else "createResource", value=desired)
    return op


class HistoryRestoreService(ValidationService):
    def _restore_plan(
        self, db: sqlite3.Connection, selections: list[dict[str, Any]]
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        if not 1 <= len(selections) <= 500 or len({s["rid"] for s in selections}) != len(
            selections
        ):
            raise DomainError("SCHEMA_INVALID", "请选择 1–500 个资源，每个资源只选一个版本")
        live = current_documents(db)
        operations = []
        sources = []
        for item in sorted(selections, key=lambda s: s["rid"]):
            rid, version = item["rid"], item["version"]
            row = db.execute(
                "SELECT * FROM resource_versions WHERE resource_rid=? AND version=?", (rid, version)
            ).fetchone()
            if row is None:
                raise DomainError(
                    "RESOURCE_NOT_FOUND",
                    "所选资源版本不存在，请重新加载当前档案的历史列表",
                    404,
                    [item],
                )
            sources.append(_source(row))
            desired = (
                None if row["deleted"] else historical_definition(json.loads(row["document_json"]))
            )
            current = live.get(rid)
            if (semantic(desired) if desired else None) != (semantic(current) if current else None):
                operations.append(_operation(current, desired, f"恢复资源版本 {version}"))
        return self._history_preview(db, operations, sources)

    def _revert_plan(
        self, db: sqlite3.Connection, version: int
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        row = db.execute(
            "SELECT document_json FROM ontology_commits WHERE ontology_version=?", (version,)
        ).fetchone()
        if row is None:
            raise DomainError("RESOURCE_NOT_FOUND", "本体提交不存在", 404)
        commit = json.loads(row[0])
        changes = commit.get("changes")
        if changes is None:
            old = self._baseline(db, commit["parentVersion"])
            new = {doc["rid"]: doc for doc in commit["snapshot"]}
            changes = [
                {"rid": rid, "before": old.get(rid), "after": new.get(rid)}
                for rid in sorted(old.keys() | new.keys())
                if old.get(rid) != new.get(rid)
            ]
        live = current_documents(db)
        operations, sources, conflicts = [], [], []
        for change in changes:
            rid = change["rid"]
            current = live.get(rid)
            desired, issues = inverse_definition(rid, change["before"], change["after"], current)
            conflicts.extend(issues)
            if issues or (semantic(desired) if desired else None) == (
                semantic(current) if current else None
            ):
                continue
            operations.append(_operation(current, desired, f"撤销本体 v{version} 的提交"))
            if change["before"] is not None and desired is not None:
                source = db.execute(
                    "SELECT * FROM resource_versions WHERE resource_rid=? AND commit_version<? "
                    "ORDER BY commit_version DESC LIMIT 1",
                    (rid, version),
                ).fetchone()
                if source is None:
                    raise DomainError(
                        "HISTORY_VERSION_UNSUPPORTED",
                        "该提交缺少变更前的资源修订",
                        422,
                        [{"rid": rid}],
                    )
                sources.append(_source(source))
        return self._history_preview(
            db, operations, sources, revert_commit=version, conflicts=conflicts
        )

    def _history_preview(
        self,
        db: sqlite3.Connection,
        operations: list[dict[str, Any]],
        sources: list[dict[str, Any]],
        *,
        revert_commit: int | None = None,
        conflicts: list[dict[str, Any]] | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        base = head_version(db)
        draft = parse_draft(
            {
                "base_version": base,
                "summary": f"撤销本体 v{revert_commit} 的提交"
                if revert_commit
                else "恢复选定的历史定义",
                "operations": operations,
            }
        )
        candidate = {
            **draft,
            "id": "history-preview",
            "source": "human",
            "revision": 1,
            "historyRestore": sources,
        }
        if revert_commit is not None:
            candidate["revertedCommitVersion"] = revert_commit
        context = self._check_context(db, candidate)
        report = self._report_data(candidate, context)
        issues = [
            finding
            for rule in report["ledger"]
            if rule["status"] == "failed" and rule["severity"] == "Error"
            for finding in rule["findings"]
        ]
        issues = (conflicts or []) + issues
        summary = {
            "base_version": base,
            "selections": sources,
            "diff": report["diff"],
            "issues": issues,
            "noOp": not conflicts and (not operations or not report["diff"]),
            "valid": bool(report["valid"]) and not conflicts,
            "impactScope": report["impactScope"],
        }
        if revert_commit is not None:
            summary["revertedCommitVersion"] = revert_commit
        summary["previewHash"] = fingerprint(
            {
                "profile": self.store.profile_id,
                "sources": sources,
                **({"revertedCommitVersion": revert_commit} if revert_commit is not None else {}),
                "digest": report["digest"],
                "issues": issues,
            }
        )
        return summary, draft

    def preview_restore(self, ctx: AuthContext, selections: list[dict[str, Any]]) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return self._restore_plan(db, selections)[0]

    def preview_revert(self, ctx: AuthContext, version: int) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return self._revert_plan(db, version)[0]

    def create_restore(
        self, ctx: AuthContext, request: dict[str, Any], *, revert_commit: int | None = None
    ) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:propose")
            self._auth(db, ctx, "models:read")
            if principal.source != "human" or principal.role != "operator":
                raise DomainError("OPERATION_FORBIDDEN", "历史恢复须使用人工建模身份", 403)
            preview, draft = (
                self._revert_plan(db, revert_commit)
                if revert_commit is not None
                else self._restore_plan(db, request["selections"])
            )
            if (
                request["base_version"] != preview["base_version"]
                or request["previewHash"] != preview["previewHash"]
            ):
                raise DomainError(
                    "RESTORE_PREVIEW_STALE",
                    "所选版本、当前基线或依赖已变化，请重新预览",
                    409,
                    [{"currentVersion": preview["base_version"]}],
                )
            if not preview["valid"]:
                raise DomainError(
                    "VALIDATION_FAILED",
                    "无法生成改动单，请检查预览中的冲突和依赖",
                    422,
                    preview["issues"],
                )
            if preview["noOp"]:
                raise DomainError("RESTORE_NO_CHANGES", "当前定义已经符合预览目标", 409)
            cs = self.create_changeset(ctx, draft)
            cs["historyRestore"] = preview["selections"]
            if revert_commit is not None:
                cs["revertedCommitVersion"] = revert_commit
            _save(db, "changesets", cs)
            self._audit(
                db,
                ctx,
                principal,
                "historyCommitRevertDraftCreated"
                if revert_commit is not None
                else "historyRestoreDraftCreated",
                cs["id"],
                version=preview["base_version"],
                digest=preview["previewHash"],
            )
            return {"changeSet": cs, "previewHash": preview["previewHash"]}
