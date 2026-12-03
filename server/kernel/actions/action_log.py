"""保存不可变的行动回执并读取执行记录。"""

import json
import sqlite3
from typing import Any

from server.kernel.access.identity import Principal
from server.kernel.storage.edit_storage import track_relation_touches
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json


def ensure_logs(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE TABLE IF NOT EXISTS action_logs (batch_id INTEGER PRIMARY KEY, "
        "request_id TEXT NOT NULL REFERENCES action_requests(proposal_id), "
        "kind TEXT NOT NULL CHECK(kind IN ('execute','undo')), actor_id TEXT NOT NULL, "
        "key_hash TEXT NOT NULL, digest TEXT NOT NULL, document_json TEXT NOT NULL, "
        "UNIQUE(request_id, kind), UNIQUE(actor_id, key_hash))"
    )
    for op in ("UPDATE", "DELETE"):
        db.execute(
            f"CREATE TRIGGER IF NOT EXISTS action_logs_no_{op} BEFORE {op} ON action_logs "
            "BEGIN SELECT RAISE(ABORT, 'action log is append only'); END"
        )


def add_log(db: sqlite3.Connection, entry: dict[str, Any], key_hash: str) -> None:
    track_relation_touches(db)
    db.execute(
        "INSERT INTO action_logs VALUES (?,?,?,?,?,?,?)",
        (
            entry["batchId"],
            entry["requestId"],
            entry["kind"],
            entry["actorId"],
            key_hash,
            entry["digest"],
            canonical_json(entry, metadata_aliases=False),
        ),
    )


def request_logs(db: sqlite3.Connection, identity: str) -> list[dict[str, Any]]:
    return [
        json.loads(row[0])
        for row in db.execute(
            "SELECT document_json FROM action_logs WHERE request_id=? ORDER BY batch_id",
            (identity,),
        )
    ]


def undo_denial(
    db: sqlite3.Connection, doc: dict[str, Any], actor: Principal, execution: dict[str, Any]
) -> DomainError | None:
    if "actions:undo" not in actor.operations or "instances:read" not in actor.operations:
        return DomainError("OPERATION_FORBIDDEN", "当前身份没有撤销及对象读取权限", 403)
    if execution["actorId"] != actor.actor_id:
        return DomainError("ACTION_UNDO_NOT_EXECUTOR", "只能撤销自己执行的行动", 403)
    if doc["status"] != "executed":
        return DomainError("ACTION_STATE_INVALID", "只能撤销尚未撤销的执行", 409)
    latest = db.execute(
        "SELECT max(batch_id) FROM action_logs WHERE actor_id=? AND kind='execute'",
        (actor.actor_id,),
    ).fetchone()[0]
    batch = execution["batchId"]
    if latest != batch:
        return DomainError("ACTION_UNDO_NOT_LATEST", "只能撤销本人最近一次执行", 409)
    touched = db.execute(
        "WITH affected AS (SELECT type_rid,object_key FROM object_property_edits WHERE batch_id=? "
        "UNION SELECT type_rid,object_key FROM object_relation_touches WHERE batch_id=?) "
        "SELECT 1 FROM affected JOIN object_property_edits USING(type_rid,object_key) "
        "WHERE batch_id>? UNION ALL "
        "SELECT 1 FROM affected JOIN object_relation_touches USING(type_rid,object_key) "
        "WHERE batch_id>? LIMIT 1",
        (batch, batch, batch, batch),
    ).fetchone()
    if touched:
        return DomainError("ACTION_UNDO_LATER_EDIT", "行动影响的对象已有后续编辑", 409)
    return None


def attach_receipts(
    db: sqlite3.Connection, doc: dict[str, Any], actor: Principal
) -> dict[str, Any]:
    if doc["status"] in {"executed", "undone"}:
        execution, *undo = request_logs(db, doc["id"])
        doc["execution"] = execution
        if undo:
            doc["undo"] = undo[0]
        denial = undo_denial(db, doc, actor, execution)
        doc["undoEligibility"] = {
            "allowed": denial is None,
            "code": denial.code if denial else None,
            "reason": denial.message if denial else None,
        }
    return doc
