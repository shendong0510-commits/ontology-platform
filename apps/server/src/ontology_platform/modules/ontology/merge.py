"""按稳定标识比较三方原文。缺字段、空值和删除整项是不同的选择。"""

from collections import defaultdict
from collections.abc import Iterator, Mapping
from copy import deepcopy
from dataclasses import dataclass
from typing import Any

from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data

_MISSING = object()


@dataclass(frozen=True)
class Merged:
    document: Data | None
    conflicts: dict[str, Data]


def _same(a: Any, b: Any) -> bool:
    """JSON 布尔值不能与数字零和一互换。"""
    return type(a) is type(b) and a == b


def _segment(name: str) -> str:
    return "/" + name.replace("~", "~0").replace("/", "~1")


def merge_documents(
    base: Data | None,
    current: Data | None,
    draft: Data | None,
    decisions: Mapping[str, Data] | None = None,
) -> Merged:
    """未选的冲突用本单值试算，其结果只用于查重，不可写入草稿。"""
    conflicts: dict[str, Data] = {}

    def compare(path: str, left: Any, live: Any, local: Any) -> Any:
        if _same(live, local):
            return live
        mapping = path in {"/source", "/primaryKey", "/implements"} or (
            path.startswith("/properties/") and path.endswith("/source")
        )
        if not mapping:
            # 编号、业务日和分隔符是一项声明。允许单方更新，不拼接两份不同的规则。
            if path != "/scopedIdentifier" and all(
                isinstance(v, dict) for v in (left, live, local)
            ):
                fields = {}
                for name in sorted(left.keys() | live.keys() | local.keys()):
                    value = compare(
                        path + _segment(name),
                        left.get(name, _MISSING),
                        live.get(name, _MISSING),
                        local.get(name, _MISSING),
                    )
                    if value is not _MISSING:
                        fields[name] = value
                return fields
            if path == "/properties" and all(isinstance(v, list) for v in (left, live, local)):
                old, new, mine = ({p["stableId"]: p for p in rows} for rows in (left, live, local))
                properties = []
                for key in dict.fromkeys([*new, *mine, *old]):
                    item = compare(
                        path + _segment(key),
                        old.get(key, _MISSING),
                        new.get(key, _MISSING),
                        mine.get(key, _MISSING),
                    )
                    if item is not _MISSING:
                        properties.append(item)
                return properties
            if _same(left, live):
                return local
            if _same(left, local):
                return live

        reason = "deleted" if live is _MISSING or local is _MISSING else "changed"
        values = {"base": left, "current": live, "draft": local}
        conflicts[path] = {
            "reason": "mapping" if mapping else reason,
            **{k: v for k, v in values.items() if v is not _MISSING},
        }
        choice = (decisions or {}).get(path)
        if not choice:
            return local
        if choice["choice"] == "manual":
            if path.startswith("/properties/") and path.count("/") == 2:
                value = choice["value"]
                if not isinstance(value, dict) or value.get("stableId") != path.split("/")[2]:
                    raise DomainError(
                        "invalid_input", fields=[field_error(["value"], "请保留原属性的标识。")]
                    )
            return choice["value"]
        return values[choice["choice"]]

    body = compare("", *(_MISSING if d is None else d for d in (base, current, draft)))
    return Merged(None if body is _MISSING else deepcopy(body), conflicts)


def _names(doc: Data) -> Iterator[tuple[str, str, str]]:
    """命名空间与当前索引一致，内嵌属性路径中的标识不受排序影响。"""
    if name := doc.get("apiName"):
        yield "", "/apiName", name
    for prop in doc.get("properties", []):
        if name := prop.get("apiName"):
            yield doc["stableId"], f"/properties/{prop['stableId']}/apiName", name
    for side, end in doc.get("ends", {}).items():
        if name := end.get("apiName"):
            yield doc[side], f"/ends/{side}/apiName", name


def occupied_names(
    current: dict[str, Data], merged: dict[str, Data | None]
) -> set[tuple[str, str]]:
    """只报告本单新占的名字，不披露别人的名称、域或标识。交换名称按最终集合判断。"""
    slots: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    proposed: set[tuple[str, str]] = set()
    for key, doc in (current | merged).items():
        if doc is None:
            continue
        old = set(_names(current.get(key, {}))) if key in merged else set()
        for space, path, name in _names(doc):
            slots[space, name.lower()].append((key, path))
            if key in merged and (space, path, name) not in old:
                proposed.add((key, path))
    return {loc for group in slots.values() if len(group) > 1 for loc in group} & proposed


def name_field(doc: Data, pointer: str) -> Data:
    """只接受查重器生成的路径，不能由请求指定任意字段。"""
    if pointer.startswith("/properties/"):
        key = pointer.split("/")[2]
        return next((p for p in doc.get("properties", []) if p["stableId"] == key), {})
    if pointer.startswith("/ends/"):
        end: Data = doc.get("ends", {}).get(pointer.split("/")[2], {})
        return end
    return doc


def require_unique_names(current: dict[str, Data], merged: dict[str, Data | None]) -> None:
    duplicates = occupied_names(current, merged)
    if duplicates:
        raise DomainError(
            "invalid_input",
            fields=[
                field_error(["definitions", key, *path[1:].split("/")], "API 名已占用，请改名。")
                for key, path in sorted(duplicates)
            ],
        )
