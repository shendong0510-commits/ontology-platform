"""校验并记录改动单提交、审阅、撤回和人工决定。"""

from typing import Any
from uuid import uuid4

from server.kernel.access.identity import AuthContext
from server.kernel.ontology.models import body_fields
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json
from server.kernel.storage.records import _load, _save

from .state import transition
from .validation import ValidationService


class ReviewService(ValidationService):
    def submit(self, ctx: AuthContext, changeset_id: str, body: dict[str, Any]) -> dict[str, Any]:
        proposal: dict[str, Any] = {}
        error: DomainError | None
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:propose")
            cs = _load(db, "changesets", changeset_id)
            transition(cs["state"], "submit")
            data = body_fields(body, {"revision", "digest"})
            self._revision(cs, data.get("revision"))
            error = self._stale(db, ctx, principal, cs)
            if error is None:
                self._valid_report(db, cs)
                if data.get("digest") != cs["digest"]:
                    raise DomainError("APPROVAL_STALE", "送审摘要已变化", 409)
                proposal = {
                    "id": str(uuid4()),
                    "changeSetId": cs["id"],
                    "revision": cs["revision"],
                    "digest": cs["digest"],
                    "validationRun": cs["validationRun"],
                    "status": "in_review",
                    "createdAt": timestamp(self.clock),
                }
                _save(db, "proposals", proposal)
                cs.update(
                    state=transition(cs["state"], "submit"),
                    activeProposal=proposal["id"],
                    updatedAt=timestamp(self.clock),
                )
                _save(db, "changesets", cs)
                self._audit(db, ctx, principal, "reviewRequested", cs["id"], digest=cs["digest"])
        if error:
            raise error
        return proposal

    @staticmethod
    def _require_active_proposal(changeset: dict[str, Any], proposal_id: str | None) -> None:
        if proposal_id is not None and changeset["activeProposal"] != proposal_id:
            raise DomainError("APPROVAL_STALE", "该提案已归档，请打开当前提案", 409)

    def review(
        self,
        ctx: AuthContext,
        changeset_id: str,
        body: dict[str, Any],
        *,
        proposal_id: str | None = None,
    ) -> dict[str, Any]:
        review: dict[str, Any] = {}
        error: DomainError | None
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:approve")
            data = body_fields(body, {"decision", "comment", "digest", "acknowledgedWarnings"})
            decision, comment = data.get("decision"), data.get("comment", "")
            if (
                decision not in {"approve", "reject"}
                or not isinstance(comment, str)
                or len(comment) > 2000
            ):
                raise DomainError("SCHEMA_INVALID", "审阅决定或理由不符合结构")
            if decision == "reject" and not comment.strip():
                raise DomainError("SCHEMA_INVALID", "退回必须说明理由")
            cs = _load(db, "changesets", changeset_id)
            transition(cs["state"], decision)
            self._require_active_proposal(cs, proposal_id)
            if principal.actor_id == cs["actorId"]:
                raise DomainError("OPERATION_FORBIDDEN", "作者不能批准自己的改动单", 403)
            error = self._stale(db, ctx, principal, cs)
            if error is None:
                report = self._valid_report(db, cs)
                proposal = _load(db, "proposals", cs["activeProposal"])
                if (
                    data.get("digest") != cs["digest"]
                    or proposal["digest"] != cs["digest"]
                    or proposal["revision"] != cs["revision"]
                ):
                    raise DomainError("APPROVAL_STALE", "审阅内容已失效", 409)
                acknowledged = data.get("acknowledgedWarnings", [])
                if not isinstance(acknowledged, list) or not all(
                    isinstance(x, str) for x in acknowledged
                ):
                    raise DomainError("SCHEMA_INVALID", "警告确认项必须为规则编号数组")
                warnings = {
                    r["id"]
                    for r in report["ledger"]
                    if r["severity"] == "Warning" and r["status"] == "failed"
                }
                if decision == "approve" and not warnings <= set(acknowledged):
                    raise DomainError(
                        "WARNING_ACK_REQUIRED",
                        "请逐项确认校验中的警告",
                        409,
                        [{"ruleId": r} for r in sorted(warnings)],
                    )
                review = {
                    "id": str(uuid4()),
                    "proposalId": proposal["id"],
                    "reviewerId": principal.actor_id,
                    "decision": decision,
                    "comment": comment,
                    "digest": cs["digest"],
                    "revision": cs["revision"],
                    "acknowledgedWarnings": acknowledged,
                    "reviewedAt": timestamp(self.clock),
                }
                db.execute(
                    "INSERT INTO reviews VALUES (?, ?, ?)",
                    (review["id"], proposal["id"], canonical_json(review)),
                )
                proposal["status"] = "approved" if decision == "approve" else "rejected"
                _save(db, "proposals", proposal)
                cs.update(state=transition(cs["state"], decision), updatedAt=timestamp(self.clock))
                _save(db, "changesets", cs)
                self._audit(db, ctx, principal, proposal["status"], cs["id"], digest=cs["digest"])
        if error:
            raise error
        return review
