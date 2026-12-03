"""保存模型配置和任务记录，供本体校验读取已归档的证据。"""

import json
import sqlite3
from typing import Any

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json

TABLES = frozenset({"model_providers", "model_jobs"})
ACTIVE_JOB_STATES = frozenset({"queued", "running"})


def ensure_schema(db: sqlite3.Connection) -> None:
    for table in sorted(TABLES):
        db.execute(
            f"CREATE TABLE IF NOT EXISTS {table} (id TEXT PRIMARY KEY, document_json TEXT NOT NULL)"
        )


def load(db: sqlite3.Connection, table: str, identity: str) -> dict[str, Any]:
    if table not in TABLES:
        raise ValueError("unknown model table")
    row = db.execute(f"SELECT document_json FROM {table} WHERE id=?", (identity,)).fetchone()
    if row is None:
        raise DomainError(
            "MODEL_JOB_NOT_FOUND" if table == "model_jobs" else "MODEL_PROVIDER_NOT_FOUND",
            "模型任务不存在" if table == "model_jobs" else "模型提供方不存在；请先配置或选择 mock",
            404,
        )
    result: dict[str, Any] = json.loads(row[0])
    return result


def save(db: sqlite3.Connection, table: str, doc: dict[str, Any]) -> None:
    if table not in TABLES:
        raise ValueError("unknown model table")
    db.execute(
        f"INSERT INTO {table} VALUES (?,?) ON CONFLICT(id) "
        "DO UPDATE SET document_json=excluded.document_json",
        (doc["id"], canonical_json(doc)),
    )


def all_records(db: sqlite3.Connection, table: str) -> list[dict[str, Any]]:
    if table not in TABLES:
        raise ValueError("unknown model table")
    return [
        json.loads(row[0])
        for row in db.execute(f"SELECT document_json FROM {table} ORDER BY rowid")
    ]


def retain_job_inputs(db: sqlite3.Connection, job: dict[str, Any]) -> None:
    if not job["changeSetId"]:
        return
    db.execute(
        "CREATE TABLE IF NOT EXISTS changeset_model_inputs (changeset_id TEXT PRIMARY KEY "
        "REFERENCES changesets(id) ON DELETE CASCADE, document_json TEXT NOT NULL)"
    )
    record = {k: job[k] for k in ("id", "evidence", "inputHashes", "promptTemplateVersion")}
    db.execute(
        "INSERT INTO changeset_model_inputs VALUES (?,?)",
        (job["changeSetId"], canonical_json(record)),
    )


def _job_context(db: sqlite3.Connection, changeset_id: str) -> dict[str, Any] | None:
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='changeset_model_inputs'").fetchone():
        row = db.execute(
            "SELECT document_json FROM changeset_model_inputs WHERE changeset_id=?", (changeset_id,)
        ).fetchone()
        if row:
            archived: dict[str, Any] = json.loads(row[0])
            return archived
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='model_jobs'").fetchone():
        row = db.execute(
            "SELECT document_json FROM model_jobs WHERE "
            "json_extract(document_json,'$.changeSetId')=?",
            (changeset_id,),
        ).fetchone()
        if row:
            job: dict[str, Any] = json.loads(row[0])
            return job
    return None


def job_evidence(db: sqlite3.Connection, changeset_id: str) -> dict[str, frozenset[str]] | None:
    job = _job_context(db, changeset_id)
    return {key: frozenset(value) for key, value in job["evidence"].items()} if job else None


def job_input_dependencies(db: sqlite3.Connection, changeset_id: str) -> dict[str, Any]:
    job = _job_context(db, changeset_id)
    if not job:
        return {}
    return {
        "jobId": job["id"],
        "inputHashes": job["inputHashes"],
        "promptTemplateVersion": job["promptTemplateVersion"],
    }
