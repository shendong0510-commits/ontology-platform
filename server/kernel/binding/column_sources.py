"""按同一对象主键合并各来源列，并支持历史挂接的覆盖策略。"""

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any

from server.kernel.storage.normalization import normalize_identifier, pointer
from server.kernel.storage.values import compatible, typed_value

type Doc = dict[str, Any]
type Issue = Callable[[str, str, str], None]
type Origin = tuple[str, str]


def binding_assets(binding: Doc) -> set[str]:
    assets = {source["assetId"] for source in binding.get("columnSources", [])}
    if binding.get("assetId"):
        assets.add(binding["assetId"])
    return assets


def mapped_fields(binding: Doc) -> set[str]:
    fields = set(binding.get("propertyMappings") or {})
    for source in binding.get("columnSources", []):
        fields.update(source["propertyMappings"])
    return fields


@dataclass
class ColumnLookup:
    config: Doc
    path: str
    rows: dict[str | int, Doc]


def check_column_mappings(mappings: Doc, props: Doc, columns: Doc, path: str, issue: Issue) -> None:
    for name, column in mappings.items():
        location = path + "/propertyMappings/" + pointer(name)
        if name not in props or column not in columns:
            issue("ASSET_REFERENCE_VALID", location, f"属性 {name} 或源列 {column} 不存在")
        elif not compatible(columns[column]["dataType"], props[name]["dataType"]):
            issue("MAPPING_TYPE_COMPATIBLE", location, f"属性 {name} 与源列 {column} 类型不兼容")


def prepare_lookups(binding: Doc, target: Doc, tables: Doc, issue: Issue) -> list[ColumnLookup]:
    props = {p["apiName"]: p for p in target["properties"] if not p.get("derived")}
    key_type = props[target["primaryKey"]]["dataType"]
    result = []
    sources = [(f"/columnSources/{i}", s) for i, s in enumerate(binding["columnSources"])]
    shared_key = binding.get("sourceMode") == "sharedPrimaryKey"
    if shared_key:
        sources.insert(0, ("", {**binding, "keyColumn": binding["primaryKey"]["column"]}))
    for path, source in sources:
        table = tables.get(source["assetId"])
        if table is None:
            issue("ASSET_REFERENCE_VALID", path + "/assetId", "来源资产不存在或不可读")
            continue
        if path and source["expectedSchemaVersion"] != table["schemaVersion"]:
            rule = (
                "ASSET_REFERENCE_VALID"
                if source["expectedSchemaVersion"] > table["schemaVersion"]
                else "ASSET_FRESHNESS"
            )
            issue(rule, path + "/expectedSchemaVersion", "资产版本不一致，须按当前列契约核对")
        columns = {c["name"]: c for c in table["columns"]}
        key_col = source["keyColumn"]
        if key_col not in columns or columns[key_col]["dataType"] != key_type:
            key_path = path + "/keyColumn" if path else "/primaryKey/column"
            issue("MAPPING_TYPE_COMPATIBLE", key_path, "对齐列必须存在且与对象主键同型")
            continue
        mappings = source["propertyMappings"]
        check_column_mappings(mappings, props, columns, path, issue)
        rows: dict[str | int, Doc] = {}
        for ordinal, row in enumerate(table["rows"]):
            row_path = f"{path}/rows/{ordinal}"
            if row.keys() != columns.keys():
                issue("REQUIRED_VALUE_COMPLETE", row_path, "资产行的字段集合不符合列契约")
            try:
                key = typed_value(normalize_identifier(row.get(key_col)), key_type, nullable=False)
                if key == "":
                    raise ValueError("空串")
            except (ValueError, TypeError, OverflowError):
                issue("PRIMARY_KEY_NON_NULL", row_path, "对齐键不能为空且必须符合对象主键类型")
                continue
            if key in rows:
                issue("PRIMARY_KEY_UNIQUE", row_path, f"同一资产内的对齐键重复：{key!r}")
            rows[key] = row
            for column in mappings.values():
                if col := columns.get(column):
                    try:
                        typed_value(row.get(column), col["dataType"], nullable=col["nullable"])
                    except (ValueError, TypeError, OverflowError):
                        issue("REQUIRED_VALUE_COMPLETE", row_path, f"源列 {column} 不符合值契约")
        result.append(ColumnLookup(source, path, rows))
    if shared_key:
        # A stable witness for a key that exists in several sources, independent of form order.
        return sorted(result, key=lambda lookup: lookup.config["assetId"])
    return sorted(result, key=lambda lookup: lookup.config["priority"])


def shared_key_rows(
    primary: str, lookups: list[ColumnLookup]
) -> Iterator[tuple[Doc, dict[str, Origin]]]:
    records: dict[str | int, tuple[Doc, dict[str, Origin]]] = {}
    for lookup in lookups:
        source = lookup.config
        asset = source["assetId"]
        for key, row in lookup.rows.items():
            if key not in records:
                records[key] = ({primary: key}, {primary: (asset, source["keyColumn"])})
            values, origins = records[key]
            for name, column in source["propertyMappings"].items():
                if name != primary:
                    values[name] = row.get(column)
                    origins[name] = asset, column
    yield from records.values()


def overlay_columns(
    obj: Doc, key: Any, lookups: list[ColumnLookup], issue: Issue
) -> dict[str, Origin]:
    # Primary mappings are shared by all rows. Retain only the winning overrides.
    origins: dict[str, Origin] = {}
    for lookup in lookups:
        config = lookup.config
        row = lookup.rows.get(key) if type(key) in {str, int} else None
        if row is None:
            if config["missingRow"] == "error":
                issue("COLUMN_SOURCE_ROW_REQUIRED", lookup.path, f"补充资产缺少对象主键 {key!r}")
            continue
        for field, column in config["propertyMappings"].items():
            value = row.get(column)
            if field in obj and (value is not None or config["nullValue"] == "keep"):
                obj[field] = value
                origins[field] = config["assetId"], column
    return origins
