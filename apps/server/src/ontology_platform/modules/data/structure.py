"""区分当前结构与快照结构。字段 ID 优先，名称仅用于没有元数据服务的来源。"""

import re
from typing import Any

from ...infra.canonical import digest
from ...infra.idempotency import Data

_SUPPORTED = {
    "boolean",
    "int",
    "long",
    "decimal",
    "float",
    "double",
    "date",
    "timestamp",
    "timestamptz",
    "string",
}
_NATIVE = {
    "bigint": "long",
    "text": "string",
    "varchar": "string",
    "datetime": "timestamp",
    "datetimev2": "timestamp",
    "datev2": "date",
    "integer": "int",
    "array": "list",
    "varbinary": "binary",
    "bool": "boolean",
}


def column(
    name: str,
    doris: str,
    nullable: bool,
    *,
    original: str = "",
    field_id: int | None = None,
    identifier: bool = False,
    comment: str = "",
) -> Data:
    """保留精度标度，不能把两种不同精度的 decimal 当成相同映射。"""
    raw = re.sub(r"\s+", "", original or doris).lower()
    base = re.split(r"[(<\[]", raw)[0]
    kind = _NATIVE.get(base, base)
    size = re.fullmatch(r"decimal\((\d+),(\d+)\)", raw)
    native = raw if size or base == "fixed" else kind
    result: Data = {
        "name": name,
        "fieldId": field_id,
        "dorisType": doris,
        "nativeType": native,
        "nullable": nullable,
        "identifier": identifier,
        "comment": comment or None,
        "supported": kind in _SUPPORTED,
    }
    if size:
        result.update(precision=int(size[1]), scale=int(size[2]))
    if not result["supported"]:
        result["reason"] = "这种类型暂不支持映射。请在源端转换为可用的标量类型。"
    return result


def from_doris(rows: list[tuple[Any, ...]]) -> list[Data]:
    """SHOW FULL COLUMNS 同时提供类型、时区标记与列注释。"""
    return [
        column(
            r[0],
            r[1],
            str(r[3]).lower() == "yes",
            original="timestamptz" if "WITH_TIMEZONE" in str(r[6]) else "",
            comment=r[8],
        )
        for r in rows
    ]


def from_iceberg(schema: Data, physical: list[Data]) -> list[Data]:
    """元数据提供稳定 ID 和原生类型，Doris 提供当前展示的物理列类型。"""
    names = {c["name"]: c["dorisType"] for c in physical}
    identifiers = set(schema.get("identifier-field-ids", []))
    result = []
    for f in schema["fields"]:
        t = f["type"]
        original = t if isinstance(t, str) else t["type"]
        result.append(
            column(
                f["name"],
                names.get(f["name"], original),
                not f["required"],
                original=original,
                field_id=f["id"],
                identifier=f["id"] in identifiers,
                comment=f.get("doc", ""),
            )
        )
    return result


def descriptor(rows: list[tuple[Any, ...]], current: list[Data]) -> list[Data] | None:
    """从零行查询的协议元数据恢复快照列。二进制、时区等有歧义时不猜可用类型。"""
    by_name = {c["name"]: c for c in current}
    types = {
        1: "boolean",
        3: "int",
        8: "bigint",
        4: "float",
        5: "double",
        10: "date",
        12: "datetime(6)",
        252: "text",
        253: "text",
        254: "text",
    }
    result = []
    for name, code, _, _, width, scale, nullable in rows:
        kind: str | None
        if code == 246:
            # MySQL 协议的 decimal 显示宽度含符号位和可能的小数点。
            kind = f"decimal({width - 1 - int(scale > 0)},{scale})"
        else:
            kind = types.get(code)
        previous = by_name.get(name)
        if code in {252, 253, 254, 12}:
            if previous is None:
                return None
            if (code == 12 and previous["nativeType"] not in {"timestamp", "timestamptz"}) or (
                code != 12 and previous["nativeType"] == "timestamp"
            ):
                return None
            if code != 12 and previous["nativeType"] not in {
                "string",
                "binary",
                "map",
                "struct",
                "list",
                "uuid",
            }:
                return None
            result.append(previous)
        elif kind:
            result.append(column(name, kind, bool(nullable)))
        else:
            return None
    return result or None


def schema_key(columns: list[Data]) -> str:
    """没有 Iceberg 结构号时按有序列名和类型生成稳定摘要。"""
    return digest([(c["name"], c["nativeType"], c["dorisType"].lower()) for c in columns])


def compare_columns(before: list[Data], after: list[Data]) -> list[Data]:
    """同 ID 改名可继续按 ID 对照。同名异 ID 和类型放宽都需要重查映射。"""
    old = {c["name"]: c for c in before}
    ids = {c["fieldId"]: c for c in before if c.get("fieldId") is not None}
    remaining = set(old)
    retained_ids = {c["fieldId"] for c in after if c.get("fieldId") is not None}
    changes: list[Data] = []
    for c in after:
        name = c["name"]
        key = c.get("fieldId")
        match = ids.get(key) if key is not None and ids else old.get(name)
        entry = {"name": name, "fieldId": key, "nativeType": c["nativeType"]}
        if not match:
            if name in remaining and old[name].get("fieldId") not in retained_ids:
                changes.append(dict(entry, kind="recreated", previousType=old[name]["nativeType"]))
                remaining.discard(name)
            else:
                changes.append(dict(entry, kind="added"))
            continue
        remaining.discard(match["name"])
        if match["name"] != name:
            changes.append(dict(entry, kind="renamed", previousName=match["name"]))
        if match["nativeType"] != c["nativeType"]:
            changes.append(dict(entry, kind="typeChanged", previousType=match["nativeType"]))
    for name in sorted(remaining):
        changes.append(
            {
                "kind": "removed",
                "name": name,
                "fieldId": old[name].get("fieldId"),
                "previousType": old[name]["nativeType"],
            }
        )
    return changes
