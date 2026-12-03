"""定义接口审计、游标和幂等命令需要的 SQLite 表。"""

import sqlite3

from .errors import DomainError

API_FORMAT = "s1b.1"
CURSOR_SCHEMA = (
    "CREATE TABLE api_cursors (id_hash TEXT PRIMARY KEY, token_id TEXT NOT NULL, "
    "scope TEXT NOT NULL, filter_hash TEXT NOT NULL, snapshot_hash TEXT NOT NULL, "
    "offset INTEGER NOT NULL, expires_at TEXT NOT NULL)"
)
TABLES = (
    "CREATE TABLE api_idempotency (token_id TEXT NOT NULL, operation TEXT NOT NULL, "
    "key_hash TEXT NOT NULL, body_hash TEXT NOT NULL, result_json TEXT NOT NULL, "
    "PRIMARY KEY(token_id, operation, key_hash))",
    CURSOR_SCHEMA,
    "CREATE TABLE import_evidence (source_id TEXT PRIMARY KEY, document_json TEXT NOT NULL)",
)


def ensure_api_schema(db: sqlite3.Connection) -> None:
    row = db.execute("SELECT value FROM profile_meta WHERE key='apiFormatVersion'").fetchone()
    if row is not None:
        if row[0] != API_FORMAT:
            raise DomainError("PROFILE_FORMAT_UNSUPPORTED", "API 存储格式不兼容", 409)
        return
    # 组件按版本增量迁移，已有档案可继续使用原有的本体定义。
    for statement in TABLES:
        db.execute(statement)
    db.execute("INSERT INTO profile_meta VALUES ('apiFormatVersion', ?)", (API_FORMAT,))
