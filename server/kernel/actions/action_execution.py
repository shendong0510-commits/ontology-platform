"""执行独立审批后的对象编辑批次，并支持撤销。"""

import json
import sqlite3
from typing import Any, Literal
from uuid import uuid4

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.binding.materialized_runtime import action_transaction
from server.kernel.binding.source_reader import RegisteredSourceReader
from server.kernel.objects.object_edits import (
    ObjectCommand,
    ObjectEditService,
    ObjectIdentity,
    RestorePropertyBatch,
)
from server.kernel.objects.object_reader import ObjectReader
from server.kernel.service import OntologyService
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.profile_store import current_documents
from server.kernel.storage.token_records import token_hash

from .action_commands import action_commands
from .action_log import add_log, attach_receipts, ensure_logs, request_logs, undo_denial
from .action_preview import object_state
from .action_relation_rules import (
    RELATION_RULES,
    relation_compensation,
    relation_observations,
    touch_restored_foreign_keys,
)
from .action_requests import ActionRequests, _human, _present, _save

Doc = dict[str, Any]
Kind = Literal["execute", "undo"]


class ActionExecution:
    def __init__(self, service: OntologyService) -> None:
        self.service = service
        self.requests = ActionRequests(service)
        self.editor = ObjectEditService(
            service.store,
            entry=service.entry,
            fault_injector=service._fault_injector,
            initialize_schema=False,
        )

    def logs(self, ctx: AuthContext, identity: str) -> Doc:
        with self.service.store.transaction() as db:
            actor = self.service._auth(db, ctx, "actions:read")
            _human(actor, "operator", "reviewer")
            self.requests._visible(db, actor, identity)
            ensure_logs(db)
            return {"items": request_logs(db, identity)}

    def execute(
        self, ctx: AuthContext, identity: str, digest: str, idempotency_key: str | None
    ) -> Doc:
        return self._apply(ctx, identity, digest, idempotency_key, "execute")

    def undo(
        self, ctx: AuthContext, identity: str, digest: str, idempotency_key: str | None
    ) -> Doc:
        return self._apply(ctx, identity, digest, idempotency_key, "undo")

    def _apply(
        self, ctx: AuthContext, identity: str, digest: str, idempotency_key: str | None, kind: Kind
    ) -> Doc:
        operation = "actions:" + kind
        with action_transaction(self.service.store) as db:
            actor = self.service._auth(db, ctx, operation)
            _human(actor, "operator")
            if "instances:read" not in actor.operations:
                raise DomainError("OPERATION_FORBIDDEN", "执行或撤销须具备目标对象读取权限", 403)
            if not idempotency_key or not idempotency_key.strip() or len(idempotency_key) > 200:
                raise DomainError("IDEMPOTENCY_KEY_REQUIRED", "请提供 1–200 字符的 Idempotency-Key")
            key_hash = token_hash(idempotency_key)
            row = self.requests._visible(db, actor, identity, execution=True)
            doc = json.loads(row["document_json"])
            ensure_logs(db)
            previous = db.execute(
                "SELECT request_id,kind,digest FROM action_logs WHERE actor_id=? AND key_hash=?",
                (actor.actor_id, key_hash),
            ).fetchone()
            if previous is not None:
                if tuple(previous) != (identity, kind, digest):
                    raise DomainError("IDEMPOTENCY_CONFLICT", "此幂等键已用于另一项行动操作", 409)
                return _present(attach_receipts(db, doc, actor), actor)
            if digest != doc["digest"]:
                raise DomainError("ACTION_DIGEST_MISMATCH", "操作摘要与请求的批准内容不一致", 409)
            snapshots: list[ObjectReader] = []
            if kind == "execute":
                if "function" in doc and "functions:run" not in actor.operations:
                    raise DomainError("OPERATION_FORBIDDEN", "执行函数行动需要函数运行权限", 403)
                if doc["status"] not in {"approved", "expired"}:
                    raise DomainError("ACTION_STATE_INVALID", "只有已批准且未执行的请求可执行", 409)
                self.requests._refresh(db, row, doc, snapshots=snapshots)
            if doc["status"] != "expired":
                if kind == "execute":
                    batch = self.editor.apply_edits(
                        ctx,
                        action_commands(doc["objects"], doc["changes"]),
                        idempotency_key=str(uuid4()),
                        required_operation="actions:execute",
                    )
                    changes = doc["changes"]
                else:
                    batch, changes = self._compensate(db, ctx, actor, doc)
                for read in snapshots:
                    read.verify_snapshot()
                self.service._auth(db, ctx, operation)
                entry = {
                    "id": str(uuid4()),
                    "kind": kind,
                    "actorId": actor.actor_id,
                    "createdAt": timestamp(self.service.clock),
                    "requestId": identity,
                    "actionType": doc["actionType"],
                    "definitionVersion": doc["definitionVersion"],
                    "implementationVersion": doc["implementationVersion"],
                    "digest": digest,
                    "batchId": batch["batchId"],
                    "changes": changes,
                    **({"function": doc["function"]} if "function" in doc else {}),
                }
                add_log(db, entry, key_hash)
                doc["status"] = "executed" if kind == "execute" else "undone"
                _save(db, doc)
                self.service._audit(
                    db,
                    ctx,
                    actor,
                    "actionExecuted" if kind == "execute" else "actionUndone",
                    identity,
                    digest=digest,
                )
                return _present(attach_receipts(db, doc, actor), actor)
        # Commit the stale observation without allowing a partially written edit batch to survive.
        raise self.requests._stale(doc)

    def _observations(
        self,
        db: sqlite3.Connection,
        actor: Principal,
        documents: dict[str, Doc],
        changes: list[Doc],
        owners: set[ObjectIdentity],
    ) -> tuple[dict[ObjectIdentity, str], list[Any]]:
        readers: dict[str, ObjectReader] = {}
        states: dict[ObjectIdentity, Doc | None] = {}
        versions: dict[ObjectIdentity, str] = {}
        for name, key in sorted(owners):
            if name not in readers:
                readers[name] = ObjectReader(
                    db,
                    actor,
                    documents,
                    RegisteredSourceReader(self.service.store),
                    clock=self.service.clock,
                    profile_id=self.service.store.profile_id,
                    name=name,
                    projection=[],
                )
            read = readers[name]
            versions[name, key] = read.object_version(read.view(name), key)
            try:
                _, row = read.one(name, str(key))
            except DomainError as exc:
                if exc.code != "OBJECT_NOT_FOUND":
                    raise
                states[name, key] = None
            else:
                states[name, key] = object_state(read, key, row)
        links = [c for c in changes if c.get("kind") in RELATION_RULES]
        pairs = iter(relation_observations(self.service, db, actor, documents, links))
        observed: list[Any] = []
        for change in changes:
            if change.get("kind") in RELATION_RULES:
                observed.append(next(pairs))
                continue
            state = states[change["objectType"], change["primaryKey"]]
            if "property" in change:
                if state is None or change["property"] not in state["properties"]:
                    raise DomainError(
                        "ACTION_UNDO_TARGET_CHANGED", "执行时的对象或属性已不存在", 409
                    )
                observed.append(state["properties"][change["property"]])
            else:
                observed.append(state)
        for read in readers.values():
            read.verify_snapshot()
        return versions, observed

    def _compensate(
        self, db: sqlite3.Connection, ctx: AuthContext, actor: Principal, doc: Doc
    ) -> tuple[dict[str, int], list[Doc]]:
        if doc["status"] != "executed":
            raise DomainError("ACTION_STATE_INVALID", "只能撤销尚未撤销的执行", 409)
        execution = request_logs(db, doc["id"])[0]
        if denial := undo_denial(db, doc, actor, execution):
            raise denial
        changes = execution["changes"]
        documents = current_documents(db)
        owners, associations = relation_compensation(self.service, db, actor, documents, execution)
        owners.update(
            (c["objectType"], c["primaryKey"])
            for c in changes
            if c.get("kind") not in RELATION_RULES
        )
        versions, before = self._observations(db, actor, documents, changes, owners)
        edits: list[ObjectCommand] = [
            RestorePropertyBatch(
                objectType=t, primaryKey=k, expectedVersion=version, batchId=execution["batchId"]
            )
            for (t, k), version in versions.items()
        ]
        edits.extend(associations)
        batch = self.editor.apply_edits(
            ctx, edits, idempotency_key=str(uuid4()), required_operation="actions:undo"
        )
        _, after = self._observations(db, actor, documents, changes, owners)
        touch_restored_foreign_keys(db, documents, batch["batchId"], changes, before, after)
        return batch, [
            {**change, "before": previous, "after": current}
            for change, previous, current in zip(changes, before, after, strict=True)
        ]
