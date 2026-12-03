"""从同一对象库快照导出 DuckDB 文件，登记幂等回执并恢复中断的文件操作。"""

import json
import os
import re
import sqlite3
from itertools import batched
from pathlib import Path
from typing import Any
from uuid import uuid4

import duckdb

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.base import ServiceBase
from server.kernel.binding.binding_checks import is_materialized, object_binding
from server.kernel.binding.source_reader import RegisteredSourceReader
from server.kernel.binding.warehouse import identifier, registry
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json
from server.kernel.storage.profile_store import current_documents
from server.kernel.storage.token_records import token_hash

from .object_reader import ObjectReader

type Doc = dict[str, Any]
MAX_OBJECT_EXPORT_ROWS = 100_000
MAX_OBJECT_EXPORT_BYTES = 64 * 1024 * 1024
SQL_TYPES = {
    "string": "VARCHAR",
    "boolean": "BOOLEAN",
    "integer": "BIGINT",
    "double": "DOUBLE",
    "decimal": "VARCHAR",
    "date": "DATE",
    "timestamp": "TIMESTAMPTZ",
}


def _schema(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE TABLE IF NOT EXISTS object_exports (id TEXT PRIMARY KEY, state TEXT NOT NULL,"
        "actor TEXT NOT NULL, manifest TEXT NOT NULL, file_mark TEXT)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS object_export_keys (actor TEXT NOT NULL,"
        "key_hash TEXT NOT NULL,"
        "request TEXT NOT NULL, export_id TEXT NOT NULL REFERENCES object_exports(id),"
        "PRIMARY KEY(actor,key_hash))"
    )


def _mark(path: Path) -> str:
    stat = path.stat()
    return f"{stat.st_dev}/{stat.st_ino}/{stat.st_size}/{stat.st_mtime_ns}"


class ObjectExports(ServiceBase):
    def _directory(self) -> Path:
        directory = self.store.directory / "exports"
        if directory.is_symlink() or directory.resolve().parent != self.store.directory:
            raise DomainError("EXPORT_PATH_INVALID", "导出目录不可重定向", 409)
        directory.mkdir(exist_ok=True)
        return directory

    def _paths(self, identity: str) -> tuple[Path, Path]:
        if not re.fullmatch("[0-9a-f]{32}", identity):
            raise DomainError("EXPORT_NOT_FOUND", "导出文件不存在", 404)
        directory = self._directory()
        final, stage = directory / (identity + ".duckdb"), directory / (identity + ".building")
        for path in (final, stage, stage.with_suffix(".building.wal")):
            if path.is_symlink() or path.resolve().parent != directory:
                raise DomainError("EXPORT_PATH_INVALID", "导出文件不可重定向", 409)
        return final, stage

    def _operator(self, db: sqlite3.Connection, ctx: AuthContext) -> Principal:
        actor = self._human_operator(db, ctx, "assets:read")
        self._auth(db, ctx, "instances:read")
        return actor

    @staticmethod
    def _key(db: sqlite3.Connection, actor: str, key: str, request: str) -> str | None:
        if not key.strip() or len(key) > 200:
            raise DomainError("IDEMPOTENCY_KEY_REQUIRED", "请提供 1–200 字符的幂等键")
        previous = db.execute(
            "SELECT request,export_id FROM object_export_keys WHERE actor=? AND key_hash=?",
            (actor, token_hash(key)),
        ).fetchone()
        if previous and previous[0] != request:
            raise DomainError("IDEMPOTENCY_CONFLICT", "此幂等键已用于另一项导出操作", 409)
        return str(previous[1]) if previous else None

    def _write(
        self, db: sqlite3.Connection, actor: Principal, names: list[str], stage: Path
    ) -> Doc:
        docs = current_documents(db)
        now = timestamp(self.clock)
        tables: list[Doc] = []
        byte_count = row_count = 0
        with duckdb.connect(
            str(stage),
            config={
                "threads": "1",
                "enable_external_access": "false",
                "max_temp_directory_size": "0B",
            },
        ) as target:
            target.execute("CREATE SCHEMA _ontology")
            target.execute(
                "CREATE TABLE _ontology.exports (object_type VARCHAR,index_version VARCHAR,"
                "exported_at TIMESTAMPTZ,row_count BIGINT)"
            )
            for name in names:
                obj = next(
                    (
                        d
                        for d in docs.values()
                        if d["kind"] == "objectType" and d["apiName"] == name
                    ),
                    None,
                )
                if obj is None:
                    raise DomainError("RESOURCE_NOT_FOUND", "选择的对象类型不存在", 404)
                if not obj.get("editOnly") and not is_materialized(object_binding(docs, name)):
                    raise DomainError("EXPORT_NOT_INDEXED", "请先将所选类型索引到对象库", 409)
                read = ObjectReader(
                    db,
                    actor,
                    docs,
                    RegisteredSourceReader(self.store),
                    clock=self.clock,
                    profile_id=self.store.profile_id,
                    name=name,
                )
                view = read.view(name)
                rows = view.rows
                row_count += len(rows)
                if row_count > MAX_OBJECT_EXPORT_ROWS:
                    raise DomainError("EXPORT_LIMIT", "导出超过对象行数上限", 413)
                fields = obj["properties"]
                columns = [p["apiName"] for p in fields]
                if len({c.casefold() for c in columns}) != len(columns):
                    raise DomainError("EXPORT_COLUMN_CONFLICT", "有属性名在 DuckDB 中重名", 409)
                types = [
                    SQL_TYPES[p["dataType"]["base"]] + ("[]" if p["dataType"]["array"] else "")
                    for p in fields
                ]
                schema = ", ".join(
                    f"{identifier(c)} {t}" for c, t in zip(columns, types, strict=True)
                )
                table = "main." + identifier(name)
                target.execute(f"CREATE TABLE {table} ({schema})")
                projections = ", ".join(f"unnest(?::{t}[])" for t in types)
                for group in batched(rows, 256):
                    records = []
                    for row in group:
                        logical = read.derived.logical_row(name, row)
                        record = [logical.get(c) for c in columns]
                        byte_count += len(
                            canonical_json(
                                record, metadata_aliases=False, preserve_text=True
                            ).encode()
                        )
                        if byte_count > MAX_OBJECT_EXPORT_BYTES:
                            raise DomainError("EXPORT_LIMIT", "导出数据超过字节上限", 413)
                        records.append(record)
                    target.execute(
                        f"INSERT INTO {table} SELECT {projections}",
                        [list(values) for values in zip(*records, strict=True)],
                    )
                version = view.publication.version if view.publication else None
                target.execute(
                    "INSERT INTO _ontology.exports VALUES (?,?,?,?)",
                    [name, version, now, len(rows)],
                )
                tables.append({"objectType": name, "indexVersion": version, "rowCount": len(rows)})
                read.verify_snapshot()
        size = stage.stat().st_size
        if size > MAX_OBJECT_EXPORT_BYTES:
            raise DomainError("EXPORT_LIMIT", "导出文件超过字节上限", 413)
        return {"exportedAt": now, "tables": tables, "rowCount": row_count, "bytes": size}

    def create(self, ctx: AuthContext, names: list[str], key: str) -> Doc:
        if not 1 <= len(names) <= 128 or len({n.casefold() for n in names}) != len(names):
            raise DomainError("SCHEMA_INVALID", "请选择 1–128 个名称不同的对象类型")
        request = canonical_json(["create", sorted(names)])
        with self.store.transaction() as db:
            actor = self._operator(db, ctx)
            _schema(db)
            identity = self._key(db, actor.actor_id, key, request)
            if identity is None:
                identity = uuid4().hex
                final, stage = self._paths(identity)
                if final.exists() or stage.exists():
                    raise DomainError("EXPORT_FILE_CONFLICT", "导出文件名已存在", 409)
                db.execute(
                    "INSERT INTO object_exports VALUES (?,'reserved',?,'{}',NULL)",
                    (identity, actor.actor_id),
                )
                db.execute(
                    "INSERT INTO object_export_keys VALUES (?,?,?,?)",
                    (actor.actor_id, token_hash(key), request, identity),
                )
        with self.store.transaction() as db:
            actor = self._operator(db, ctx)
            row = db.execute("SELECT * FROM object_exports WHERE id=?", (identity,)).fetchone()
            final, stage = self._paths(identity)
            if row["state"] == "reserved":
                self._clear_stage(stage)
                try:
                    manifest = {
                        "id": identity,
                        "fileName": final.name,
                        **self._write(db, actor, names, stage),
                    }
                    self._operator(db, ctx)
                    db.execute(
                        "UPDATE object_exports SET state='prepared',manifest=?,file_mark=? "
                        "WHERE id=?",
                        (canonical_json(manifest), _mark(stage), identity),
                    )
                except BaseException as exc:
                    self._clear_stage(stage)
                    if isinstance(exc, (duckdb.Error, OSError)):
                        raise DomainError("EXPORT_WRITE_FAILED", "导出文件写入失败", 409) from None
                    raise
        with self.store.transaction() as db:
            self._operator(db, ctx)
            self._recover(db, identity)
            result: Doc = json.loads(
                db.execute(
                    "SELECT manifest FROM object_exports WHERE id=?", (identity,)
                ).fetchone()[0]
            )
        with self.store.transaction() as db:
            self._recover(db, identity)
        return result

    @staticmethod
    def _clear_stage(stage: Path) -> None:
        stage.with_suffix(".building.wal").unlink(missing_ok=True)
        stage.unlink(missing_ok=True)

    def _recover(self, db: sqlite3.Connection, identity: str) -> None:
        row = db.execute("SELECT * FROM object_exports WHERE id=?", (identity,)).fetchone()
        final, stage = self._paths(identity)
        state = row["state"]
        if state == "reserved":
            self._clear_stage(stage)
            return
        if state == "prepared":
            if not stage.is_file() or _mark(stage) != row["file_mark"]:
                raise DomainError("EXPORT_FILE_CONFLICT", "导出暂存文件已变化", 409)
            if final.exists():
                if not final.samefile(stage):
                    raise DomainError("EXPORT_FILE_CONFLICT", "导出文件名已被占用", 409)
            else:
                os.link(stage, final)
            db.execute("UPDATE object_exports SET state='ready' WHERE id=?", (identity,))
            self._receipt(db, row["actor"], identity, "objectDataExported")
        elif state == "ready":
            self._clear_stage(stage)
        elif state == "deleting":
            if final.exists():
                if any(Path(s["path"]).resolve() == final for s in registry(db).values()):
                    raise DomainError("EXPORT_IN_USE", "文件已登记为来源", 409)
                if _mark(final) != row["file_mark"]:
                    raise DomainError("EXPORT_FILE_CONFLICT", "导出文件已被替换", 409)
                final.unlink()
            self._clear_stage(stage)
            db.execute("UPDATE object_exports SET state='deleted' WHERE id=?", (identity,))
            self._receipt(db, row["actor"], identity, "objectDataExportDeleted")

    def _receipt(self, db: sqlite3.Connection, actor: str, identity: str, operation: str) -> None:
        principal = Principal("", actor, "operator", frozenset(), "human")
        self._audit(db, AuthContext(None), principal, operation, identity)

    def recover(self) -> None:
        with self.store.read() as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='object_exports'").fetchone():
                return
        with self.store.transaction() as db:
            for row in db.execute(
                "SELECT id FROM object_exports WHERE state!='deleted'"
            ).fetchall():
                self._recover(db, row[0])

    def listing(self, ctx: AuthContext) -> Doc:
        with self.store.read() as db:
            self._operator(db, ctx)
        self.recover()
        with self.store.transaction() as db:
            self._operator(db, ctx)
            _schema(db)
            items = [
                json.loads(r[0])
                for r in db.execute(
                    "SELECT manifest FROM object_exports WHERE state='ready' ORDER BY rowid DESC"
                )
            ]
            return {"items": items, "total": len(items)}

    def delete(self, ctx: AuthContext, identity: str, key: str) -> Doc:
        request = canonical_json(["delete", identity])
        with self.store.transaction() as db:
            actor = self._operator(db, ctx)
            _schema(db)
            previous = self._key(db, actor.actor_id, key, request)
            row = db.execute("SELECT state FROM object_exports WHERE id=?", (identity,)).fetchone()
            if row is None or (not previous and row[0] != "ready"):
                raise DomainError("EXPORT_NOT_FOUND", "导出文件不存在", 404)
            if not previous:
                final, _ = self._paths(identity)
                if any(Path(s["path"]).resolve() == final for s in registry(db).values()):
                    raise DomainError("EXPORT_IN_USE", "文件已登记为来源", 409)
                db.execute(
                    "INSERT INTO object_export_keys VALUES (?,?,?,?)",
                    (actor.actor_id, token_hash(key), request, identity),
                )
                db.execute(
                    "UPDATE object_exports SET state='deleting',actor=? WHERE id=?",
                    (actor.actor_id, identity),
                )
        with self.store.transaction() as db:
            self._operator(db, ctx)
            self._recover(db, identity)
        return {"id": identity, "deleted": True}
