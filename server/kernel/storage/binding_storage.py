"""令牌范围、挂接检查和漂移告警的存储表。"""

import sqlite3

from .errors import DomainError

BINDING_STORAGE_FORMAT = "s2.1"
TABLES = (
    "CREATE TABLE token_scopes (token_id TEXT PRIMARY KEY REFERENCES tokens(id), "
    "scope_rid TEXT NOT NULL, ceiling_json TEXT NOT NULL)",
    "CREATE TABLE binding_checks (id TEXT PRIMARY KEY, binding_rid TEXT NOT NULL, "
    "document_json TEXT NOT NULL)",
    "CREATE TABLE drift_alerts (id TEXT PRIMARY KEY, binding_rid TEXT NOT NULL, "
    "dependency_hash TEXT NOT NULL, document_json TEXT NOT NULL, "
    "UNIQUE(binding_rid, dependency_hash))",
)


def ensure_binding_schema(db: sqlite3.Connection) -> None:
    row = db.execute("SELECT value FROM profile_meta WHERE key='s2FormatVersion'").fetchone()
    if row is not None:
        if row[0] != BINDING_STORAGE_FORMAT:
            raise DomainError("PROFILE_FORMAT_UNSUPPORTED", "挂接存储格式不兼容", 409)
        return
    for statement in TABLES:
        db.execute(statement)
    db.execute("INSERT INTO profile_meta VALUES ('s2FormatVersion', ?)", (BINDING_STORAGE_FORMAT,))
