"""读取和写入 SQLite 中的改动单、提案与校验记录。"""

import json
import sqlite3
from typing import Any

from .errors import DomainError
from .normalization import canonical_json

ACTIVE_PROPOSAL_STATES = {"in_review", "approved", "stale"}


def _load(db: sqlite3.Connection, table: str, identity: str) -> dict[str, Any]:
    if table not in {"changesets", "proposals", "validation_runs"}:
        raise AssertionError("内部表不在允许列表")
    row = db.execute(f"SELECT document_json FROM {table} WHERE id=?", (identity,)).fetchone()
    if row is None:
        raise DomainError("RESOURCE_NOT_FOUND", "记录不存在", 404)
    result: dict[str, Any] = json.loads(row[0])
    return result


def _save(db: sqlite3.Connection, table: str, document: dict[str, Any]) -> None:
    if table not in {"changesets", "proposals"}:
        raise AssertionError("只允许更新工作对象")
    db.execute(
        f"INSERT INTO {table} VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET "
        "document_json=excluded.document_json",
        (document["id"], canonical_json(document)),
    )
