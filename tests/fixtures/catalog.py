"""在临时档案中建立图书资产，并模拟平台以外的数据源变更。"""

import sqlite3
from copy import deepcopy
from typing import Any

from server.kernel.binding.assets import _write_table, check_format, checked_path, read_catalog
from server.kernel.binding.assets import load_assets as install_catalog
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint
from server.kernel.storage.profile_store import ProfileStore
from server.kernel.storage.read_limits import MAX_ASSET_ROWS
from server.kernel.storage.values import BASES

AS_OF = "2026-10-21T01:00:00Z"


def library_catalog():
    tables = []

    def add(asset, label, fields, records):
        columns = [
            {"name": name, "dataType": {"base": base, "array": array}, "nullable": nullable}
            for name, base, array, nullable in fields
        ]
        names = [column["name"] for column in columns]
        rows = [dict(zip(names, record, strict=True)) for record in records]
        tables.append(
            {
                "assetId": asset,
                "displayName": label,
                "description": "图书资料",
                "schemaVersion": 1,
                "dataVersion": 1,
                "updatedAt": AS_OF,
                "columns": columns,
                "rows": rows,
            }
        )

    def field(name, base="string", *, array=False, nullable=False):
        return name, base, array, nullable

    core = [field("id"), field("name"), field("code"), field("updated_at", "timestamp")]
    add(
        "branches",
        "分馆",
        [*core, field("contact_role", nullable=True)],
        [
            ("BR-A", "分馆甲", "BR-A", AS_OF, "馆员"),
            ("BR-B", "分馆乙", "BR-B", AS_OF, None),
        ],
    )
    add(
        "books",
        "书目",
        [*core, field("unit"), field("category"), field("aliases_text", array=True, nullable=True)],
        [
            ("BK-001", "图书甲", "BK-001", AS_OF, "册", "小说", ["甲册"]),
            ("BK-002", "图书乙", "BK-002", AS_OF, "册", "随笔", []),
        ],
    )
    add(
        "loan_records",
        "借阅记录",
        [
            *core,
            field("branch_id"),
            field("book_id"),
            field("page_count", "decimal"),
            field("status"),
        ],
        [
            ("LN-100", "借阅甲", "LN-100", AS_OF, "BR-A", "BK-001", "100", "open"),
            ("LN-200", "借阅乙", "LN-200", AS_OF, "BR-B", "BK-002", "200", "open"),
        ],
    )
    add(
        "shelves",
        "书架",
        core,
        [
            ("SH-100", "甲架", "SH-100", AS_OF),
            ("SH-200", "乙架", "SH-200", AS_OF),
        ],
    )
    add(
        "shelf_entries",
        "书架条目",
        [*core, field("shelf_id"), field("quantity", "decimal")],
        [
            ("EN-100", "甲条目", "EN-100", AS_OF, "SH-100", "80"),
            ("EN-200", "乙条目", "EN-200", AS_OF, "SH-200", "200"),
        ],
    )
    add(
        "shelf_loan_links",
        "书架借阅",
        [*core, field("loan_id"), field("shelf_id")],
        [
            ("SL-100", "甲关联", "SL-100", AS_OF, "LN-100", "SH-100"),
            ("SL-200", "乙关联", "SL-200", AS_OF, "LN-200", "SH-200"),
        ],
    )
    add(
        "reading_alerts",
        "阅读提醒",
        [*core, field("page_count", "decimal"), field("status")],
        [
            ("AL-001", "阅读提醒甲", "AL-001", AS_OF, "100", "open"),
        ],
    )
    add(
        "work_notes",
        "工作记录",
        [*core, field("planned_pages", "integer")],
        [
            ("WN-100", "记录甲", "WN-100", AS_OF, 1),
            ("WN-200", "记录乙", "WN-200", AS_OF, 2),
        ],
    )
    return {
        "formatVersion": "1.0",
        "catalogId": "library",
        "notice": "图书资料",
        "asOf": AS_OF,
        "tables": tables,
    }


def load_assets(store, catalog=None):
    return install_catalog(store, library_catalog() if catalog is None else catalog)


def change_source(
    store: ProfileStore,
    asset_id: str,
    action: str,
    *,
    column: str | None = None,
    row: int = 0,
    value: Any = None,
) -> dict[str, Any]:
    """在来源端写入失效数据，以验证平台的只读检查。"""
    db = sqlite3.connect(checked_path(store).as_uri() + "?mode=rw", uri=True, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        check_format(db, store.profile_id)
        catalog = read_catalog(db)
        if asset_id not in catalog["tables"]:
            raise DomainError("ASSET_NOT_FOUND", "资产不存在", 404)
        table = deepcopy(catalog["tables"][asset_id])
        cols, rows = table["columns"], table["rows"]
        names = {c["name"] for c in cols}
        if column is not None and column not in names:
            raise DomainError("ASSET_COLUMN_NOT_FOUND", "列不存在", 404)
        if action in {"duplicate-key", "null-key", "dangling-key", "set-value", "delete-row"}:
            if type(row) is not int or not 0 <= row < len(rows):
                raise DomainError("ASSET_ROW_NOT_FOUND", "行序号不存在", 404)
        if action == "drop-column" and column is not None:
            table["columns"] = [c for c in cols if c["name"] != column]
            for item in rows:
                del item[column]
        elif action == "change-type" and column is not None:
            if not isinstance(value, str) or value not in BASES:
                raise DomainError("SCHEMA_INVALID", "只允许逻辑基础类型")
            next(c for c in cols if c["name"] == column)["dataType"]["base"] = value
        elif action == "duplicate-key" and column is not None:
            rows.append({**rows[row]})
        elif action in {"null-key", "dangling-key", "set-value"} and column is not None:
            rows[row][column] = None if action == "null-key" else value
        elif action == "append-row" and isinstance(value, dict) and value.keys() == names:
            rows.append(value)
        elif action == "delete-row":
            rows.pop(row)
        elif action == "clear-table":
            rows.clear()
        elif action == "reset-table":
            restored = next(
                (t for t in library_catalog()["tables"] if t["assetId"] == asset_id), None
            )
            if restored is None:
                raise DomainError("ASSET_FIXTURE_UNSUPPORTED", "该表没有初始测试数据")
            table["columns"], table["rows"] = restored["columns"], restored["rows"]
            table["updatedAt"] = restored["updatedAt"]
        else:
            raise DomainError("SCHEMA_INVALID", "夹具操作或参数无效")
        if len(table["rows"]) > MAX_ASSET_ROWS:
            raise DomainError("CAPACITY_LIMIT", f"模拟表最多 {MAX_ASSET_ROWS} 行")
        schema_changed = fingerprint(table["columns"]) != table["schemaHash"]
        table["schemaVersion"] += int(schema_changed)
        table["dataVersion"] += 1
        _write_table(db, table)
        db.execute(
            "UPDATE catalog_meta SET value=? WHERE key='catalogVersion'",
            (canonical_json(catalog["catalogVersion"] + 1),),
        )
        db.commit()
        return {
            "assetId": asset_id,
            "schemaVersion": table["schemaVersion"],
            "dataVersion": table["dataVersion"],
            "schemaChanged": schema_changed,
        }
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()
