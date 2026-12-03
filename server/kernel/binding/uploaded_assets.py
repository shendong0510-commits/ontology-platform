"""管理档案上传文件的短期预览和已登记快照。"""

import json
import sqlite3
from datetime import timedelta
from typing import Any
from uuid import uuid4

from pydantic import Field, field_validator

from server.kernel.access.identity import AuthContext
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint
from server.kernel.storage.profile_store import current_documents
from server.kernel.storage.values import typed_value

from .binding_checks import BindingInspector
from .column_sources import binding_assets
from .materialized_runtime import observe_sources
from .source_management import SourceService
from .warehouse import registry

PREVIEW_MINUTES = 30
PREVIEW_ROWS = 10
MAX_PENDING = 8


class UploadOptions(StrictModel):
    assetId: str = Field(pattern=r"^[a-z][a-z0-9_]{0,99}$")
    displayName: str | None = Field(default=None, min_length=1, max_length=200)
    sheet: str | None = Field(default=None, min_length=1, max_length=100)
    sourceUpdatedAt: str | None = None

    @field_validator("sourceUpdatedAt")
    @classmethod
    def valid_time(cls, value: str | None) -> str | None:
        typed_value(value, {"base": "timestamp", "array": False})
        return value


class ConfirmUpload(StrictModel):
    columnTypes: dict[str, str] = Field(default_factory=dict, max_length=200)
    excludeColumns: list[str] = Field(default_factory=list, max_length=200)


def _ensure_storage(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE TABLE IF NOT EXISTS uploaded_assets "
        "(asset_id TEXT PRIMARY KEY, metadata TEXT NOT NULL, rows_json TEXT NOT NULL)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS asset_import_previews "
        "(id TEXT PRIMARY KEY, actor TEXT NOT NULL, asset_id TEXT NOT NULL, filename TEXT NOT NULL,"
        "options TEXT NOT NULL, base_version INTEGER NOT NULL, expires TEXT NOT NULL, "
        "file BLOB NOT NULL)"
    )


def uploaded_tables(
    db: sqlite3.Connection, ids: set[str] | None, *, with_rows: bool = False
) -> dict[str, Any]:
    # Reading an older profile (including read-only MCP reads) must not initialize a table.
    if (
        ids == set()
        or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='uploaded_assets'"
        ).fetchone()
    ):
        return {}
    fields = "asset_id, metadata, rows_json" if with_rows else "asset_id, metadata"
    query = "SELECT " + fields + " FROM uploaded_assets"
    if ids:
        query += " WHERE asset_id IN (" + ",".join("?" for _ in ids) + ")"
    result = {}
    for row in db.execute(query + " ORDER BY asset_id", tuple(ids or ())):
        table = json.loads(row["metadata"])
        if with_rows:
            table["rows"] = json.loads(row["rows_json"])
        result[row["asset_id"]] = table
    return result


def _users(documents: dict[str, Any], asset: str) -> list[str]:
    return sorted(
        d["rid"]
        for d in documents.values()
        if d["kind"] == "binding" and asset in binding_assets(d)
    )


class UploadedAssetService(SourceService):
    def _upload_target(self, db: sqlite3.Connection, asset: str) -> dict[str, Any]:
        from .source_reader import LocalAssetReader

        if any(asset in source["tables"] for source in registry(db).values()) or (
            asset
            in LocalAssetReader(self.store)
            .snapshot({asset}, allow_uninitialized=True)
            .catalog["tables"]
        ):
            raise DomainError("ASSET_ID_CONFLICT", "该标识属于其他来源，请换一个资产标识", 409)
        return dict(uploaded_tables(db, {asset}).get(asset, {}))

    def preview_upload(
        self, ctx: AuthContext, filename: str, content: bytes, options: UploadOptions
    ) -> dict[str, Any]:
        from .upload_parser import parse_upload

        asset = options.assetId
        with self.store.transaction() as db:
            principal = self._source_editor(db, ctx)
            current = self._upload_target(db, asset)
            _ensure_storage(db)
            now = self.clock()
            db.execute(
                "DELETE FROM asset_import_previews WHERE expires<=?", (timestamp(lambda: now),)
            )
            if (
                db.execute("SELECT count(*) FROM asset_import_previews").fetchone()[0]
                >= MAX_PENDING
            ):
                raise DomainError(
                    "ASSET_PREVIEW_LIMIT", "待确认预览已满，请完成预览或等其过期", 409
                )
            parsed = parse_upload(filename, content, options.sheet)
            preview_id = uuid4().hex
            expires = timestamp(lambda: now + timedelta(minutes=PREVIEW_MINUTES))
            base = current.get("dataVersion", 0)
            db.execute(
                "INSERT INTO asset_import_previews VALUES (?,?,?,?,?,?,?,?)",
                (
                    preview_id,
                    principal.actor_id,
                    asset,
                    filename,
                    options.model_dump_json(),
                    base,
                    expires,
                    content,
                ),
            )
            self._audit(db, ctx, principal, "assetImportPreviewed", asset)
            return {
                "previewId": preview_id,
                "sourceKind": "uploadedFile",
                "assetId": asset,
                "displayName": options.displayName or current.get("displayName") or asset,
                "sourceUpdatedAt": options.sourceUpdatedAt,
                "expiresAt": expires,
                "baseSchemaVersion": current.get("schemaVersion", 0),
                "baseDataVersion": base,
                "previousColumns": current.get("columns", []),
                "usedBy": _users(current_documents(db), asset),
                **{key: value for key, value in parsed.items() if key != "rows"},
                "items": parsed["rows"][:PREVIEW_ROWS],
                "rowCount": len(parsed["rows"]),
            }

    def confirm_upload(
        self, ctx: AuthContext, preview_id: str, data: dict[str, Any]
    ) -> dict[str, Any]:
        from .upload_parser import parse_upload

        selection = ConfirmUpload.model_validate(data)
        with self.store.transaction() as db:
            principal = self._source_editor(db, ctx)
            _ensure_storage(db)
            preview = db.execute(
                "SELECT * FROM asset_import_previews WHERE id=? AND actor=?",
                (preview_id, principal.actor_id),
            ).fetchone()
            if not preview:
                raise DomainError("ASSET_PREVIEW_NOT_FOUND", "文件预览不存在，请重新上传", 404)
            now = timestamp(self.clock)
            if preview["expires"] <= now:
                raise DomainError("ASSET_PREVIEW_EXPIRED", "文件预览已过期，请重新上传", 409)
            asset = preview["asset_id"]
            options = UploadOptions.model_validate_json(preview["options"])
            current = self._upload_target(db, asset)
            if current.get("dataVersion", 0) != preview["base_version"]:
                raise DomainError("ASSET_PREVIEW_STALE", "资产已被替换，请重新预览", 409)
            parsed = parse_upload(
                preview["filename"],
                preview["file"],
                options.sheet,
                column_types=selection.columnTypes,
                exclude_columns=selection.excludeColumns,
            )
            columns = parsed["columns"]
            schema_hash = fingerprint(columns)
            changed = current.get("schemaHash") != schema_hash
            rows = parsed["rows"]
            table = {
                "assetId": asset,
                "sourceKind": "uploadedFile",
                "displayName": options.displayName or current.get("displayName") or asset,
                "description": "档案内登记的只读文件资产",
                "notice": "本档案上传的文件",
                "schemaVersion": current.get("schemaVersion", 0) + int(changed),
                "dataVersion": preview["base_version"] + 1,
                "schemaHash": schema_hash,
                "dataHash": fingerprint(rows, metadata_aliases=False, preserve_text=True),
                "updatedAt": options.sourceUpdatedAt,
                "sourceUpdatedAt": options.sourceUpdatedAt,
                "asOf": options.sourceUpdatedAt,
                "observedAt": now,
                "uploadedAt": now,
                "rowCount": len(rows),
                "columnCount": len(columns),
                "columns": columns,
                "candidateKeys": parsed["candidateKeys"],
                "sourceHeaders": parsed["sourceHeaders"],
                "sheet": parsed["sheet"],
                "normalizationChanged": parsed.get("normalizationChanged", False),
                "availability": {"state": "available"},
            }
            db.execute(
                "INSERT INTO uploaded_assets VALUES (?,?,?) ON CONFLICT(asset_id) DO UPDATE "
                "SET metadata=excluded.metadata, rows_json=excluded.rows_json",
                (
                    asset,
                    json.dumps(table, ensure_ascii=False),
                    canonical_json(rows, metadata_aliases=False, preserve_text=True),
                ),
            )
            db.execute("DELETE FROM asset_import_previews WHERE id=?", (preview_id,))
            documents = current_documents(db)
            catalog = {"tables": {asset: table}}
            observe_sources(db, BindingInspector(documents, catalog), catalog, self.clock, {asset})
            self._audit(db, ctx, principal, "assetImportConfirmed", asset, digest=table["dataHash"])
            return {**table, "schemaChanged": changed, "usedBy": _users(documents, asset)}

    def delete_upload(self, ctx: AuthContext, asset: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._source_editor(db, ctx)
            if asset not in uploaded_tables(db, {asset}):
                raise DomainError("ASSET_NOT_FOUND", "上传资产不存在", 404)
            users = _users(current_documents(db), asset)
            if users:
                raise DomainError(
                    "ASSET_IN_USE",
                    "资产仍被挂接引用，请先审阅并合并挂接调整",
                    409,
                    [{"assetId": asset, "usedBy": users}],
                )
            db.execute("DELETE FROM uploaded_assets WHERE asset_id=?", (asset,))
            db.execute("DELETE FROM asset_import_previews WHERE asset_id=?", (asset,))
            self._audit(db, ctx, principal, "uploadedAssetDeleted", asset)
            return {"assetId": asset, "deleted": True}

    def discard_upload_preview(self, ctx: AuthContext, preview_id: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._source_editor(db, ctx)
            _ensure_storage(db)
            removed = db.execute(
                "DELETE FROM asset_import_previews WHERE id=? AND actor=? RETURNING asset_id",
                (preview_id, principal.actor_id),
            ).fetchone()
            if not removed:
                raise DomainError("ASSET_PREVIEW_NOT_FOUND", "文件预览不存在", 404)
            self._audit(db, ctx, principal, "assetImportDiscarded", removed[0])
            return {"previewId": preview_id, "discarded": True}
