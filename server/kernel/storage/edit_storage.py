"""保存运行时对象和关系的版本化编辑记录。"""

import json
import sqlite3
from dataclasses import dataclass
from typing import Any

from .errors import DomainError
from .normalization import fingerprint

LEGACY_EDIT_FORMAT = "object-edits.1"
LIFECYCLE_EDIT_FORMAT = "object-edits.2"
RELATION_EDIT_FORMAT = "object-edits.3"
STATE_COLUMN = "state TEXT NOT NULL DEFAULT 'source' CHECK(state IN ('source','created','deleted'))"
GENERATION_COLUMN = "generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0)"
TABLES = (
    "CREATE TABLE object_edit_batches (batch_id INTEGER PRIMARY KEY, "
    "token_id TEXT NOT NULL, actor_id TEXT NOT NULL, key_hash TEXT NOT NULL, "
    "request_hash TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(token_id, key_hash))",
    "CREATE TABLE object_property_edits (type_rid TEXT NOT NULL, key_contract TEXT NOT NULL, "
    "object_key TEXT NOT NULL, batch_id INTEGER NOT NULL REFERENCES object_edit_batches(batch_id), "
    f"patch_json TEXT NOT NULL, {STATE_COLUMN}, {GENERATION_COLUMN}, "
    "PRIMARY KEY(type_rid, key_contract, object_key, batch_id))",
)
RELATION_TABLE = (
    "CREATE TABLE object_relation_edits (link_rid TEXT NOT NULL, link_contract TEXT NOT NULL, "
    "source_key TEXT NOT NULL, target_key TEXT NOT NULL, "
    "source_generation INTEGER NOT NULL CHECK(source_generation >= 0), "
    "target_generation INTEGER NOT NULL CHECK(target_generation >= 0), "
    "present INTEGER NOT NULL CHECK(present IN (0, 1)), "
    "batch_id INTEGER NOT NULL REFERENCES object_edit_batches(batch_id), "
    "PRIMARY KEY(link_rid, link_contract, source_key, target_key, batch_id))"
)


@dataclass(frozen=True)
class StoredPatch:
    batch_id: int
    values: dict[str, Any]
    state: str
    generation: int
    foreign_keys: dict[str, dict[str, Any]]


@dataclass(frozen=True)
class StoredRelationEdit:
    batch_id: int
    source_generation: int
    target_generation: int
    present: bool


def edit_storage_format(db: sqlite3.Connection) -> str | None:
    row = db.execute(
        "SELECT value FROM profile_meta WHERE key='objectEditFormatVersion'"
    ).fetchone()
    if row is None:
        return None
    if row[0] not in {LEGACY_EDIT_FORMAT, LIFECYCLE_EDIT_FORMAT, RELATION_EDIT_FORMAT}:
        raise DomainError("PROFILE_FORMAT_UNSUPPORTED", "对象编辑存储格式不兼容", 409)
    return str(row[0])


def ensure_edit_storage(db: sqlite3.Connection, *, relations: bool = False) -> str:
    storage_format = edit_storage_format(db)
    if storage_format == RELATION_EDIT_FORMAT:
        protect_edit_history(db, relations=True)
        return RELATION_EDIT_FORMAT
    if storage_format == LEGACY_EDIT_FORMAT:
        db.execute(f"ALTER TABLE object_property_edits ADD COLUMN {STATE_COLUMN}")
        db.execute(f"ALTER TABLE object_property_edits ADD COLUMN {GENERATION_COLUMN}")
    elif storage_format is None:
        for statement in TABLES:
            db.execute(statement)
    current = LIFECYCLE_EDIT_FORMAT
    if relations:
        db.execute(
            "ALTER TABLE object_property_edits ADD COLUMN "
            "foreign_keys_json TEXT NOT NULL DEFAULT '{}'"
        )
        db.execute(RELATION_TABLE)
        current = RELATION_EDIT_FORMAT
    if current != storage_format:
        db.execute(
            "INSERT INTO profile_meta VALUES ('objectEditFormatVersion', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (current,),
        )
    protect_edit_history(db, relations=relations)
    return current


def protect_edit_history(db: sqlite3.Connection, *, relations: bool) -> None:
    tables = ["object_edit_batches", "object_property_edits"]
    if relations:
        tables.append("object_relation_edits")
    for table in tables:
        for op in ("UPDATE", "DELETE"):
            db.execute(
                f"CREATE TRIGGER IF NOT EXISTS {table}_no_{op} BEFORE {op} ON {table} "
                "BEGIN SELECT RAISE(ABORT, 'edit history is append only'); END"
            )


def primary_key_property(definition: dict[str, Any]) -> dict[str, Any]:
    return next(
        prop for prop in definition["properties"] if prop["apiName"] == definition["primaryKey"]
    )


def key_contract(definition: dict[str, Any]) -> str:
    prop = primary_key_property(definition)
    return fingerprint({"rid": prop["rid"], "dataType": prop["dataType"]})


def track_relation_touches(db: sqlite3.Connection) -> None:
    # FK targets and association endpoints need not have a property edit of their own.
    db.execute(
        "CREATE TABLE IF NOT EXISTS object_relation_touches (type_rid TEXT NOT NULL, "
        "object_key TEXT NOT NULL, batch_id INTEGER NOT NULL REFERENCES object_edit_batches, "
        "PRIMARY KEY(type_rid, object_key, batch_id))"
    )


def relation_touch_heads(db: sqlite3.Connection, type_rid: str) -> dict[str | int, int]:
    # Existing archives may have relationship edits predating per-endpoint version tracking.
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='object_relation_touches'"
    ).fetchone():
        return {}
    return {
        json.loads(key): batch
        for key, batch in db.execute(
            "SELECT object_key,max(batch_id) FROM object_relation_touches "
            "WHERE type_rid=? GROUP BY object_key",
            (type_rid,),
        )
    }


def patch_before_batch(
    db: sqlite3.Connection, definition: dict[str, Any], encoded_key: str, batch_id: int
) -> StoredPatch | None:
    foreign_keys = (
        "foreign_keys_json" if edit_storage_format(db) == RELATION_EDIT_FORMAT else "'{}'"
    )
    row = db.execute(
        f"SELECT batch_id, patch_json, state, generation, {foreign_keys} "
        "FROM object_property_edits WHERE type_rid=? AND key_contract=? AND object_key=? "
        "AND batch_id < ? ORDER BY batch_id DESC LIMIT 1",
        (definition["rid"], key_contract(definition), encoded_key, batch_id),
    ).fetchone()
    if row is None:
        return None
    return StoredPatch(row[0], json.loads(row[1]), row[2], row[3], json.loads(row[4]))


def current_patches(
    db: sqlite3.Connection, definition: dict[str, Any], storage_format: str
) -> dict[str | int, StoredPatch]:
    state_columns = (
        "'source', 0" if storage_format == LEGACY_EDIT_FORMAT else "p.state, p.generation"
    )
    foreign_keys = "p.foreign_keys_json" if storage_format == RELATION_EDIT_FORMAT else "'{}'"
    rid, contract = definition["rid"], key_contract(definition)
    rows = db.execute(
        f"SELECT p.object_key, p.batch_id, p.patch_json, {state_columns}, {foreign_keys} "
        "FROM object_property_edits AS p "
        "JOIN (SELECT object_key, MAX(batch_id) AS batch_id FROM object_property_edits "
        "WHERE type_rid=? AND key_contract=? GROUP BY object_key) AS latest "
        "ON p.object_key=latest.object_key AND p.batch_id=latest.batch_id "
        "WHERE p.type_rid=? AND p.key_contract=?",
        (rid, contract, rid, contract),
    )
    return {
        json.loads(row[0]): StoredPatch(
            row[1], json.loads(row[2]), row[3], row[4], json.loads(row[5])
        )
        for row in rows
    }


def _has_relation_reversions(db: sqlite3.Connection) -> bool:
    return (
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='object_relation_reversions'"
        ).fetchone()
        is not None
    )


def relation_edit_head(db: sqlite3.Connection, link_rid: str, contract: str) -> int:
    # A cursor must see every change to the contract, including withdrawal of an older edit.
    args = (link_rid, contract)
    head = int(
        db.execute(
            "SELECT COALESCE(MAX(batch_id), 0) FROM object_relation_edits "
            "WHERE link_rid=? AND link_contract=?",
            args,
        ).fetchone()[0]
    )
    if _has_relation_reversions(db):
        undone = db.execute(
            "SELECT MAX(undo_batch) FROM object_relation_reversions "
            "WHERE link_rid=? AND link_contract=?",
            args,
        ).fetchone()[0]
        head = max(head, int(undone or 0))
    return head


def current_relation_edits(
    db: sqlite3.Connection, link_rid: str, contract: str
) -> dict[tuple[str | int, str | int], StoredRelationEdit]:
    active = ""
    if _has_relation_reversions(db):
        active = (
            "AND NOT EXISTS (SELECT 1 FROM object_relation_reversions u WHERE "
            "(u.link_rid,u.link_contract,u.source_key,u.target_key,u.original_batch)="
            "(r.link_rid,r.link_contract,r.source_key,r.target_key,r.batch_id)) "
        )
    rows = db.execute(
        "SELECT e.source_key,e.target_key,e.batch_id,"
        "e.source_generation,e.target_generation,e.present "
        "FROM object_relation_edits AS e "
        "JOIN (SELECT source_key,target_key,MAX(batch_id) AS batch_id FROM object_relation_edits r "
        f"WHERE link_rid=? AND link_contract=? {active}GROUP BY source_key,target_key) AS latest "
        "USING (source_key,target_key,batch_id) WHERE e.link_rid=? AND e.link_contract=?",
        (link_rid, contract, link_rid, contract),
    )
    return {
        (json.loads(row[0]), json.loads(row[1])): StoredRelationEdit(
            row[2], row[3], row[4], bool(row[5])
        )
        for row in rows
    }


def revert_associations(
    db: sqlite3.Connection, reversions: dict[tuple[str, str, str, str], int], batch_id: int
) -> None:
    # An inverse add/remove would pin today's source value, even after the next source refresh.
    db.execute(
        "CREATE TABLE IF NOT EXISTS object_relation_reversions ("
        "link_rid TEXT NOT NULL, link_contract TEXT NOT NULL, source_key TEXT NOT NULL, "
        "target_key TEXT NOT NULL, original_batch INTEGER NOT NULL, "
        "undo_batch INTEGER NOT NULL REFERENCES object_edit_batches, "
        "PRIMARY KEY(link_rid,link_contract,source_key,target_key,original_batch), "
        "FOREIGN KEY(link_rid,link_contract,source_key,target_key,original_batch) "
        "REFERENCES object_relation_edits(link_rid,link_contract,source_key,target_key,batch_id))"
    )
    for op in ("UPDATE", "DELETE"):
        db.execute(
            f"CREATE TRIGGER IF NOT EXISTS relation_reversions_no_{op} BEFORE {op} "
            "ON object_relation_reversions BEGIN "
            "SELECT RAISE(ABORT, 'edit history is append only'); END"
        )
    db.executemany(
        "INSERT INTO object_relation_reversions VALUES (?,?,?,?,?,?)",
        ((*identity, original, batch_id) for identity, original in reversions.items()),
    )
