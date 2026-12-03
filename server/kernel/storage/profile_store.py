"""管理档案 SQLite 版本、路径检查、事务和资源快照。"""

import re
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any

from .clock import Clock, timestamp, utc_now
from .errors import DomainError
from .normalization import canonical_json
from .read_journal import AUDIT_SCHEMA, merge, writer

FORMAT_VERSION = "s1a.1"
SCHEMA_VERSION = 1
WRITE_WAIT_SECONDS = 5
type ReadEffect = Callable[[sqlite3.Connection, sqlite3.Connection], None]


def _raise_if_busy(exc: sqlite3.Error) -> None:
    # Extended codes such as BUSY_SNAPSHOT have the same low byte.
    if getattr(exc, "sqlite_errorcode", 0) & 0xFF in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
        raise DomainError("PROFILE_BUSY", "档案正在写入，请稍后重试", 503) from exc


SCHEMA = (
    """
CREATE TABLE profile_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE resources (
 rid TEXT PRIMARY KEY, kind TEXT NOT NULL, api_name TEXT NOT NULL, version INTEGER NOT NULL,
 document_json TEXT NOT NULL, hash TEXT NOT NULL, deleted INTEGER NOT NULL CHECK(deleted IN (0,1))
);
CREATE TABLE rid_registry (
 rid TEXT PRIMARY KEY, kind TEXT NOT NULL, resource_rid TEXT NOT NULL,
 changeset_id TEXT NOT NULL, actor_id TEXT NOT NULL
);
CREATE TABLE name_registry (name TEXT PRIMARY KEY, resource_rid TEXT NOT NULL UNIQUE);
CREATE TABLE ontology_commits (
 ontology_version INTEGER PRIMARY KEY, parent_version INTEGER NOT NULL,
 changeset_id TEXT NOT NULL UNIQUE, document_json TEXT NOT NULL
);
CREATE TABLE resource_versions (
 resource_rid TEXT NOT NULL, version INTEGER NOT NULL, document_json TEXT NOT NULL,
 hash TEXT NOT NULL, deleted INTEGER NOT NULL, commit_version INTEGER NOT NULL,
 PRIMARY KEY(resource_rid, version),
 FOREIGN KEY(commit_version) REFERENCES ontology_commits(ontology_version)
);
CREATE TRIGGER resource_history_no_update BEFORE UPDATE ON resource_versions
 BEGIN SELECT RAISE(ABORT, 'resource history is immutable'); END;
CREATE TRIGGER resource_history_no_delete BEFORE DELETE ON resource_versions
 BEGIN SELECT RAISE(ABORT, 'resource history is immutable'); END;
CREATE TABLE contract_versions (
 resource_rid TEXT NOT NULL, semantic_version TEXT NOT NULL,
 contract_json TEXT NOT NULL, hash TEXT NOT NULL,
 PRIMARY KEY(resource_rid, semantic_version)
);
CREATE TRIGGER contracts_no_update BEFORE UPDATE ON contract_versions
 BEGIN SELECT RAISE(ABORT, 'exact contract is immutable'); END;
CREATE TRIGGER contracts_no_delete BEFORE DELETE ON contract_versions
 BEGIN SELECT RAISE(ABORT, 'exact contract is immutable'); END;
CREATE TABLE reference_index (
 source_rid TEXT NOT NULL, path TEXT NOT NULL, target_rid TEXT NOT NULL,
 target_version TEXT, PRIMARY KEY(source_rid, path)
);
CREATE TABLE changesets (id TEXT PRIMARY KEY, document_json TEXT NOT NULL);
CREATE TABLE proposals (id TEXT PRIMARY KEY, document_json TEXT NOT NULL);
CREATE TABLE reviews (
 id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL REFERENCES proposals(id),
 document_json TEXT NOT NULL
);
CREATE TABLE validation_runs (
 id TEXT PRIMARY KEY, changeset_id TEXT NOT NULL REFERENCES changesets(id),
 revision INTEGER NOT NULL, ruleset_version TEXT NOT NULL, document_json TEXT NOT NULL
);
CREATE TABLE rule_results (
 run_id TEXT NOT NULL REFERENCES validation_runs(id), rule_id TEXT NOT NULL,
 document_json TEXT NOT NULL, PRIMARY KEY(run_id, rule_id)
);
CREATE TABLE tokens (
 token_hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, actor_id TEXT NOT NULL,
 role TEXT NOT NULL, operations_json TEXT NOT NULL, profile_id TEXT NOT NULL,
 origin TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE layouts (
 id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, view_kind TEXT NOT NULL,
 document_json TEXT NOT NULL, layout_version INTEGER NOT NULL
);
"""
    + ";\n".join(AUDIT_SCHEMA)
    + ";\n"
)


class ProfileStore:
    def __init__(self, manager: "ProfileManager", profile_id: str) -> None:
        self.manager = manager
        self.profile_id = profile_id
        self.directory = manager.profile_path(profile_id)
        self.ontology_path = self.directory / "ontology.sqlite"
        self.assets_path = self.directory / "assets.sqlite"
        self._active: ContextVar[sqlite3.Connection | None] = ContextVar(
            "ontology_transaction", default=None
        )
        self._read_effects: ContextVar[list[ReadEffect] | None] = ContextVar(
            "read_audit_and_cursors", default=None
        )

    def _connect(self) -> sqlite3.Connection:
        # Recheck containment at every open; a replaced directory must not redirect a token.
        self.manager.profile_path(self.profile_id)
        for path in (self.ontology_path, self.assets_path):
            if path.is_symlink() or not path.resolve().is_relative_to(self.directory.resolve()):
                raise DomainError("PROFILE_INVALID", "档案库路径不允许重定向", 403)
        if not self.ontology_path.is_file():
            raise DomainError("PROFILE_NOT_FOUND", "档案尚未创建", 404)
        db = sqlite3.connect(
            self.ontology_path.as_uri() + "?mode=rw",
            uri=True,
            isolation_level=None,
            timeout=WRITE_WAIT_SECONDS,
        )
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            meta = dict(db.execute("SELECT key, value FROM profile_meta").fetchall())
            schema_version = db.execute("PRAGMA user_version").fetchone()[0]
            if (
                meta.get("formatVersion") != FORMAT_VERSION
                or schema_version != SCHEMA_VERSION
                or meta.get("profileId") != self.profile_id
            ):
                raise DomainError("PROFILE_FORMAT_UNSUPPORTED", "档案格式不兼容；请保留旧库", 409)
        except sqlite3.DatabaseError as exc:
            db.close()
            _raise_if_busy(exc)
            raise DomainError(
                "PROFILE_FORMAT_UNSUPPORTED", "旧档案缺少受支持的格式信息", 409
            ) from exc
        except DomainError:
            db.close()
            raise
        return db

    @contextmanager
    def transaction(
        self, *, deferred: bool = False, wait: bool = True
    ) -> Iterator[sqlite3.Connection]:
        active = self._active.get()
        if active is not None:
            from uuid import uuid4

            name = "nested_" + uuid4().hex
            effects = self._read_effects.get()
            mark = len(effects) if effects is not None else 0
            active.execute(f"SAVEPOINT {name}")
            try:
                yield active
                active.execute(f"RELEASE SAVEPOINT {name}")
            except BaseException:
                if effects is not None:
                    del effects[mark:]
                active.execute(f"ROLLBACK TO SAVEPOINT {name}")
                active.execute(f"RELEASE SAVEPOINT {name}")
                raise
            return
        db = self._connect()
        context = self._active.set(db)
        try:
            if not wait:
                db.execute("PRAGMA busy_timeout=0")
            if db.execute("PRAGMA journal_mode").fetchone()[0] != "wal":
                db.execute("PRAGMA journal_mode=WAL")
            db.execute("BEGIN" if deferred else "BEGIN IMMEDIATE")
            if not deferred:
                merge(db)
            yield db
            db.commit()
        except sqlite3.OperationalError as exc:
            db.rollback()
            _raise_if_busy(exc)
            raise
        except BaseException:
            db.rollback()
            raise
        finally:
            self._active.reset(context)
            db.close()

    def request_transaction[T](
        self, work: Callable[[sqlite3.Connection], T], *, read_first: bool
    ) -> T:
        if read_first and self._active.get() is None:
            effects: list[ReadEffect] = []
            token = self._read_effects.set(effects)
            try:
                with self.transaction(deferred=True) as db:
                    result = work(db)
                    if db.total_changes:
                        # A persisted binding check or drift alert belongs to the same commit.
                        for effect in effects:
                            effect(db, db)
                        effects.clear()
            except DomainError as exc:
                # A lazy schema change or drift alert can require promoting the read snapshot.
                # Retry the fully rolled-back read once with a reserved writer.
                if exc.code != "PROFILE_BUSY" or not isinstance(exc.__cause__, sqlite3.Error):
                    raise
            else:
                if effects:
                    self._persist_read(effects)
                return result
            finally:
                self._read_effects.reset(token)
        with self.transaction() as db:
            return work(db)

    def finish_read(self, db: sqlite3.Connection, effect: ReadEffect) -> None:
        effects = self._read_effects.get()
        if effects is None:
            effect(db, db)
        else:
            effects.append(effect)

    def _persist_read(self, effects: list[ReadEffect]) -> None:
        try:
            with self.transaction(wait=False) as db:
                for effect in effects:
                    effect(db, db)
            return
        except DomainError as exc:
            if exc.code != "PROFILE_BUSY":
                raise
        # Read current authorizations in WAL while the primary writer is still busy.
        with self.read() as authority, writer(authority) as journal:
            for effect in effects:
                effect(authority, journal)

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        active = self._active.get()
        if active is not None:
            yield active
            return
        db = self._connect()
        try:
            db.execute("BEGIN")
            yield db
        except sqlite3.OperationalError as exc:
            _raise_if_busy(exc)
            raise
        finally:
            db.rollback()
            db.close()


class ProfileManager:
    """Trusted local host configuration, never constructed from request-body paths."""

    def __init__(self, root: Path, allowed_profiles: set[str], *, clock: Clock = utc_now) -> None:
        self.root = root.resolve()
        self.clock = clock
        for profile_id in allowed_profiles:
            self._validate_name(profile_id)
        self.allowed_profiles = frozenset(allowed_profiles)

    @staticmethod
    def _validate_name(profile_id: str) -> None:
        reserved = {
            "con",
            "prn",
            "aux",
            "nul",
            *(f"com{i}" for i in range(1, 10)),
            *(f"lpt{i}" for i in range(1, 10)),
        }
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", profile_id) or profile_id in reserved:
            raise DomainError("PROFILE_INVALID", "档案名不符合白名单命名规则")

    def profile_path(self, profile_id: str) -> Path:
        self._validate_name(profile_id)
        if profile_id not in self.allowed_profiles:
            raise DomainError("PROFILE_NOT_FOUND", "档案不在允许列表中", 404)
        path = self.root / profile_id
        if path.is_symlink() or path.resolve().parent != self.root:
            raise DomainError("PROFILE_INVALID", "档案路径不允许重定向", 403)
        return path

    def open(self, profile_id: str) -> ProfileStore:
        store = ProfileStore(self, profile_id)
        with store.read():
            pass
        return store

    def create_profile(self, profile_id: str, *, bootstrap_secret: str | None = None) -> str:
        """由本机所有者创建档案，同时签发一次性引导凭据。"""
        from server.kernel.storage.token_records import insert_token, token_hash

        if bootstrap_secret is not None and not re.fullmatch(
            r"[A-Za-z0-9_-]{64,128}", bootstrap_secret
        ):
            raise DomainError("TOKEN_DELIVERY_INVALID", "所有者引导凭据需为 64–128 位安全随机字符")

        path = self.profile_path(profile_id)
        if path.exists():
            raise DomainError("PROFILE_EXISTS", "档案已存在；不会覆盖或重置", 409)
        path.mkdir(parents=True)
        db = sqlite3.connect(path / "ontology.sqlite", isolation_level=None)
        try:
            db.execute("PRAGMA journal_mode=WAL")
            # An incomplete creation must not be silently reopened as a valid archive.
            db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)
            db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            db.executemany(
                "INSERT INTO profile_meta VALUES (?, ?)",
                [
                    ("formatVersion", FORMAT_VERSION),
                    ("profileId", profile_id),
                    ("ontologyVersion", "0"),
                    ("publishPolicy", "direct"),
                    ("createdAt", timestamp(self.clock)),
                ],
            )
            bootstrap = insert_token(
                db,
                self.clock,
                profile_id,
                "bootstrap",
                "bootstrap",
                set(),
                "human",
                ttl_seconds=600,
            )
            if bootstrap_secret is not None:
                db.execute(
                    "UPDATE tokens SET token_hash=? WHERE id=?",
                    (token_hash(bootstrap_secret), bootstrap.id),
                )
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()
        # 新档案先创建空资产库，资产表在首次使用时初始化。
        with sqlite3.connect(path / "assets.sqlite") as assets:
            assets.execute("PRAGMA user_version=0")
        return bootstrap_secret if bootstrap_secret is not None else bootstrap.secret

    def reissue_bootstrap(self, profile_id: str, *, bootstrap_secret: str | None = None) -> str:
        """Trusted local owner recovery; intentionally absent from the network service."""
        from uuid import uuid4

        from server.kernel.storage.token_records import insert_token, token_hash

        if bootstrap_secret is not None and not re.fullmatch(
            r"[A-Za-z0-9_-]{64,128}", bootstrap_secret
        ):
            raise DomainError("TOKEN_DELIVERY_INVALID", "所有者引导凭据需为 64–128 位安全随机字符")
        store = self.open(profile_id)
        with store.transaction() as db:
            now = timestamp(self.clock)
            db.execute("UPDATE tokens SET revoked_at=? WHERE revoked_at IS NULL", (now,))
            grant = insert_token(
                db,
                self.clock,
                profile_id,
                "bootstrap",
                "bootstrap",
                set(),
                "human",
                ttl_seconds=600,
            )
            if bootstrap_secret is not None:
                db.execute(
                    "UPDATE tokens SET token_hash=? WHERE id=?",
                    (token_hash(bootstrap_secret), grant.id),
                )
            db.execute(
                "INSERT INTO audit_events VALUES (?,?,?,?,?,?,?,?,?)",
                (
                    str(uuid4()),
                    "local-owner",
                    "human",
                    "bootstrapReissued",
                    profile_id,
                    str(uuid4()),
                    now,
                    "revokedAllTokens",
                    "{}",
                ),
            )
        return bootstrap_secret if bootstrap_secret is not None else grant.secret


def head_version(db: sqlite3.Connection) -> int:
    return int(
        db.execute("SELECT value FROM profile_meta WHERE key='ontologyVersion'").fetchone()[0]
    )


def current_documents(db: sqlite3.Connection) -> dict[str, dict[str, Any]]:
    import json

    return {
        row["rid"]: json.loads(row["document_json"])
        for row in db.execute("SELECT rid, document_json FROM resources WHERE deleted=0")
    }


def insert_contract(
    db: sqlite3.Connection, rid: str, semantic_version: str, document: dict[str, Any]
) -> None:
    """同一资源和版本的契约可以重复写入，但内容必须一致。"""
    from .normalization import fingerprint

    encoded = canonical_json(document)
    previous = db.execute(
        "SELECT contract_json FROM contract_versions WHERE resource_rid=? AND semantic_version=?",
        (rid, semantic_version),
    ).fetchone()
    if previous is not None:
        if previous[0] != encoded:
            raise DomainError("CONTRACT_IMMUTABLE_CONFLICT", "精确版本的契约内容不可覆盖", 409)
        return
    db.execute(
        "INSERT INTO contract_versions VALUES (?, ?, ?, ?)",
        (rid, semantic_version, encoded, fingerprint(document)),
    )
