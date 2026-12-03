"""保存索引行、版本和不可变的发布成员关系。"""

import json
import sqlite3
from dataclasses import dataclass, replace
from typing import Any, Literal

from server.kernel.ontology.candidate import semantic
from server.kernel.ontology.definition_comparison import same_data_definition
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json

from .binding_checks import BindingInspector

FIRST_FORMAT = "read-models.1"
REFRESH_FORMAT = "read-models.2"
ORIGIN_FORMAT = "read-models.3"
FORMAT = "read-models.4"
TABLES = (
    "CREATE TABLE read_model_versions "
    "(version TEXT PRIMARY KEY, ontology_version INTEGER NOT NULL, built_at TEXT NOT NULL, "
    "source_observed_at TEXT NOT NULL, source_version TEXT NOT NULL)",
    "CREATE TABLE read_model_members "
    "(version TEXT NOT NULL REFERENCES read_model_versions(version), "
    "binding_rid TEXT NOT NULL, row_count INTEGER NOT NULL, definitions_json TEXT NOT NULL, "
    "assets_json TEXT NOT NULL, as_of TEXT, PRIMARY KEY(version,binding_rid))",
    "CREATE TABLE read_model_objects (version TEXT NOT NULL, binding_rid TEXT NOT NULL, "
    "object_key TEXT NOT NULL, values_json TEXT NOT NULL, "
    "PRIMARY KEY(version,binding_rid,object_key), "
    "FOREIGN KEY(version,binding_rid) REFERENCES read_model_members(version,binding_rid))",
    "CREATE TABLE read_model_pairs (version TEXT NOT NULL, binding_rid TEXT NOT NULL, "
    "source_key TEXT NOT NULL, target_key TEXT NOT NULL, "
    "PRIMARY KEY(version,binding_rid,source_key,target_key), "
    "FOREIGN KEY(version,binding_rid) REFERENCES read_model_members(version,binding_rid))",
    "CREATE INDEX read_model_pairs_reverse "
    "ON read_model_pairs(version,binding_rid,target_key,source_key)",
    "CREATE TABLE read_model_heads (binding_rid TEXT PRIMARY KEY, version TEXT NOT NULL, "
    "FOREIGN KEY(version,binding_rid) REFERENCES read_model_members(version,binding_rid))",
    "CREATE TABLE read_model_failures "
    "(binding_rid TEXT PRIMARY KEY, definitions_json TEXT NOT NULL, "
    "failed_at TEXT NOT NULL, code TEXT NOT NULL, message TEXT NOT NULL)",
)

REFRESH_TABLES = (
    "CREATE TABLE read_model_attempts (binding_rid TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, "
    "kind TEXT NOT NULL, definitions_json TEXT NOT NULL, expected_version TEXT, "
    "started_at TEXT NOT NULL, deadline TEXT NOT NULL)",
    "CREATE INDEX read_model_attempt_id ON read_model_attempts(attempt_id)",
    "CREATE TABLE read_model_invalidations (binding_rid TEXT NOT NULL, version TEXT NOT NULL, "
    "code TEXT NOT NULL, cause TEXT NOT NULL, message TEXT NOT NULL, "
    "observed_at TEXT NOT NULL, evidence TEXT NOT NULL, generation INTEGER NOT NULL, "
    "PRIMARY KEY(binding_rid,version), "
    "FOREIGN KEY(version,binding_rid) REFERENCES read_model_members(version,binding_rid))",
    "ALTER TABLE read_model_failures ADD COLUMN "
    "read_error TEXT NOT NULL DEFAULT 'READ_MODEL_BUILD_FAILED'",
)


def _storage_format(db: sqlite3.Connection) -> str | None:
    row = db.execute("SELECT value FROM profile_meta WHERE key='readModelFormatVersion'").fetchone()
    if not row:
        return None
    if row[0] not in {FIRST_FORMAT, REFRESH_FORMAT, ORIGIN_FORMAT, FORMAT}:
        raise DomainError("PROFILE_FORMAT_UNSUPPORTED", "对象读模型格式不兼容", 409)
    return str(row[0])


def ensure_storage(db: sqlite3.Connection) -> None:
    version = _storage_format(db)
    if version == FORMAT:
        return
    if version is None:
        for statement in TABLES:
            db.execute(statement)
    if version in (None, FIRST_FORMAT):
        for statement in REFRESH_TABLES:
            db.execute(statement)
    db.execute(
        "CREATE TABLE IF NOT EXISTS read_model_origins "
        "(version TEXT NOT NULL, binding_rid TEXT NOT NULL, object_key TEXT NOT NULL, "
        "origins_json TEXT NOT NULL, PRIMARY KEY(version,binding_rid,object_key), "
        "FOREIGN KEY(version,binding_rid,object_key) "
        "REFERENCES read_model_objects(version,binding_rid,object_key))"
    )
    for table in ("read_model_objects", "read_model_pairs"):
        if "end_generation" not in {r[1] for r in db.execute(f"PRAGMA table_info({table})")}:
            db.execute(f"ALTER TABLE {table} ADD COLUMN end_generation INTEGER")
    db.execute(
        "CREATE TABLE IF NOT EXISTS read_model_sync (version TEXT NOT NULL,"
        "binding_rid TEXT NOT NULL,"
        "lineage TEXT NOT NULL, generation INTEGER NOT NULL, method TEXT NOT NULL, added INTEGER "
        "NOT NULL, modified INTEGER NOT NULL, deleted INTEGER NOT NULL,"
        "duration_ms INTEGER NOT NULL,"
        "source_fence TEXT NOT NULL, PRIMARY KEY(version,binding_rid), "
        "FOREIGN KEY(version,binding_rid) REFERENCES read_model_members(version,binding_rid))"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS read_model_lineage ON read_model_sync"
        "(binding_rid,lineage,generation)"
    )
    db.execute(
        "INSERT INTO profile_meta VALUES ('readModelFormatVersion', ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (FORMAT,),
    )


def current_head(db: sqlite3.Connection, binding_rid: str) -> str | None:
    if _storage_format(db) is None:
        return None
    row = db.execute(
        "SELECT version FROM read_model_heads WHERE binding_rid=?", (binding_rid,)
    ).fetchone()
    return str(row[0]) if row else None


@dataclass(frozen=True)
class ReadModelAttempt:
    id: str
    kind: Literal["build", "refresh"]
    started_at: str
    deadline: str


@dataclass(frozen=True)
class UnavailablePublication:
    code: str
    cause: str
    message: str
    observed_at: str
    evidence: str
    generation: int = 0


def reserve_attempt(
    db: sqlite3.Connection,
    attempt: ReadModelAttempt,
    definitions: dict[str, dict[str, int]],
    heads: dict[str, str | None],
) -> None:
    db.executemany(
        "INSERT INTO read_model_attempts VALUES (?,?,?,?,?,?,?)",
        (
            (
                rid,
                attempt.id,
                attempt.kind,
                canonical_json(versions),
                heads[rid],
                attempt.started_at,
                attempt.deadline,
            )
            for rid, versions in definitions.items()
        ),
    )


def reservation(db: sqlite3.Connection, binding_rid: str) -> sqlite3.Row | None:
    row: sqlite3.Row | None = db.execute(
        "SELECT * FROM read_model_attempts WHERE binding_rid=?", (binding_rid,)
    ).fetchone()
    return row


def release_attempt(db: sqlite3.Connection, attempt_id: str) -> None:
    db.execute("DELETE FROM read_model_attempts WHERE attempt_id=?", (attempt_id,))


def record_failure(
    db: sqlite3.Connection,
    rid: str,
    definitions: dict[str, int],
    failure: UnavailablePublication,
) -> None:
    db.execute(
        "INSERT INTO read_model_failures "
        "(binding_rid,definitions_json,failed_at,code,message,read_error) "
        "VALUES (?,?,?,?,?,?) ON CONFLICT(binding_rid) DO UPDATE SET "
        "definitions_json=excluded.definitions_json,failed_at=excluded.failed_at,"
        "code=excluded.code,message=excluded.message,read_error=excluded.read_error",
        (
            rid,
            canonical_json(definitions),
            failure.observed_at,
            failure.cause,
            failure.message,
            failure.code,
        ),
    )


def invalidation(
    db: sqlite3.Connection, rid: str, version: str | None
) -> UnavailablePublication | None:
    if version is None:
        return None
    row = db.execute(
        "SELECT code,cause,message,observed_at,evidence,generation FROM read_model_invalidations "
        "WHERE binding_rid=? AND version=?",
        (rid, version),
    ).fetchone()
    return UnavailablePublication(*row) if row else None


def invalidate_member(
    db: sqlite3.Connection, rid: str, expected_version: str, failure: UnavailablePublication
) -> None:
    db.execute(
        "INSERT INTO read_model_invalidations "
        "SELECT binding_rid,version,?,?,?,?,?,1 FROM read_model_heads "
        "WHERE binding_rid=? AND version=? "
        "ON CONFLICT(binding_rid,version) DO UPDATE SET "
        "code=excluded.code,cause=excluded.cause,message=excluded.message,"
        "observed_at=excluded.observed_at,evidence=excluded.evidence,generation=generation+1 "
        "WHERE read_model_invalidations.evidence!=excluded.evidence",
        (
            failure.code,
            failure.cause,
            failure.message,
            failure.observed_at,
            failure.evidence,
            rid,
            expected_version,
        ),
    )


def published_dependencies(db: sqlite3.Connection) -> list[sqlite3.Row]:
    if _storage_format(db) is None:
        return []
    return db.execute(
        "SELECT binding_rid,version,definitions_json,assets_json FROM read_model_heads "
        "JOIN read_model_members USING (binding_rid,version)"
    ).fetchall()


def publication_matches(
    db: sqlite3.Connection, inspector: BindingInspector, binding: dict[str, Any], version: str
) -> bool:
    row = db.execute(
        "SELECT definitions_json FROM read_model_members WHERE binding_rid=? AND version=?",
        (binding["rid"], version),
    ).fetchone()
    return row is not None and contracts_current(db, inspector, binding, json.loads(row[0]))


def definition_versions(inspector: BindingInspector, binding: dict[str, Any]) -> dict[str, int]:
    return {rid: doc["version"] for rid, doc in inspector.dependency_documents(binding).items()}


def _binding_data(document: dict[str, Any]) -> dict[str, Any]:
    value = semantic(document)
    for field in ("displayName", "description", "aliases"):
        value.pop(field, None)
    return value


def same_contract(before: dict[str, Any], after: dict[str, Any]) -> bool:
    if before["version"] == after["version"]:
        return before == after
    if before["kind"] == after["kind"] == "binding":
        return _binding_data(before) == _binding_data(after)
    return same_data_definition(before, after)


def contracts_current(
    db: sqlite3.Connection,
    inspector: BindingInspector,
    binding: dict[str, Any],
    recorded: dict[str, int],
) -> bool:
    current = inspector.dependency_documents(binding)
    if current.keys() != recorded.keys():
        return False
    for rid, version in recorded.items():
        doc = current[rid]
        if version == doc["version"]:
            continue
        # A structural change followed by a reversal still begins a new publication lineage.
        history = db.execute(
            "SELECT document_json,deleted FROM resource_versions "
            "WHERE resource_rid=? AND version>=? AND version<?",
            (rid, version, doc["version"]),
        )
        count = 0
        for old, deleted in history:
            if deleted or not same_contract(json.loads(old), doc):
                return False
            count += 1
        if count != doc["version"] - version:
            return False
    return True


def encode_value(value: Any, *, preserve_text: bool = False) -> str:
    return canonical_json(value, metadata_aliases=False, preserve_text=preserve_text)


@dataclass(frozen=True)
class PublishedMember:
    version: str
    binding_rid: str
    built_at: str
    source_observed_at: str
    as_of: str | None
    assets: list[dict[str, Any]]
    row_count: int

    lineage: str | None = None
    generation: int = 0

    def records(
        self,
        table: Literal["objects", "pairs"],
        columns: str,
        *,
        predicate: str = "",
        with_origins: bool = False,
    ) -> tuple[str, tuple[Any, ...]]:
        join = (
            " LEFT JOIN read_model_origins AS o USING(version,binding_rid,object_key)"
            if with_origins
            else ""
        )
        query = f"SELECT {columns} FROM read_model_{table} AS r" + join
        if not self.generation:
            return query + " WHERE r.version=? AND r.binding_rid=?" + predicate, (
                self.version,
                self.binding_rid,
            )
        return (
            query + " JOIN read_model_sync AS s USING(version,binding_rid) "
            "WHERE s.binding_rid=? AND s.lineage=? AND s.generation<=? "
            "AND (r.end_generation IS NULL OR r.end_generation>?)" + predicate,
            (self.binding_rid, self.lineage, self.generation, self.generation),
        )

    def origins(self, db: sqlite3.Connection, key: str | int) -> dict[str, list[str]]:
        sql, args = self.records(
            "objects", "o.origins_json", predicate=" AND r.object_key=?", with_origins=True
        )
        row = db.execute(sql, (*args, encode_value(key))).fetchone()
        return json.loads(row[0]) if row and row[0] else {}

    def context(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "builtAt": self.built_at,
            "sourceObservedAt": self.source_observed_at,
            "asOf": self.as_of,
        }

    def rows(self, db: sqlite3.Connection) -> list[dict[str, Any]]:
        return [json.loads(row[0]) for row in db.execute(*self.records("objects", "values_json"))]

    def one(self, db: sqlite3.Connection, key: str | int) -> dict[str, Any] | None:
        sql, args = self.records("objects", "values_json", predicate=" AND r.object_key=?")
        row = db.execute(sql, (*args, encode_value(key))).fetchone()
        return json.loads(row[0]) if row else None

    def pairs(
        self, db: sqlite3.Connection, key: str | int | None = None, own_index: int = 0
    ) -> set[tuple[str | int, str | int]]:
        query, parameters = self.records("pairs", "source_key,target_key")
        if key is not None:
            query += " AND source_key=?" if own_index == 0 else " AND target_key=?"
            parameters = (*parameters, encode_value(key))
        return {(json.loads(row[0]), json.loads(row[1])) for row in db.execute(query, parameters)}


@dataclass(frozen=True)
class ReadModelState:
    state: Literal[
        "unbuilt", "ready", "failed", "stale", "refreshing", "unavailable", "interrupted"
    ]
    member: PublishedMember | None = None
    last_success: PublishedMember | None = None
    code: str | None = None
    message: str | None = None
    failed_at: str | None = None
    failure_code: str | None = None
    refresh_started_at: str | None = None
    attempt_kind: Literal["build", "refresh"] | None = None

    def _message(self, show_reason: bool) -> str | None:
        if show_reason or self.failure_code is None:
            return self.message
        return {
            "READ_MODEL_BUILD_FAILED": "对象读模型构建失败",
            "READ_MODEL_REFRESH_FAILED": "对象读模型刷新失败",
            "READ_MODEL_SOURCE_UNAVAILABLE": "读模型依赖的来源不可用",
            "READ_MODEL_SOURCE_CHANGED": "读模型依赖的来源已变化",
            "READ_MODEL_REFRESH_INTERRUPTED": "对象读模型构建或刷新已中断",
        }.get(self.code or "", "对象读模型当前不可读取")

    def context(self) -> dict[str, Any] | None:
        if self.member is None:
            return None
        return {
            **self.member.context(),
            **(
                {"refreshing": True, "refreshStartedAt": self.refresh_started_at}
                if self.refresh_started_at
                else {}
            ),
        }

    def public(self, *, show_reason: bool) -> dict[str, Any]:
        return {
            "state": self.state,
            "readable": self.member is not None,
            **(
                {**self.member.context(), "rowCount": self.member.row_count}
                if self.member is not None
                else {}
            ),
            **({"code": self.code, "message": self._message(show_reason)} if self.code else {}),
            **(
                {"lastSuccess": self.last_success.context()}
                if self.last_success and self.state != "ready"
                else {}
            ),
            **(
                {"refreshStartedAt": self.refresh_started_at, "attemptKind": self.attempt_kind}
                if self.refresh_started_at
                else {}
            ),
            **(
                {
                    "failedAt": self.failed_at,
                    **({"failureCode": self.failure_code} if show_reason else {}),
                }
                if self.failed_at
                else {}
            ),
        }

    def require(self, *, target: str, show_reason: bool) -> PublishedMember:
        if self.member is not None:
            return self.member
        assert self.code and self.message
        detail: dict[str, Any] = {"state": self.state}
        if show_reason:
            detail["target"] = target
            if self.failure_code:
                detail["cause"] = self.failure_code
        raise DomainError(self.code, self._message(show_reason) or self.message, 409, [detail])


def _registered_member(
    db: sqlite3.Connection, inspector: BindingInspector, binding: dict[str, Any]
) -> bool:
    from .warehouse import registry

    assets = inspector.asset_ids(binding)
    return any(assets.intersection(source["tables"]) for source in registry(db).values())


def _base_state(
    db: sqlite3.Connection, inspector: BindingInspector, binding: dict[str, Any], storage: str
) -> ReadModelState:
    unbuilt = ReadModelState("unbuilt", code="READ_MODEL_UNBUILT", message="对象读模型尚未构建")
    rid = binding["rid"]
    row = db.execute(
        "SELECT v.version,v.built_at,v.source_observed_at,m.row_count,m.definitions_json,"
        "m.assets_json,m.as_of FROM read_model_heads AS h "
        "JOIN read_model_members AS m USING (version,binding_rid) "
        "JOIN read_model_versions AS v USING (version) WHERE h.binding_rid=?",
        (rid,),
    ).fetchone()
    sync = None
    if row and storage == FORMAT:
        sync = db.execute(
            "SELECT lineage,generation FROM read_model_sync WHERE binding_rid=? AND version=?",
            (rid, row["version"]),
        ).fetchone()
    member = (
        PublishedMember(
            row["version"],
            rid,
            row["built_at"],
            row["source_observed_at"],
            row["as_of"],
            json.loads(row["assets_json"]),
            row["row_count"],
            sync[0] if sync else None,
            sync[1] if sync else 0,
        )
        if row
        else None
    )
    readable = member is not None and contracts_current(
        db, inspector, binding, json.loads(row["definitions_json"])
    )
    if readable and member is not None and storage != FIRST_FORMAT:
        if blocked := invalidation(db, rid, member.version):
            return _blocked_state(blocked, member)
    error_field = "read_error" if storage != FIRST_FORMAT else "'READ_MODEL_BUILD_FAILED'"
    failure = db.execute(
        f"SELECT definitions_json,failed_at,code,message,{error_field} AS read_error "
        "FROM read_model_failures WHERE binding_rid=?",
        (rid,),
    ).fetchone()
    if failure and contracts_current(
        db, inspector, binding, json.loads(failure["definitions_json"])
    ):
        rejected = _blocked_state(
            UnavailablePublication(
                failure["read_error"], failure["code"], failure["message"], failure["failed_at"], ""
            ),
            member,
        )
        if not readable:
            return rejected
        # 新一轮索引的故障可见，同时保留上一版已经成功发布的对象和关系。
        if storage != FIRST_FORMAT and _registered_member(db, inspector, binding):
            return replace(rejected, member=member)
    if readable:
        return ReadModelState("ready", member=member, last_success=member)
    if row:
        return ReadModelState(
            "stale",
            last_success=member,
            code="READ_MODEL_STALE",
            message="已发布版本与当前定义或挂接不一致，请为当前挂接构建",
        )
    return unbuilt


def _blocked_state(
    failure: UnavailablePublication, last_success: PublishedMember | None
) -> ReadModelState:
    state: Literal["interrupted", "unavailable", "failed"] = "failed"
    if failure.code == "READ_MODEL_REFRESH_INTERRUPTED":
        state = "interrupted"
    elif failure.code in {"READ_MODEL_SOURCE_UNAVAILABLE", "READ_MODEL_SOURCE_CHANGED"}:
        state = "unavailable"
    return ReadModelState(
        state,
        last_success=last_success,
        code=failure.code,
        message=failure.message,
        failed_at=failure.observed_at,
        failure_code=failure.cause,
    )


def interrupted(attempt: sqlite3.Row) -> UnavailablePublication:
    return UnavailablePublication(
        "READ_MODEL_REFRESH_INTERRUPTED",
        "READ_MODEL_ATTEMPT_EXPIRED",
        "构建或刷新未在本机期限内完成，请查验后重试",
        attempt["deadline"],
        attempt["attempt_id"],
    )


def read_model_state(
    db: sqlite3.Connection, inspector: BindingInspector, binding: dict[str, Any], now: str
) -> ReadModelState:
    storage = _storage_format(db)
    if storage is None:
        return ReadModelState("unbuilt", code="READ_MODEL_UNBUILT", message="对象读模型尚未构建")
    base = _base_state(db, inspector, binding, storage)
    if storage == FIRST_FORMAT:
        return base
    attempt = reservation(db, binding["rid"])
    head = base.last_success.version if base.last_success else None
    if (
        not attempt
        or attempt["expected_version"] != head
        or not contracts_current(db, inspector, binding, json.loads(attempt["definitions_json"]))
    ):
        return base
    if attempt["deadline"] <= now:
        expired = _blocked_state(interrupted(attempt), base.last_success)
        if base.member and _registered_member(db, inspector, binding):
            return replace(expired, member=base.member, message="本次索引超时，仍可读取上一版")
        return expired
    return replace(
        base,
        state="refreshing",
        refresh_started_at=attempt["started_at"],
        attempt_kind=attempt["kind"],
    )
