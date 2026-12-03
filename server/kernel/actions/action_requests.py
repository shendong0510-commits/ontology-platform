"""记录行动预览、请求、独立审阅和状态流转。"""

import json
import sqlite3
from typing import Any
from uuid import uuid4

from server.kernel.access.identity import (
    AuthContext,
    EntryPoint,
    Principal,
    principal_from_token_row,
)
from server.kernel.binding.materialized_runtime import action_transaction
from server.kernel.objects.object_reader import ObjectReader
from server.kernel.service import OntologyService
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json

from .action_log import attach_receipts
from .action_preview import criteria_changed, preview_action


def _table(db: sqlite3.Connection) -> None:
    db.execute(
        """CREATE TABLE IF NOT EXISTS action_requests (
           preview_id TEXT PRIMARY KEY, proposal_id TEXT UNIQUE, author_id TEXT NOT NULL,
           token_id TEXT NOT NULL, document_json TEXT NOT NULL)"""
    )


def _human(actor: Principal, *roles: str) -> None:
    if actor.source != "human" or actor.role not in roles:
        raise DomainError("OPERATION_FORBIDDEN", "此操作限已获授权的人工操作者或审阅者", 403)


def _missing() -> DomainError:
    return DomainError("ACTION_REQUEST_NOT_FOUND", "行动请求或预览不存在", 404)


def _present(doc: dict[str, Any], actor: Principal) -> dict[str, Any]:
    doc = {k: v for k, v in doc.items() if k not in {"indexVersions", "planDigest"}}
    # A reviewer may read the submitted evidence with fewer asset permissions than its author.
    if "assets:read" not in actor.operations:
        for ref in doc["objects"]:
            for field in ("bindingRid", "bindingVersion"):
                ref["sourceState"].pop(field, None)
    return doc


def _save(db: sqlite3.Connection, doc: dict[str, Any]) -> None:
    db.execute(
        "UPDATE action_requests SET proposal_id=?, document_json=? WHERE preview_id=?",
        (doc.get("id"), canonical_json(doc, metadata_aliases=False), doc["previewId"]),
    )


class ActionRequests:
    def __init__(self, service: OntologyService) -> None:
        self.service = service
        self.store = service.store

    def preview(
        self, ctx: AuthContext, name: str, parameters: dict[str, Any], *, save: bool
    ) -> dict[str, Any]:
        operation = "actions:preview" if save else "actions:validate"
        with action_transaction(self.store) as db:
            actor = self.service._auth(db, ctx, operation)
            _human(actor, "operator")
            doc = preview_action(self.service, db, actor, name, parameters)
            if save:
                _table(db)
                doc.update(
                    previewId=str(uuid4()),
                    status="previewed",
                    proposedBy=actor.actor_id,
                    previewedAt=timestamp(self.service.clock),
                )
                db.execute(
                    "INSERT INTO action_requests VALUES (?,NULL,?,?,?)",
                    (
                        doc["previewId"],
                        actor.actor_id,
                        actor.token_id,
                        canonical_json(doc, metadata_aliases=False),
                    ),
                )
            return _present(doc, actor)

    def _refresh(
        self,
        db: sqlite3.Connection,
        row: sqlite3.Row,
        doc: dict[str, Any],
        *,
        snapshots: list[ObjectReader] | None = None,
        submitting: bool = False,
    ) -> None:
        if doc["status"] in {"expired", "rejected", "executed", "undone"}:
            return
        token = db.execute("SELECT * FROM tokens WHERE id=?", (row["token_id"],)).fetchone()
        reason = None
        try:
            author = principal_from_token_row(
                db,
                self.service.clock,
                self.store.profile_id,
                token,
                EntryPoint.HUMAN,
                "actions:propose" if row["proposal_id"] else "actions:preview",
            )
            _human(author, "operator")
            # Check the definition first so a changed parameter shape also has a clear stale reason.
            current = db.execute(
                "SELECT version, deleted FROM resources WHERE rid=?", (doc["actionRid"],)
            ).fetchone()
            if not current or current["deleted"] or current["version"] != doc["definitionVersion"]:
                reason = {"code": "ACTION_DEFINITION_CHANGED", "message": "行动定义版本已改变"}
            elif not doc.get("implementationVersion"):
                reason = {
                    "code": "ACTION_IMPLEMENTATION_CHANGED",
                    "message": "旧预览缺少规则实现版本",
                }
            else:
                live = preview_action(
                    self.service,
                    db,
                    author,
                    doc["actionType"],
                    doc["parameters"],
                    snapshots=snapshots,
                    include_definition_snapshot=False,
                    bound_submission=doc.get("submissionContext"),
                )
                bound = doc.get("function", {})
                actual = live.get("function", {})
                if live["implementationVersion"] != doc["implementationVersion"] or any(
                    bound.get(k) != actual.get(k)
                    for k in (
                        "implementation",
                        "activeImplementationVersion",
                        "functionDefinitionVersion",
                    )
                ):
                    reason = {"code": "ACTION_IMPLEMENTATION_CHANGED", "message": "规则实现已改变"}
                elif live["planDigest"] != doc.get("planDigest", doc["digest"]):
                    changed = [o["objectVersion"] for o in live["objects"]] != [
                        o["objectVersion"] for o in doc["objects"]
                    ]
                    if (
                        submitting
                        and not changed
                        and (doc["submittable"] and not live["submittable"])
                    ):
                        raise criteria_changed(live["criteria"])
                    reason = (
                        {"code": "ACTION_OBJECT_CHANGED", "message": "引用对象的版本已改变"}
                        if changed
                        else {
                            "code": "ACTION_CONDITIONS_CHANGED",
                            "message": "提交条件或规则结果已改变",
                        }
                    )
        except DomainError as exc:
            # A temporary source outage does not permanently invalidate a still-verifiable request.
            if exc.code not in {
                "TOKEN_INVALID",
                "OPERATION_FORBIDDEN",
                "OBJECT_NOT_FOUND",
                "RESOURCE_NOT_FOUND",
                "OBJECT_EDITS_DISABLED",
                "OBJECT_EDIT_LINK_FIELD_UNSUPPORTED",
                "OBJECT_TYPE_UNBOUND",
                "BINDING_DISABLED",
                "ACTION_TYPE_NOT_FOUND",
                "ACTION_PARAMETER_INVALID",
                "ACTION_VALUE_INVALID",
                "ACTION_CONDITION_INVALID",
                "ACTION_ASSIGNMENT_CONFLICT",
                "OBJECT_ALREADY_EXISTS",
                "OBJECT_EDIT_REQUIRED",
                "OBJECT_EDIT_VALUE_INVALID",
                "OBJECT_EDIT_FIELD_INVALID",
                "OBJECT_EDIT_KEY_INVALID",
                "LINK_EDIT_STALE",
                "LINK_EDIT_ENDPOINT_MISSING",
                "LINK_EDIT_ALREADY_EXISTS",
                "LINK_EDIT_NOT_FOUND",
                "LINK_EDIT_MODE_INVALID",
                "LINK_EDITS_DISABLED",
                "LINK_TYPE_UNBOUND",
                "QUERY_SELECT_FIELDS",
                "FUNCTION_IMPLEMENTATION_CHANGED",
                "FUNCTION_IMPLEMENTATION_UNAVAILABLE",
                "FUNCTION_REFERENCE_INVALID",
                "FUNCTION_TYPE_MISMATCH",
                "FUNCTION_EMPTY_SET",
                "FUNCTION_DIVISION_BY_ZERO",
                "FUNCTION_BUDGET_EXCEEDED",
                "FUNCTION_ROW_LIMIT_EXCEEDED",
                "FUNCTION_RELATION_CYCLE",
            } and not (
                doc.get("propertyInputs")
                and exc.code
                in {
                    "READ_MODEL_SOURCE_CHANGED",
                    "BINDING_STALE",
                    "BINDING_INVALID",
                }
            ):
                raise
            reason = {"code": exc.code, "message": exc.message}
        if reason is not None:
            doc.update(
                status="expired", expiredAt=timestamp(self.service.clock), staleReason=reason
            )
            _save(db, doc)

    @staticmethod
    def _stale(doc: dict[str, Any]) -> DomainError:
        return DomainError(
            "ACTION_PREVIEW_STALE", "预览已过期，请重新预览", 409, details=[doc["staleReason"]]
        )

    def submit(self, ctx: AuthContext, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        with action_transaction(self.store) as db:
            actor = self.service._auth(db, ctx, "actions:propose")
            _human(actor, "operator")
            _table(db)
            row = db.execute(
                "SELECT * FROM action_requests WHERE preview_id=? AND token_id=?",
                (spec["previewId"], actor.token_id),
            ).fetchone()
            if not row:
                raise _missing()
            doc: dict[str, Any] = json.loads(row["document_json"])
            if doc["actionType"] != name:
                raise _missing()
            if doc["digest"] != spec["digest"]:
                raise DomainError("ACTION_DIGEST_MISMATCH", "提交摘要与预览不一致", 409)
            first_submission = row["proposal_id"] is None
            submission = doc.get("submissionContext")
            previous_reads: list[ObjectReader] = []
            self._refresh(
                db,
                row,
                doc,
                submitting=first_submission,
                snapshots=previous_reads if first_submission and submission else None,
            )
            if doc["status"] != "expired":
                if not doc["submittable"]:
                    raise DomainError(
                        "ACTION_CONDITIONS_FAILED",
                        "未满足行动提交条件",
                        422,
                        details=[c for c in doc["criteria"] if not c["passed"]],
                    )
                if first_submission:
                    submitted_at = timestamp(self.service.clock)
                    if submission:
                        # Action timestamp values use millisecond precision.
                        submitted_at = submitted_at[:23] + "Z"
                        if submitted_at != submission["submittedAt"]:
                            live = preview_action(
                                self.service,
                                db,
                                actor,
                                name,
                                doc["parameters"],
                                include_definition_snapshot=False,
                                bound_submission={**submission, "submittedAt": submitted_at},
                                require_criteria=True,
                            )
                            for read in previous_reads:
                                read.verify_snapshot()
                            doc.update(live)
                    doc.update(
                        id=str(uuid4()),
                        status="pending",
                        submittedAt=submitted_at,
                        digest=spec["digest"],
                    )
                    _save(db, doc)
                    self.service._audit(
                        db, ctx, actor, "actionProposed", doc["id"], digest=doc["digest"]
                    )
                return _present(doc, actor)
        # Committing the nested savepoint before the domain error preserves the observed expiry.
        raise self._stale(doc)

    def _visible(
        self, db: sqlite3.Connection, actor: Principal, identity: str, *, execution: bool = False
    ) -> sqlite3.Row:
        _table(db)
        row: sqlite3.Row | None = db.execute(
            "SELECT * FROM action_requests WHERE proposal_id=?", (identity,)
        ).fetchone()
        if not row:
            raise _missing()
        if actor.role != "reviewer" and row["author_id"] != actor.actor_id:
            doc = json.loads(row["document_json"])
            if not (
                execution
                and doc.get("submissionContext")
                and doc["status"] in {"approved", "executed", "undone"}
            ):
                raise _missing()
        return row

    def delete(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        from .action_log import ensure_logs

        with self.store.transaction() as db:
            actor = self.service._human_operator(db, ctx, "work:delete")
            self.service._auth(db, ctx, "actions:read")
            row = self._visible(db, actor, identity)
            doc = json.loads(row["document_json"])
            ensure_logs(db)
            if (
                doc["status"] in {"executed", "undone"}
                or db.execute(
                    "SELECT 1 FROM action_logs WHERE request_id=?", (identity,)
                ).fetchone()
            ):
                raise DomainError("ACTION_ALREADY_EXECUTED", "已执行的行动须保留", 409)
            db.execute("DELETE FROM action_requests WHERE proposal_id=?", (identity,))
            self.service._audit(db, ctx, actor, "actionRequestDeleted", identity)
            return {"id": identity, "deleted": True}

    def detail(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        with action_transaction(self.store) as db:
            actor = self.service._auth(db, ctx, "actions:read")
            _human(actor, "operator", "reviewer")
            row = self._visible(db, actor, identity)
            doc: dict[str, Any] = json.loads(row["document_json"])
            self._refresh(db, row, doc)
            return _present(attach_receipts(db, doc, actor), actor)

    def listing(self, ctx: AuthContext, size: int, cursor: str | None) -> dict[str, Any]:
        with action_transaction(self.store) as db:
            actor = self.service._auth(db, ctx, "actions:read")
            _human(actor, "operator", "reviewer")
            _table(db)
            where = "proposal_id IS NOT NULL AND (? OR author_id=?)"
            args = [actor.role == "reviewer", actor.actor_id]
            total = db.execute(
                f"SELECT count(*) FROM action_requests WHERE {where}", args
            ).fetchone()[0]
            if cursor is not None:
                boundary = db.execute(
                    f"SELECT rowid FROM action_requests WHERE {where} AND proposal_id=?",
                    [*args, cursor],
                ).fetchone()
                if not boundary:
                    raise DomainError("CURSOR_INVALID", "游标不存在或不在当前可见范围")
                where += " AND rowid < ?"
                args.append(boundary[0])
            rows = db.execute(
                f"SELECT * FROM action_requests WHERE {where} ORDER BY rowid DESC LIMIT ?",
                [*args, size + 1],
            ).fetchall()
            items = []
            for row in rows[:size]:
                doc = json.loads(row["document_json"])
                self._refresh(db, row, doc)
                summary = {
                    k: doc[k]
                    for k in (
                        "id",
                        "actionType",
                        "definitionVersion",
                        "status",
                        "proposedBy",
                        "submittedAt",
                        "digest",
                        "staleReason",
                    )
                    if k in doc
                }
                summary["actionDisplayName"] = doc.get("definitionSnapshot", {}).get("displayName")
                items.append(summary)
            return {
                "items": items,
                "total": total,
                "pageSize": size,
                "nextCursor": items[-1]["id"] if len(rows) > size else None,
            }

    def review(self, ctx: AuthContext, identity: str, spec: dict[str, Any]) -> dict[str, Any]:
        with action_transaction(self.store) as db:
            actor = self.service._auth(db, ctx, "actions:approve")
            _human(actor, "reviewer")
            row = self._visible(db, actor, identity)
            if row["author_id"] == actor.actor_id:
                raise DomainError("OPERATION_FORBIDDEN", "提出人不能审阅自己的行动请求", 403)
            doc: dict[str, Any] = json.loads(row["document_json"])
            if doc["digest"] != spec["digest"]:
                raise DomainError("ACTION_DIGEST_MISMATCH", "审阅摘要与行动请求不一致", 409)
            self._refresh(db, row, doc)
            if doc["status"] != "expired":
                decision = "approved" if spec["decision"] == "approve" else "rejected"
                if doc["status"] == "pending":
                    doc.update(
                        status=decision,
                        reviewedBy=actor.actor_id,
                        comment=spec["comment"],
                        reviewedAt=timestamp(self.service.clock),
                    )
                    _save(db, doc)
                    self.service._audit(
                        db,
                        ctx,
                        actor,
                        "actionReviewed",
                        identity,
                        outcome=decision,
                        digest=doc["digest"],
                    )
                elif (doc["status"], doc["reviewedBy"], doc["comment"]) != (
                    decision,
                    actor.actor_id,
                    spec["comment"],
                ):
                    raise DomainError("ACTION_STATE_INVALID", "请求已有审阅决定，不能再次更改", 409)
                return _present(doc, actor)
        raise self._stale(doc)
