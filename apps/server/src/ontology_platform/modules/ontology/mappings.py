"""结构推断仅产生候选。表和列的引用均按登记时的身份保存。"""

import re
from uuid import UUID

from ...infra.idempotency import Data
from .view import valid_api_name

_TYPES = {
    "string": "string",
    "int": "integer",
    "long": "integer",
    "decimal": "decimal",
    "double": "decimal",
    "float": "decimal",
    "boolean": "boolean",
    "date": "date",
    "timestamp": "timestamp",
    "timestamptz": "timestamp",
}


def base_type(column: Data) -> str | None:
    """精度只影响原生类型的比较，不改变平台类型。"""
    if not column["supported"]:
        return None
    return _TYPES.get(column["nativeType"].partition("(")[0])


def table_binding(table: Data) -> Data:
    ref = {k: table[k] for k in ("name", "namespace", "schemaId")}
    ref["tableId"] = table["id"]
    if table.get("tableUuid"):
        ref["tableUuid"] = table["tableUuid"]
    return ref


def column_binding(table_id: str, column: Data) -> Data:
    ref = {k: column[k] for k in ("name", "nativeType")}
    if column.get("fieldId") is not None:
        ref["fieldId"] = column["fieldId"]
    return {**ref, "kind": "column", "tableId": table_id}


def column_identity(column: Data) -> int | str:
    """有字段 ID 的列不能按同名连回新列。"""
    return int(column["fieldId"]) if column.get("fieldId") is not None else str(column["name"])


def _api(name: str, *, prop: bool = False) -> str:
    parts = [part for part in name.split("_") if part]
    if not parts or not name.isascii():
        return ""
    result = "".join(p.capitalize() if p.isupper() else p[0].upper() + p[1:] for p in parts)
    if prop:
        result = result[0].lower() + result[1:]
    return result if valid_api_name(result, prop=prop) else ""


def propose_object_type(domain: UUID, detail: Data, profile: Data | None) -> Data:
    """优先使用表声明的单列标识。只有一个样本候选且表未声明标识时才用它预填。"""
    table = detail["table"]
    rows = profile["rows"] if profile else 0
    stats = {column_identity(c): c for c in profile["columns"]} if profile else {}
    props: list[Data] = []
    skipped = []
    keys: list[str] = []
    candidates: list[str] = []
    plants = []
    title = None
    identifiers = sum(bool(c["identifier"]) for c in detail["columns"])
    for col in detail["columns"]:
        kind = base_type(col)
        if kind is None:
            skipped.append({**col, "reason": col.get("reason") or "此原生类型不能直接映射。"})
            continue
        name = col["name"]
        label = (col.get("comment") or "").strip() or name
        if title is None and (
            re.search(r"(name|title|名称)$", name, re.IGNORECASE) or label.endswith("名称")
        ):
            title = len(props)
        if kind in ("integer", "string"):
            if re.search(r"plant|factory|厂", name, re.IGNORECASE) or "厂" in label:
                plants.append(name)
            counts = stats.get(column_identity(col))
            clean = (
                rows
                and counts
                and not counts["nulls"]
                and not counts["blanks"]
                and counts["distinct"] == rows
            )
            if col["identifier"] and identifiers == 1 and (not counts or not rows or clean):
                keys.append(name)
            elif (
                not col["identifier"] and re.search(r"(id|no|code)$", name, re.IGNORECASE) and clean
            ):
                candidates.append(name)
        props.append(
            {
                "name": label,
                "apiName": _api(name, prop=True),
                "baseType": kind,
                "source": column_binding(table["id"], col),
            }
        )

    suggested: Data = {
        "kind": "objectType",
        "domainId": str(domain),
        "name": table["name"],
        "apiName": _api(table["name"]),
        "source": {"kind": "table", "main": table_binding(table), "extensions": []},
        "properties": props,
    }
    refs = {}
    if keys or (not identifiers and len(candidates) == 1):
        chosen = keys[0] if keys else candidates[0]
        key = next(i for i, p in enumerate(props) if p["source"]["name"] == chosen)
        refs["primaryKey"] = key
        if title is None:
            title = key
        # 粒度句会进入业务说明。表名只是对象名的初始建议，改名后不应残留在说明里。
        suggested["grain"] = f"每行代表一条记录，用“{props[key]['name']}”区分。"
    if title is not None:
        refs["title"] = title
    if refs:
        suggested["propertyRefs"] = refs
    result: Data = {
        "suggested": suggested,
        "keyCandidates": keys + candidates,
        "plantCandidates": plants,
        "skipped": skipped,
    }
    if profile is not None:
        result["profile"] = profile
    return result
