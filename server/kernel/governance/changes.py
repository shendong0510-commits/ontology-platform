"""创建和修订改动单，管理草稿流转及其证据。"""

import json
import sqlite3
from typing import Any
from uuid import uuid4

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.base import ServiceBase
from server.kernel.ontology.candidate import entities, raw_entities
from server.kernel.ontology.models import DEFAULT_OWNER, body_fields, parse_draft
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.profile_store import head_version
from server.kernel.storage.records import ACTIVE_PROPOSAL_STATES, _load, _save

from .rules import valid_rid
from .state import transition


class ChangeService(ServiceBase):
    def _reserve_identities(
        self, db: sqlite3.Connection, cs: dict[str, Any], principal: Principal
    ) -> None:
        for op in cs["operations"]:
            value = op.get("value")
            if not isinstance(value, dict):
                continue
            parent = op.get("objectTypeRid", value.get("rid"))
            if not isinstance(parent, str):
                # Invalid resource identities belong in the shared schema ledger,
                # not in SQLite parameters while reserving their child identities.
                continue
            for raw in raw_entities([op]):
                rid, kind = raw.get("rid"), raw.get("kind")
                if isinstance(rid, str) and isinstance(kind, str) and valid_rid(rid, kind):
                    db.execute(
                        "INSERT OR IGNORE INTO rid_registry VALUES (?, ?, ?, ?, ?)",
                        (rid, kind, parent, cs["id"], principal.actor_id),
                    )

    def create_changeset(self, ctx: AuthContext, body: dict[str, Any]) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:propose")
            draft = parse_draft(body)
            self._check_machine_scope(principal, draft)
            self._baseline(db, draft["base_version"])
            cs = {
                **draft,
                "id": str(uuid4()),
                "actorId": principal.actor_id,
                "source": principal.source,
                "sourceChain": [principal.source],
                "revision": 1,
                "state": "draft",
                "validationRun": None,
                "candidateHash": None,
                "diffHash": None,
                "digest": None,
                "activeProposal": None,
                "createdAt": timestamp(self.clock),
                "updatedAt": timestamp(self.clock),
            }
            _save(db, "changesets", cs)
            self._reserve_identities(db, cs, principal)
            self._audit(db, ctx, principal, "draftCreated", cs["id"], version=draft["base_version"])
        return cs

    def edit_changeset(
        self, ctx: AuthContext, changeset_id: str, body: dict[str, Any]
    ) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:propose")
            cs = _load(db, "changesets", changeset_id)
            next_state = transition(cs["state"], "edit")
            payload = body_fields(
                body, {"revision", "base_version", "summary", "operations", "observations"}
            )
            revision = payload.pop("revision", None)
            self._revision(cs, revision)
            draft = parse_draft(payload)
            self._check_machine_scope(principal, draft)
            self._baseline(db, draft["base_version"])
            cs.update(draft)
            cs.update(
                state=next_state,
                revision=cs["revision"] + 1,
                updatedAt=timestamp(self.clock),
                activeProposal=None,
            )
            cs["sourceChain"] = list(dict.fromkeys([*cs["sourceChain"], principal.source]))
            self._clear_validation(cs)
            self._reserve_identities(db, cs, principal)
            _save(db, "changesets", cs)
            self._audit(db, ctx, principal, "edited", cs["id"])
        return cs

    def _check_machine_scope(self, principal: Principal, draft: dict[str, Any]) -> None:
        if principal.source not in {"mcp", "llm"}:
            return
        with self.store.read() as db:
            baseline = self._baseline(db, draft["base_version"])
        for op in draft["operations"]:
            if op.get("resourceKind") == "scope":
                raise DomainError("OPERATION_FORBIDDEN", "模型与 MCP 不得修改消费范围", 403)
            if op["op"] not in {"createResource", "replaceResource"}:
                raise DomainError(
                    "OPERATION_FORBIDDEN", "机器来源只允许创建或完整替换资源候选", 403
                )
            value = op.get("value", {})
            old = baseline.get(op.get("targetRid"))
            previous = {d["rid"]: d for d, _ in entities(old)} if old else {}
            replacement_ids = {
                raw["rid"] for raw in raw_entities([op]) if isinstance(raw.get("rid"), str)
            }
            if previous.keys() - replacement_ids:
                raise DomainError("OPERATION_FORBIDDEN", "机器来源不得通过替换删除资源或属性", 403)
            # Resource schema problems still go to the shared validator, with rule paths.
            for raw in raw_entities([op]):
                raw_rid = raw.get("rid")
                before = previous.get(raw_rid) if isinstance(raw_rid, str) else None
                if before:
                    if any(
                        raw.get(k) != before.get(k)
                        for k in ("rid", "apiName", "owner", "protected")
                    ):
                        raise DomainError(
                            "OPERATION_FORBIDDEN", "机器来源不得改身份、负责人或保护标记", 403
                        )
                else:
                    if raw.get("protected") is not False:
                        raise DomainError(
                            "OPERATION_FORBIDDEN", "机器新建资源不得设置保护标记", 403
                        )
                    raw["owner"] = DEFAULT_OWNER
            if old and value.get("rid") != old["rid"]:
                raise DomainError("OPERATION_FORBIDDEN", "机器来源不得替换资源身份", 403)
            if old and old["kind"] == "interfaceType":
                for field in ("properties", "linkConstraints"):
                    proposed = value.get(field)
                    if not isinstance(proposed, list):
                        continue  # The shared schema check reports invalid shapes.
                    retained = {
                        slot["apiName"]
                        for slot in proposed
                        if isinstance(slot, dict) and isinstance(slot.get("apiName"), str)
                    }
                    if {slot["apiName"] for slot in old[field]} - retained:
                        raise DomainError(
                            "OPERATION_FORBIDDEN", "机器来源不得删除或改名既有接口槽位", 403
                        )
            if old and old["kind"] == "linkType":
                for side in ("sourceToTarget", "targetToSource"):
                    if (
                        isinstance(value.get(side), dict)
                        and value[side].get("apiName") != old[side]["apiName"]
                    ):
                        raise DomainError(
                            "OPERATION_FORBIDDEN", "机器来源不得修改既有链接侧程序名", 403
                        )

    @staticmethod
    def _revision(cs: dict[str, Any], revision: Any) -> None:
        if type(revision) is not int or revision != cs["revision"]:
            raise DomainError("RESOURCE_CONFLICT", "草稿 revision 已变化", 409)

    @staticmethod
    def _clear_validation(cs: dict[str, Any]) -> None:
        cs.update(validationRun=None, candidateHash=None, diffHash=None, digest=None)

    def _proposal_status(self, db: sqlite3.Connection, cs: dict[str, Any], status: str) -> None:
        if cs["activeProposal"]:
            proposal = _load(db, "proposals", cs["activeProposal"])
            if proposal["status"] in ACTIVE_PROPOSAL_STATES:
                proposal["status"] = status
                _save(db, "proposals", proposal)

    def _stale(
        self,
        db: sqlite3.Connection,
        ctx: AuthContext,
        principal: Principal,
        cs: dict[str, Any],
        *,
        merging: bool = False,
    ) -> DomainError | None:
        head = head_version(db)
        if cs["base_version"] == head:
            return None
        cs["state"] = transition(cs["state"], "merge_stale" if merging else "head_changed")
        self._proposal_status(db, cs, "stale")
        self._clear_validation(cs)
        cs["updatedAt"] = timestamp(self.clock)
        _save(db, "changesets", cs)
        self._audit(db, ctx, principal, "stale", cs["id"], outcome="rejected", version=head)
        return DomainError(
            "CHANGESET_STALE",
            "基线已推进；请撤回后重新改稿或关闭",
            409,
            [{"baseVersion": cs["base_version"], "currentVersion": head}],
        )

    def _work_event(self, ctx: AuthContext, changeset_id: str, event: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:propose")
            cs = _load(db, "changesets", changeset_id)
            cs["state"] = transition(cs["state"], event)
            self._proposal_status(db, cs, "withdrawn" if event == "withdraw" else "closed")
            self._clear_validation(cs)
            cs.update(activeProposal=None, updatedAt=timestamp(self.clock))
            _save(db, "changesets", cs)
            self._audit(
                db, ctx, principal, "withdrawn" if event == "withdraw" else "closed", cs["id"]
            )
        return cs

    def withdraw(self, ctx: AuthContext, changeset_id: str) -> dict[str, Any]:
        return self._work_event(ctx, changeset_id, "withdraw")

    def close(self, ctx: AuthContext, changeset_id: str) -> dict[str, Any]:
        return self._work_event(ctx, changeset_id, "close")

    def delete_changeset(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            actor = self._human_operator(db, ctx, "work:delete")
            cs = _load(db, "changesets", identity)
            if (
                cs["state"]
                not in {"draft", "invalid", "validated", "rejected", "stale", "conflict", "closed"}
                or db.execute(
                    "SELECT 1 FROM ontology_commits WHERE changeset_id=?", (identity,)
                ).fetchone()
            ):
                raise DomainError(
                    "CHANGESET_DELETE_FORBIDDEN", "仅可删除未合并且已退出审阅的改动单", 409
                )
            db.execute(
                "DELETE FROM rule_results WHERE run_id IN "
                "(SELECT id FROM validation_runs WHERE changeset_id=?)",
                (identity,),
            )
            db.execute("DELETE FROM validation_runs WHERE changeset_id=?", (identity,))
            db.execute(
                "DELETE FROM reviews WHERE proposal_id IN (SELECT id FROM proposals "
                "WHERE json_extract(document_json,'$.changeSetId')=?)",
                (identity,),
            )
            db.execute(
                "DELETE FROM proposals WHERE json_extract(document_json,'$.changeSetId')=?",
                (identity,),
            )
            if db.execute("SELECT 1 FROM sqlite_master WHERE name='model_jobs'").fetchone():
                for row in db.execute(
                    "SELECT document_json FROM model_jobs WHERE "
                    "json_extract(document_json,'$.changeSetId')=?",
                    (identity,),
                ):
                    from server.kernel.storage.model_storage import save

                    job = json.loads(row[0])
                    job.update(changeSetId=None, proposalId=None)
                    save(db, "model_jobs", job)
            db.execute("DELETE FROM changesets WHERE id=?", (identity,))
            self._audit(db, ctx, actor, "changeSetDeleted", identity)
            return {"id": identity, "deleted": True}

    def delete_changesets(self, ctx: AuthContext, ids: list[str]) -> dict[str, Any]:
        with self.store.transaction() as db:
            self._human_operator(db, ctx, "work:delete")
            if not 1 <= len(ids) <= 100:
                raise DomainError("BATCH_SIZE_INVALID", "每次可删除 1 至 100 个改动单")
            items = []
            for identity in ids:
                try:
                    items.append(self.delete_changeset(ctx, identity))
                except DomainError as exc:
                    items.append(
                        {
                            "id": identity,
                            "deleted": False,
                            "error": {"code": exc.code, "message": exc.message},
                        }
                    )
            return {"items": items}
