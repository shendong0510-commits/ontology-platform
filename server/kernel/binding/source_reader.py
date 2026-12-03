"""为一次读取获取本地资产快照，提供表、列与版本信息。"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

from server.kernel.storage.clock import timestamp, utc_now
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.profile_store import ProfileStore

from .binding_checks import asset_version


@dataclass(frozen=True)
class SourceSnapshot:
    catalog: dict[str, Any]
    assets: list[dict[str, Any]]
    version: str


class SourceReader(Protocol):
    def snapshot(
        self,
        asset_ids: set[str] | None,
        *,
        allow_uninitialized: bool = False,
        tolerate_unavailable: bool = False,
    ) -> SourceSnapshot:
        """Read complete requested tables and their versions from one source observation."""
        ...


class LocalAssetReader:
    def __init__(self, store: ProfileStore) -> None:
        self.store = store

    def snapshot(
        self,
        asset_ids: set[str] | None,
        *,
        allow_uninitialized: bool = False,
        tolerate_unavailable: bool = False,
    ) -> SourceSnapshot:
        from server.kernel.binding.assets import read_catalog, readonly_assets

        try:
            with readonly_assets(self.store) as db:
                catalog = read_catalog(db, asset_ids=asset_ids)
        except DomainError as exc:
            if exc.code != "ASSET_CATALOG_UNINITIALIZED" or not allow_uninitialized:
                raise
            # A missing local catalog is already reported by binding health checks.
            catalog = {"tables": {}}
        assets = [asset_version(table) for _, table in sorted(catalog["tables"].items())]
        version = fingerprint(
            {
                "catalogId": catalog.get("catalogId"),
                "format": catalog.get("storageFormat"),
                "asOf": catalog.get("asOf"),
                "notice": catalog.get("notice"),
                "assets": assets,
            }
        )
        return SourceSnapshot(catalog, assets, version)


class RegisteredSourceReader:
    """Read registered sources without silently substituting local samples."""

    def __init__(self, store: ProfileStore) -> None:
        self.store = store

    def catalog(self, asset_ids: set[str] | None = None) -> dict[str, Any]:
        from .uploaded_assets import uploaded_tables
        from .warehouse import connection, describe_table, observed_source_version, registry

        with self.store.read() as db:
            sources = registry(db)
            uploaded = uploaded_tables(db, asset_ids)
        external_ids = {key for source in sources.values() for key in source["tables"]}
        local = LocalAssetReader(self.store).snapshot(
            None if asset_ids is None else asset_ids - external_ids, allow_uninitialized=True
        )
        tables = dict(local.catalog["tables"])
        tables.update(uploaded)
        now = timestamp(utc_now)
        for source in sources.values():
            selected = [
                t for key, t in source["tables"].items() if asset_ids is None or key in asset_ids
            ]
            if not selected:
                continue
            source_version = observed_source_version(source)
            try:
                with connection(source) as warehouse:
                    for table in selected:
                        tables[table["assetId"]] = describe_table(
                            warehouse, source, table, now, source_version=source_version
                        )
            except DomainError as exc:
                for table in selected:
                    tables[table["assetId"]] = describe_table(
                        None, source, table, now, error=exc, source_version=source_version
                    )
        return {
            **local.catalog,
            "tables": tables,
            "notice": local.catalog.get("notice"),
            "asOf": local.catalog.get("asOf"),
        }

    def snapshot(
        self,
        asset_ids: set[str] | None,
        *,
        allow_uninitialized: bool = False,
        tolerate_unavailable: bool = False,
        account_table: Callable[[dict[str, Any]], None] | None = None,
    ) -> SourceSnapshot:
        from .uploaded_assets import uploaded_tables
        from .warehouse import connection, read_table, registry

        with self.store.read() as db:
            sources = registry(db)
            uploaded = uploaded_tables(db, asset_ids, with_rows=True)
        external_ids = {asset_id for source in sources.values() for asset_id in source["tables"]}
        local_ids = None if asset_ids is None else asset_ids - external_ids
        local = LocalAssetReader(self.store).snapshot(local_ids, allow_uninitialized=True)
        tables = dict(local.catalog["tables"])
        tables.update(uploaded)
        if account_table is not None:
            for table in tables.values():
                account_table(table)
        now = timestamp(utc_now)
        selected_sources = []
        source_errors: dict[str, Any] = {}
        for source in sources.values():
            selected = [
                t for key, t in source["tables"].items() if asset_ids is None or key in asset_ids
            ]
            if not selected:
                continue
            try:
                with connection(source) as warehouse:
                    for table in selected:
                        try:
                            observed = read_table(warehouse, source, table, now)
                        except DomainError as exc:
                            if not tolerate_unavailable:
                                raise
                            source_errors[table["assetId"]] = {
                                "code": exc.code,
                                "message": exc.message,
                            }
                        else:
                            if account_table is not None:
                                account_table(observed)
                            tables[table["assetId"]] = observed
            except DomainError as exc:
                if not tolerate_unavailable:
                    raise
                for table in selected:
                    tables.pop(table["assetId"], None)
                    source_errors[table["assetId"]] = {"code": exc.code, "message": exc.message}
            selected_sources.append(
                {
                    "sourceId": source["sourceId"],
                    "tables": {t["assetId"]: t.get("semantics", {}) for t in selected},
                }
            )
        if not selected_sources and not uploaded:
            if not tables and not allow_uninitialized and not sources:
                return LocalAssetReader(self.store).snapshot(local_ids)
            return local
        catalog = {
            **local.catalog,
            "tables": tables,
            "localAsOf": local.catalog.get("asOf"),
            "notice": (
                "本档案上传的文件"
                if uploaded and len(uploaded) == len(tables)
                else "包含档案上传的文件及其他来源"
                if uploaded
                else "登记的数据来源"
            ),
            "asOf": None,
            "sourceErrors": source_errors,
        }
        assets = [asset_version(table) for _, table in sorted(tables.items())]
        version = fingerprint(
            {
                "local": local.version,
                "assets": assets,
                "sources": selected_sources,
                **({"sourceErrors": source_errors} if source_errors else {}),
            }
        )
        return SourceSnapshot(catalog, assets, version)

    def query_page(
        self,
        definition: dict[str, Any],
        binding: dict[str, Any],
        query: dict[str, Any],
        offset: int,
        size: int,
        snapshot: SourceSnapshot,
    ) -> tuple[list[dict[str, Any]], int] | None:
        from .source_query import compile_source_query
        from .warehouse import (
            column_value,
            connection,
            identifier,
            projection,
            read_table,
            registry,
        )

        if binding.get("columnSources"):
            return None  # Selection and ordering must use the joined values.
        table = snapshot.catalog["tables"].get(binding["assetId"])
        if not table or not table.get("sourceId") or table.get("normalizationChanged"):
            return None
        compiled = compile_source_query(definition, binding, query)
        if compiled is None:
            return None
        where, ordering, parameters = compiled
        with self.store.read() as db:
            source = registry(db).get(table["sourceId"])
        if source is None:
            raise DomainError("READ_CONTEXT_STALE", "来源登记已变化，请重新读取", 409)
        with connection(source) as warehouse:
            current = read_table(
                warehouse, source, source["tables"][binding["assetId"]], timestamp(utc_now)
            )
            if asset_version(current) != asset_version(table):
                raise DomainError("READ_CONTEXT_STALE", "查询期间来源内容变化，请重新读取", 409)
            locator = table["locator"]
            qualified = (
                identifier(locator["schema"]) + "." + identifier(locator["table"]) + " AS _source"
            )
            # The mapping has passed the complete current schema/key/value checks before this call.
            mappings = binding["propertyMappings"]
            properties = definition["properties"]
            columns = {c["name"]: c for c in current["columns"]}
            projections = ", ".join(
                (
                    projection(columns[mappings[p["apiName"]]], "_source.")
                    if p["apiName"] in mappings
                    else "NULL"
                )
                + " AS "
                + identifier(p["apiName"])
                for p in properties
            )
            total = warehouse.execute(
                f"SELECT count(*) FROM {qualified} WHERE {where}", parameters
            ).fetchone()[0]
            rows = warehouse.execute(
                f"SELECT {projections} FROM {qualified} WHERE {where} "
                f"ORDER BY {ordering} LIMIT ? OFFSET ?",
                [*parameters, size, offset],
            ).fetchall()
            return [
                {
                    p["apiName"]: column_value(v, columns[mappings[p["apiName"]]], locator)
                    if p["apiName"] in mappings
                    else None
                    for p, v in zip(properties, row, strict=True)
                }
                for row in rows
            ], total
