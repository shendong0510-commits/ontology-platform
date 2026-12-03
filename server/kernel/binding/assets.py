"""维护小型逻辑资产目录，按来源读取表元数据和行。"""

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal

from pydantic import Field, ValidationError, model_validator

from server.kernel.ontology.models import DataType, StrictModel
from server.kernel.ontology.yaml_codec import loads
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_SAFE_INTEGER, canonical_json, fingerprint
from server.kernel.storage.profile_store import ProfileStore
from server.kernel.storage.read_limits import MAX_ASSET_ROWS
from server.kernel.storage.values import BASES, typed_value

ASSET_FORMAT = "s2.assets.1"
SCHEMA = (
    "CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE asset_tables (asset_id TEXT PRIMARY KEY, document_json TEXT NOT NULL)",
    "CREATE TABLE asset_columns (asset_id TEXT NOT NULL REFERENCES asset_tables(asset_id), "
    "name TEXT NOT NULL, ordinal INTEGER NOT NULL, document_json TEXT NOT NULL, "
    "PRIMARY KEY(asset_id,name))",
    "CREATE TABLE asset_rows (asset_id TEXT NOT NULL REFERENCES asset_tables(asset_id), "
    "row_key INTEGER NOT NULL, values_json TEXT NOT NULL, PRIMARY KEY(asset_id,row_key))",
)


class AssetColumn(StrictModel):
    name: str = Field(pattern=r"^[a-z][a-z0-9_]{0,99}$")
    dataType: DataType
    nullable: bool


class AssetTable(StrictModel):
    assetId: str = Field(pattern=r"^[a-z][a-z0-9_]{0,99}$")
    displayName: str = Field(min_length=1, max_length=200)
    description: str = Field(max_length=4000)
    schemaVersion: int = Field(ge=1, le=MAX_SAFE_INTEGER)
    dataVersion: int = Field(ge=1, le=MAX_SAFE_INTEGER)
    updatedAt: str
    columns: list[AssetColumn] = Field(min_length=1, max_length=200)
    rows: list[dict[str, Any]] = Field(max_length=MAX_ASSET_ROWS)

    @model_validator(mode="after")
    def column_contract(self) -> "AssetTable":
        names = [c.name for c in self.columns]
        if len(names) != len(set(names)) or any(c.dataType.base not in BASES for c in self.columns):
            raise ValueError("列重复或类型不支持")
        typed_value(self.updatedAt, {"base": "timestamp", "array": False}, nullable=False)
        for row in self.rows:
            if row.keys() != set(names):
                raise ValueError("样例行必须显式提供所有列")
            for col in self.columns:
                typed_value(row[col.name], col.dataType.model_dump(), nullable=col.nullable)
        return self


class Catalog(StrictModel):
    formatVersion: Literal["1.0"]
    catalogId: str
    notice: str | None = Field(default=None, max_length=500)
    asOf: str
    tables: list[AssetTable] = Field(max_length=50)

    @model_validator(mode="after")
    def metadata(self) -> "Catalog":
        if len({t.assetId for t in self.tables}) != len(self.tables):
            raise ValueError("资产标识须唯一")
        typed_value(self.asOf, {"base": "timestamp", "array": False}, nullable=False)
        return self


def read_asset_file(path: Path) -> dict[str, Any]:
    try:
        return Catalog.model_validate(
            loads(path.read_text(encoding="utf-8"), metadata_aliases=False)
        ).model_dump()
    except (ValidationError, ValueError) as exc:
        raise DomainError("ASSET_CATALOG_INVALID", "资产目录文件不符合契约") from exc


def checked_path(store: ProfileStore) -> Path:
    store.manager.profile_path(store.profile_id)
    path = store.assets_path
    if path.is_symlink() or path.resolve().parent != store.directory.resolve():
        raise DomainError("PROFILE_INVALID", "资产库路径不允许重定向", 403)
    return path


def check_format(db: sqlite3.Connection, profile_id: str) -> dict[str, Any]:
    try:
        meta = {r[0]: json.loads(r[1]) for r in db.execute("SELECT key,value FROM catalog_meta")}
    except sqlite3.DatabaseError as exc:
        raise DomainError(
            "ASSET_CATALOG_UNINITIALIZED", "资产目录为空，请先上传文件或登记数据源", 409
        ) from exc
    if meta.get("storageFormat") != ASSET_FORMAT or meta.get("profileId") != profile_id:
        raise DomainError("ASSET_FORMAT_UNSUPPORTED", "资产库格式或档案不兼容", 409)
    return meta


@contextmanager
def readonly_assets(store: ProfileStore) -> Iterator[sqlite3.Connection]:
    path = checked_path(store)
    if not path.is_file():
        raise DomainError("ASSET_CATALOG_UNINITIALIZED", "资产目录尚未加载", 409)
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, isolation_level=None, timeout=5)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        check_format(db, store.profile_id)
        yield db
    finally:
        db.rollback()
        db.close()


def read_catalog(db: sqlite3.Connection, *, asset_ids: set[str] | None = None) -> dict[str, Any]:
    meta = {r[0]: json.loads(r[1]) for r in db.execute("SELECT key,value FROM catalog_meta")}
    tables = {}
    for record in db.execute("SELECT asset_id,document_json FROM asset_tables ORDER BY asset_id"):
        if asset_ids is not None and record["asset_id"] not in asset_ids:
            continue
        table = json.loads(record["document_json"])
        table["columns"] = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT document_json FROM asset_columns WHERE asset_id=? ORDER BY ordinal",
                (record["asset_id"],),
            )
        ]
        table["rows"] = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT values_json FROM asset_rows WHERE asset_id=? ORDER BY row_key",
                (record["asset_id"],),
            )
        ]
        table.update(
            schemaHash=fingerprint(table["columns"]),
            dataHash=fingerprint(table["rows"], metadata_aliases=False, preserve_text=True),
            rowCount=len(table["rows"]),
        )
        tables[record["asset_id"]] = table
    return {**meta, "tables": tables}


def _write_table(db: sqlite3.Connection, table: dict[str, Any]) -> None:
    asset_id = table["assetId"]
    db.execute("DELETE FROM asset_columns WHERE asset_id=?", (asset_id,))
    db.execute("DELETE FROM asset_rows WHERE asset_id=?", (asset_id,))
    metadata = {
        k: v
        for k, v in table.items()
        if k
        not in {
            "columns",
            "rows",
            "schemaHash",
            "dataHash",
            "rowCount",
        }
    }
    db.execute(
        "INSERT INTO asset_tables VALUES (?,?) ON CONFLICT(asset_id) DO UPDATE "
        "SET document_json=excluded.document_json",
        (asset_id, canonical_json(metadata)),
    )
    db.executemany(
        "INSERT INTO asset_columns VALUES (?,?,?,?)",
        [(asset_id, c["name"], i, canonical_json(c)) for i, c in enumerate(table["columns"])],
    )
    db.executemany(
        "INSERT INTO asset_rows VALUES (?,?,?)",
        [
            (asset_id, i, canonical_json(row, metadata_aliases=False, preserve_text=True))
            for i, row in enumerate(table["rows"])
        ],
    )


def load_assets(store: ProfileStore, catalog: dict[str, Any]) -> dict[str, Any]:
    """Explicit local-owner initialization; existing catalogs are never overwritten."""
    catalog = Catalog.model_validate(catalog).model_dump()
    from server.kernel.binding.uploaded_assets import uploaded_tables

    # Hold the same profile writer lock as file confirmation until the catalog is visible.
    with store.transaction() as db:
        collisions = uploaded_tables(db, {table["assetId"] for table in catalog["tables"]})
        if collisions:
            raise DomainError(
                "ASSET_ID_CONFLICT",
                "待加载的目录与档案上传资产同名，请调整资产标识后再加载",
                409,
                [{"assetId": name} for name in sorted(collisions)],
            )
        return _initialize_catalog(store, catalog)


def _initialize_catalog(store: ProfileStore, catalog: dict[str, Any]) -> dict[str, Any]:
    db = sqlite3.connect(checked_path(store), isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall():
            check_format(db, store.profile_id)
            raise DomainError("ASSET_CATALOG_EXISTS", "资产目录已加载，不会覆盖", 409)
        for statement in SCHEMA:
            db.execute(statement)
        meta = {k: v for k, v in catalog.items() if k != "tables"}
        meta.update(storageFormat=ASSET_FORMAT, profileId=store.profile_id, catalogVersion=1)
        db.executemany(
            "INSERT INTO catalog_meta VALUES (?,?)",
            [(k, canonical_json(v)) for k, v in meta.items()],
        )
        for table in catalog["tables"]:
            _write_table(db, table)
        db.commit()
        return {
            "tables": len(catalog["tables"]),
            "rows": sum(len(t["rows"]) for t in catalog["tables"]),
        }
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()
