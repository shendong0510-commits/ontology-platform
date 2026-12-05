"""在单一授权读取快照中寻找对象名称和编号。"""

from collections.abc import Iterable
from typing import Any

from server.kernel.binding.search_index import (
    candidate_index,
    candidate_keys,
    grams,
    normalized,
    searchable_fields,
    texts,
)
from server.kernel.storage.errors import DomainError

from .object_reader import ObjectReader

SCAN_LIMIT = 2000
ORDER = {"exact": 0, "prefix": 1, "contains": 2, "fuzzy": 3}


def one_edit(left: str, right: str) -> bool:
    if abs(len(left) - len(right)) > 1:
        return False
    if len(left) > len(right):
        left, right = right, left
    i = next((i for i, c in enumerate(left) if c != right[i]), len(left))
    if len(left) == len(right):
        return left[i + 1 :] == right[i + 1 :]
    return left[i:] == right[i + 1 :]


def classify(needle: str, pieces: set[str], value: str, edit: bool) -> tuple[str, float] | None:
    if edit:
        if abs(len(needle) - len(value)) <= 1 and one_edit(needle, value):
            return "fuzzy", 1 - 1 / max(len(needle), len(value))
        return None
    if needle == value:
        return "exact", 1.0
    if value.startswith(needle):
        return "prefix", len(needle) / len(value)
    if needle in value:
        return "contains", len(needle) / len(value)
    if len(needle) >= 3:
        other = grams(value, 3)
        if shared := pieces & other:
            return "fuzzy", len(shared) / len(pieces | other)
    return None


def find_in_view(
    read: ObjectReader,
    text: str,
    properties: list[str] | None,
    limit: int,
    primary_keys: list[str | int] | None = None,
) -> dict[str, Any]:
    needle = normalized(text)
    if not needle or not 1 <= len(text) <= 200 or type(limit) is not int or not 1 <= limit <= 20:
        raise DomainError("SCHEMA_INVALID", "检索词须含 1 到 200 个字符，limit 须在 1 到 20 之间")
    obj = read.object_type(read.name)
    visible = read.selected_fields(obj, None)
    fields = [f for f in searchable_fields(obj) if f in visible]
    if properties is not None:
        if (
            not properties
            or len(set(properties)) != len(properties)
            or not set(properties) <= set(fields)
        ):
            raise DomainError("SCHEMA_INVALID", "properties 只能包含可见且可检索的属性，不能重复")
        fields = [f for f in fields if f in properties]
    view = read.view(read.name)
    publication = view.publication
    pieces = grams(needle, 3)
    key_field, title_field = obj["primaryKey"], obj["titleProperty"]
    restricted = set(primary_keys) if primary_keys is not None else None
    exhaustive = restricted is not None or publication is not None or len(view.rows) <= SCAN_LIMIT
    derived = read.derived.fields[read.name]

    def rows(search: list[str], edit: bool) -> Iterable[dict[str, Any]]:
        if restricted is not None:
            for key in restricted:
                if (row := read.row_for_key(view, key)) is not None:
                    yield row
        elif publication is None:
            yield from view.rows[:SCAN_LIMIT]
        elif any(field in derived for field in search):
            # Computed values depend on this token, related object edits and the cutoff.
            yield from view.rows
        else:
            keys = candidate_keys(index, obj, needle, search, edit=edit)
            keys.update(read.object_patches(obj))
            for key in keys:
                if (row := read.row_for_key(view, key)) is not None:
                    yield row

    def matches(search: list[str], edit: bool) -> list[dict[str, Any]]:
        results = []
        for row in rows(search, edit):
            if not read.known(read.name, row):
                continue
            effective = dict(row)
            if wanted := set(search).intersection(derived):
                projected: dict[str, Any] = {"properties": {}}
                read.derived.project(read.name, row, wanted, projected)
                effective.update(projected["properties"])
            best: tuple[int, float] | None = None
            hit = None
            for field, raw, norm in texts(effective, search):
                result = classify(needle, pieces, norm, edit)
                if result is None:
                    continue
                match, score = result
                rank = ORDER[match], -score
                if best is None or rank < best:
                    best = rank
                    key = row[key_field]
                    title = row.get(title_field) if title_field in visible else None
                    hit = {
                        "primaryKey": key,
                        "title": title if title not in (None, "") else key,
                        "matchedProperty": field,
                        "matchedText": raw,
                        "match": match,
                        "score": score,
                    }
            if hit is not None:
                results.append(hit)
        return results

    with candidate_index(read.db, obj, publication) as index:
        items = matches(fields, False) if fields else []
        names = [
            p["apiName"]
            for p in obj["properties"]
            if p["apiName"] in fields
            and p["dataType"]["base"] == "string"
            and (
                p.get("semanticRole") == "name"
                or (
                    p["apiName"] == title_field
                    and p["apiName"] != key_field
                    and p.get("semanticRole") not in ("sourceRecordId", "identifier")
                )
            )
        ]
        if not items and names:
            items = matches(names, True)
    items.sort(key=lambda r: (ORDER[r["match"]], -r["score"], str(r["title"]), r["primaryKey"]))
    return {
        "items": items[:limit],
        "truncated": len(items) > limit,
        "mode": "index" if publication else "scan",
        "exhaustive": exhaustive,
        "readContext": read.context,
    }
