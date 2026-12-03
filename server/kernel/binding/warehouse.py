"""对明确登记的本机 DuckDB 文件执行有界只读查询。"""

import ctypes
import hashlib
import json
import os
import sqlite3
import unicodedata
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from threading import Timer
from time import monotonic
from typing import Any

import duckdb

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_SAFE_INTEGER, normalize
from server.kernel.storage.read_limits import MAX_REGISTERED_SOURCE_ROWS
from server.kernel.storage.values import typed_value

REGISTRY_KEY = "warehouseSources.1"
MAX_SOURCE_ROWS = MAX_REGISTERED_SOURCE_ROWS
MAX_SOURCE_TABLES = 50
QUERY_SECONDS = 3.0
CAPABILITIES = {
    "readOnly": True,
    "authentication": "local-file",
    "snapshot": "transaction-per-file",
    "crossSourceAtomic": False,
    "maxRowsPerTable": MAX_SOURCE_ROWS,
    "queryTimeoutMs": int(QUERY_SECONDS * 1000),
    "parameterizedValues": True,
    "structuredFilterPushdown": True,
    "arbitrarySql": False,
}


def _physical_json(value: Any) -> str:
    # Paths, physical identifiers and actual cell values require their original code points.
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    )


def _physical_fingerprint(value: Any) -> str:
    return hashlib.sha256(_physical_json(value).encode("utf-8")).hexdigest()


def registry(db: sqlite3.Connection) -> dict[str, Any]:
    row = db.execute("SELECT value FROM profile_meta WHERE key=?", (REGISTRY_KEY,)).fetchone()
    return json.loads(row[0]) if row else {}


def save_registry(db: sqlite3.Connection, value: dict[str, Any]) -> None:
    db.execute(
        "INSERT INTO profile_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (REGISTRY_KEY, _physical_json(value)),
    )


def _local_drive(path: Path) -> bool:
    if str(path).startswith(("//", "\\\\")):
        return False
    if os.name == "nt":
        get_drive_type = ctypes.windll.kernel32.GetDriveTypeW
        get_drive_type.argtypes = [ctypes.c_wchar_p]
        get_drive_type.restype = ctypes.c_uint
        return int(get_drive_type(path.anchor)) != 4  # DRIVE_REMOTE
    return True


def checked_file(value: str) -> Path:
    invalid = DomainError("SOURCE_PATH_INVALID", "请选择已存在的本机绝对路径 .duckdb 文件")
    path = Path(value)
    if not path.is_absolute() or path.suffix.lower() != ".duckdb" or not _local_drive(path):
        raise invalid
    try:
        path = path.resolve(strict=True)
        if not _local_drive(path) or path.suffix.lower() != ".duckdb" or not path.is_file():
            raise invalid
    except (OSError, RuntimeError, ValueError) as exc:
        raise invalid from exc
    return path


def identifier(value: str) -> str:
    # Callers use catalog-discovered identifiers; escaping also covers quotes in real names.
    return '"' + value.replace('"', '""') + '"'


def _read_failure(error: duckdb.Error | OSError) -> DomainError:
    if isinstance(error, duckdb.InterruptException):
        return DomainError("SOURCE_QUERY_BUDGET", "来源查询超过本机时间预算", 409)
    # Driver errors may contain the absolute path, SQL, or cell values.
    return DomainError("SOURCE_UNAVAILABLE", "只读来源无法读取，请检查文件、占用或兼容性", 409)


@contextmanager
def connection(source: dict[str, Any]) -> Iterator[Any]:
    db = None
    timer = None
    started = monotonic()
    try:
        try:
            path = checked_file(source["path"])
        except DomainError as exc:
            raise DomainError(
                "SOURCE_UNAVAILABLE", "登记的本机来源不可用，请检查文件位置", 409
            ) from exc
        db = duckdb.connect(
            str(path),
            read_only=True,
            config={
                "threads": "1",
                "async_threads": "1",
                "memory_limit": "128MB",
                "max_temp_directory_size": "0B",
                "enable_external_access": "false",
                "autoload_known_extensions": "false",
                "autoinstall_known_extensions": "false",
                "allow_community_extensions": "false",
                "allow_persistent_secrets": "false",
            },
        )
        timer = Timer(QUERY_SECONDS, db.interrupt)
        timer.daemon = True
        timer.start()
        db.execute("BEGIN TRANSACTION")
        yield db
        if monotonic() - started > QUERY_SECONDS:
            raise DomainError("SOURCE_QUERY_BUDGET", "来源查询超过本机时间预算", 409)
    except DomainError:
        raise
    except (duckdb.Error, OSError) as exc:
        raise _read_failure(exc) from exc
    finally:
        if timer is not None:
            timer.cancel()
            timer.join()
        if db is not None:
            db.close()


def logical_type(physical: str) -> dict[str, Any] | None:
    arrays = physical.endswith("[]")
    base = physical[:-2] if arrays else physical
    kind = (
        "integer"
        if base
        in {
            "TINYINT",
            "SMALLINT",
            "INTEGER",
            "BIGINT",
            "UTINYINT",
            "USMALLINT",
            "UINTEGER",
            "UBIGINT",
        }
        else "double"
        if base in {"FLOAT", "DOUBLE"}
        else "decimal"
        if base.startswith("DECIMAL(")
        else "timestamp"
        if base in {"TIMESTAMP", "TIMESTAMP_MS", "TIMESTAMP WITH TIME ZONE"}
        else {"VARCHAR": "string", "BOOLEAN": "boolean", "DATE": "date"}.get(base)
    )
    return {"base": kind, "array": arrays} if kind else None


def encoded(value: Any, kind: dict[str, Any]) -> Any:
    if kind["array"] and value is not None:
        return [encoded(v, {**kind, "array": False}) for v in value]
    if isinstance(value, Decimal):
        value = str(value)
    elif isinstance(value, datetime):
        # Naive DuckDB timestamps are deliberately interpreted as UTC for this adapter.
        if value.microsecond % 1000:
            raise DomainError("SOURCE_VALUE_UNSUPPORTED", "来源时间精度超过本体毫秒契约", 409)
        value = value.replace(tzinfo=value.tzinfo or UTC).astimezone(UTC)
        value = value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    elif isinstance(value, date):
        value = value.isoformat()
    try:
        typed_value(value, kind)
    except (ValueError, TypeError, OverflowError) as exc:
        raise DomainError(
            "SOURCE_VALUE_UNSUPPORTED", "来源值无法无损转换为本体逻辑类型", 409
        ) from exc
    return value


def _table_structure(db: Any, schema: str, table: str) -> tuple[str | None, list[dict[str, Any]]]:
    found = db.execute(
        "SELECT column_name, data_type, is_nullable, column_comment, table_comment "
        "FROM information_schema.columns JOIN information_schema.tables "
        "USING (table_catalog,table_schema,table_name) "
        "WHERE table_catalog=current_database() AND table_schema=? AND table_name=? "
        "ORDER BY ordinal_position",
        [schema, table],
    ).fetchall()
    if not found:
        raise DomainError("SOURCE_TABLE_MISSING", "登记的来源表已不存在，请刷新目录并修复挂接", 409)
    if len(found) > 200:
        raise DomainError("SOURCE_QUERY_BUDGET", "单表列数超过 200 列预算", 409)
    return found[0][4], [
        {
            "name": name,
            "physicalType": physical,
            "dataType": logical_type(physical),
            "nullable": nullable == "YES",
            "comment": comment,
        }
        for name, physical, nullable, comment, _ in found
    ]


def _schema_hash(cols: list[dict[str, Any]]) -> str:
    # 沿用旧版结构指纹的输入，注释只用于展示。
    return _physical_fingerprint([{k: v for k, v in col.items() if k != "comment"} for col in cols])


def discover(source: dict[str, Any], observed_at: str) -> dict[str, Any]:
    previous = source.get("tables", {})
    tables = {}
    with connection(source) as db:
        locators = db.execute(
            "SELECT table_schema, table_name FROM information_schema.tables "
            "WHERE table_catalog=current_database() "
            "AND table_schema NOT IN ('information_schema','pg_catalog') "
            "ORDER BY table_schema, table_name LIMIT ?",
            [MAX_SOURCE_TABLES + 1],
        ).fetchall()
        if len(locators) > MAX_SOURCE_TABLES:
            raise DomainError("SOURCE_QUERY_BUDGET", "单个连接最多登记 50 张表或视图", 409)
        for schema, name in locators:
            asset_id = "db_" + _physical_fingerprint([source["sourceId"], schema, name])[:24]
            comment, cols = _table_structure(db, schema, name)
            old = previous.get(asset_id, {})
            schema_hash = _schema_hash(cols)
            tables[asset_id] = {
                **old,
                "assetId": asset_id,
                "locator": {"schema": schema, "table": name},
                "tableComment": comment,
                "columns": cols,
                "schemaHash": schema_hash,
                "schemaVersion": old.get("schemaVersion", 0)
                + (schema_hash != old.get("schemaHash")),
                "semantics": old.get("semantics", {}),
                "present": True,
            }
    # Vanished assets retain their ID and last discovered structure for diagnosing bindings.
    missing = {
        identity: {**table, "present": False}
        for identity, table in previous.items()
        if identity not in tables
    }
    return {**source, "tables": {**missing, **tables}, "observedAt": observed_at}


def public_source(source: dict[str, Any]) -> dict[str, Any]:
    return {
        **{
            k: source[k]
            for k in (
                "sourceId",
                "displayName",
                "connectionRef",
                "createdAt",
                "createdBy",
                "observedAt",
            )
        },
        "adapter": "duckdb",
        "credentialRef": None,
        "fileName": Path(source["path"]).name,
        "tableCount": sum(t.get("present", True) for t in source["tables"].values()),
        "capabilities": CAPABILITIES,
    }


def _table_name(table: dict[str, Any]) -> str:
    locator = table["locator"]
    return identifier(locator["schema"]) + "." + identifier(locator["table"])


def _supported_structure(locator: dict[str, str], cols: list[dict[str, Any]]) -> None:
    names = (locator["schema"], locator["table"], *(col["name"] for col in cols))
    if any(unicodedata.normalize("NFKC", name) != name for name in names):
        raise DomainError(
            "SOURCE_IDENTIFIER_UNSUPPORTED",
            "来源标识无法在本体规范化下保持原名，请准备兼容的只读视图",
            409,
        )
    for col in cols:
        if col["dataType"] is None:
            raise column_error(
                "SOURCE_TYPE_UNSUPPORTED", locator, col, "请在视图中转换为支持的类型"
            )


def _row_budget(count: int) -> None:
    if count > MAX_SOURCE_ROWS:
        raise DomainError(
            "SOURCE_QUERY_BUDGET", f"单表读取超过 {MAX_SOURCE_ROWS} 行预算，不返回抽样结果", 409
        )


def observed_source_version(source: dict[str, Any]) -> str | None:
    try:
        stat = checked_file(source["path"]).stat()
    except (DomainError, OSError):
        return None
    return _physical_fingerprint([stat.st_mtime_ns, stat.st_size])


def describe_table(
    db: Any | None,
    source: dict[str, Any],
    table: dict[str, Any],
    observed_at: str,
    *,
    error: DomainError | None = None,
    source_version: str | None = None,
) -> dict[str, Any]:
    """Describe actual columns and row count without materializing row values."""
    locator = table["locator"]
    cols = table["columns"]
    comment = table.get("tableComment")
    row_count = None
    if db is not None and error is None:
        try:
            comment, cols = _table_structure(db, locator["schema"], locator["table"])
            _supported_structure(locator, cols)
            count = db.execute(f"SELECT count(*) FROM {_table_name(table)}").fetchone()[0]
            row_count = count if count <= MAX_SAFE_INTEGER else None
            _row_budget(count)
        except DomainError as exc:
            error = exc
        except (duckdb.Error, OSError) as exc:
            error = _read_failure(exc)
    return {
        **_table_metadata(source, table, observed_at, cols, row_count, comment, error=error),
        "observedSourceVersion": source_version,
    }


def column_error(
    code: str, locator: dict[str, str], col: dict[str, Any], remedy: str
) -> DomainError:
    # ENUM 等复合类型的参数可能包含业务值，只展示类型名。
    physical = col["physicalType"].split("(")[0]
    table = locator["schema"] + "." + locator["table"]
    return DomainError(code, f"{table} 的 {col['name']} 列（{physical}）：{remedy}", 409)


def projection(col: dict[str, Any], prefix: str = "") -> str:
    name = prefix + identifier(col["name"])
    if col["physicalType"] == "TIMESTAMP WITH TIME ZONE":
        return f"epoch_us({name})"
    if col["physicalType"] == "TIMESTAMP WITH TIME ZONE[]":
        return f"list_transform({name}, lambda instant: epoch_us(instant))"
    return name


def column_value(value: Any, col: dict[str, Any], locator: dict[str, str]) -> Any:
    try:
        if value is not None and col["physicalType"].startswith("TIMESTAMP WITH TIME ZONE"):
            epoch = datetime(1970, 1, 1, tzinfo=UTC)
            if col["dataType"]["array"]:
                value = [
                    epoch + timedelta(microseconds=v) if v is not None else None for v in value
                ]
            else:
                value = epoch + timedelta(microseconds=value)
        return encoded(value, col["dataType"])
    except (DomainError, OverflowError, ValueError):
        raise column_error(
            "SOURCE_VALUE_UNSUPPORTED", locator, col, "请在视图中校正类型、精度或取值范围"
        ) from None


def _diagnose_projection(
    source: dict[str, Any], table: dict[str, Any], cols: list[dict[str, Any]]
) -> None:
    # 某些视图在扫描时才报转换错误。在另一个限时只读事务里逐列定位。
    try:
        with connection(source) as probe:
            for col in cols:
                try:
                    probe.execute(
                        f"SELECT {projection(col)} FROM {_table_name(table)} LIMIT ?",
                        [MAX_SOURCE_ROWS + 1],
                    ).fetchall()
                except duckdb.InterruptException:
                    return
                except (duckdb.Error, ValueError, OverflowError):
                    raise column_error(
                        "SOURCE_UNAVAILABLE", table["locator"], col, "请检查视图的转换表达式"
                    ) from None
    except DomainError as exc:
        if exc.code != "SOURCE_QUERY_BUDGET":
            raise


def read_table(
    db: Any, source: dict[str, Any], table: dict[str, Any], observed_at: str
) -> dict[str, Any]:
    locator = table["locator"]
    comment, cols = _table_structure(db, locator["schema"], locator["table"])
    _supported_structure(locator, cols)
    projected = ", ".join(projection(col) for col in cols)
    try:
        values = db.execute(
            f"SELECT {projected} FROM {_table_name(table)} LIMIT ?", [MAX_SOURCE_ROWS + 1]
        ).fetchall()
    except duckdb.InterruptException as exc:
        raise _read_failure(exc) from exc
    except (duckdb.Error, ValueError, OverflowError):
        _diagnose_projection(source, table, cols)
        raise DomainError(
            "SOURCE_UNAVAILABLE",
            f"{locator['schema']}.{locator['table']} 读取失败，请检查视图及列类型",
            409,
        ) from None
    _row_budget(len(values))
    rows = [
        {col["name"]: column_value(v, col, locator) for col, v in zip(cols, row, strict=True)}
        for row in values
    ]
    # Versions describe original content, independently of engine scan order.
    rows.sort(key=_physical_json)
    data_hash = _physical_fingerprint(rows)
    text_columns = [
        (col["name"], col["dataType"]["array"])
        for col in cols
        if col["dataType"]["base"] == "string"
    ]
    # SQL pushdown compares physical cell values. Compatibility folding or NFC composition
    # can only be evaluated against the projected object view when those values differ.
    unchanged = all(
        value.isascii() or unicodedata.is_normalized("NFKC", value)
        for row in rows
        for name, array in text_columns
        if (cell := row[name]) is not None
        for value in (cell if array else (cell,))
    )
    if not unchanged:
        rows = [normalize(row, metadata_aliases=False, preserve_text=True) for row in rows]
    return {
        **_table_metadata(
            source, table, observed_at, cols, len(rows), comment, data_hash=data_hash
        ),
        "normalizationChanged": not unchanged,
        "rows": rows,
    }


def _table_metadata(
    source: dict[str, Any],
    table: dict[str, Any],
    observed_at: str,
    cols: list[dict[str, Any]],
    row_count: int | None,
    comment: str | None,
    *,
    data_hash: str | None = None,
    error: DomainError | None = None,
) -> dict[str, Any]:
    locator = table["locator"]
    semantics = table.get("semantics", {})
    ready = semantics.get(
        "ontologyReady",
        {"confirmed": False, "evidence": "", "confirmedBy": None, "confirmedAt": None},
    )
    schema_hash = _schema_hash(cols)
    warnings = []
    if semantics.get("stateModel") in {"mixed", "history"}:
        warnings.append("请核对每行身份与时间口径；当前实体不应直接使用混合粒度或多版本历史行。")
    if semantics.get("layer") == "ADS":
        warnings.append("ADS 是来源预计算结果；请按其独立粒度建模，不作为平台函数现场计算的证明。")
    return {
        "assetId": table["assetId"],
        "displayName": locator["schema"] + "." + locator["table"],
        "description": "独立只读数据库资产",
        "sourceId": source["sourceId"],
        "connectionRef": source["connectionRef"],
        "locator": locator,
        "schemaVersion": table["schemaVersion"] + (schema_hash != table["schemaHash"]),
        "dataVersion": int(data_hash[:12], 16) + 1 if data_hash is not None else None,
        "schemaHash": schema_hash,
        "dataHash": data_hash,
        "physicalSchemaFingerprint": schema_hash,
        "updatedAt": semantics.get("sourceUpdatedAt"),
        "sourceUpdatedAt": semantics.get("sourceUpdatedAt"),
        "asOf": semantics.get("sourceUpdatedAt"),
        "syncedAt": None,
        "observedAt": observed_at,
        "layer": semantics.get("layer", "unknown"),
        "grain": semantics.get("grain", ""),
        "stateModel": semantics.get("stateModel", "unknown"),
        "candidateKeys": semantics.get("candidateKeys", []),
        "businessTime": semantics.get("businessTime", ""),
        "owner": semantics.get("owner", ""),
        "ontologyReady": ready,
        "semanticWarnings": warnings,
        "capabilities": CAPABILITIES,
        "columns": cols,
        "tableComment": comment,
        "columnCount": len(cols),
        "rowCount": row_count,
        "availability": (
            {"state": "available"}
            if error is None
            else {"state": "unavailable", "code": error.code, "message": error.message}
        ),
    }
