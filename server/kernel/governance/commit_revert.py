"""反转一次提交的字段差异，同时保留当前定义中的后续改动。"""

from typing import Any

from server.kernel.ontology.candidate import finding, semantic
from server.kernel.ontology.models import object_properties
from server.kernel.storage.normalization import pointer

from .history_contracts import historical_definition

_MISSING = object()


def _order(
    before: list[str], after: list[str], current: list[str], kept: set[str]
) -> list[str] | None:
    # Only the relative order of surviving original items can have been reordered twice.
    common = set(before) & set(after) & set(current) & kept
    original, published, live = (
        [rid for rid in ids if rid in common] for ids in (before, after, current)
    )
    result = [rid for rid in current if rid in kept]
    if original != published and live != original:
        if live != published:
            return None
        sequence = iter(original)
        result = [next(sequence) if rid in common else rid for rid in result]
    # Insert restored items next to their original neighbours. Keep later additions in place.
    pending: list[str] = []
    previous: str | None = None
    for rid in before:
        if rid not in kept:
            continue
        if rid not in current:
            pending.append(rid)
            continue
        if pending:
            position = result.index(rid)
            if previous is not None and result.index(previous) >= position:
                return None
            result[position:position] = pending
            pending = []
        previous = rid
    if pending:
        position = result.index(previous) + 1 if previous is not None else 0
        result[position:position] = pending
    return result


def inverse_definition(
    rid: str,
    before: dict[str, Any] | None,
    after: dict[str, Any] | None,
    current: dict[str, Any] | None,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    issues: list[dict[str, Any]] = []

    def conflict(path: str) -> None:
        issue = finding(rid, path or "/", "后续提交也改动了这里，无法自动撤销")
        issue.update(
            ruleId="REVERT_FIELD_CONFLICT",
            suggestedFix="查看后续提交的差异，手动决定此处应保留的值",
        )
        issues.append(issue)

    def inverse(old: Any, published: Any, live: Any, path: str) -> Any:
        if old == published or live == old:
            return live
        if live == published:
            return old
        if isinstance(old, dict) and isinstance(published, dict) and isinstance(live, dict):
            fields = {}
            for key in sorted(old.keys() | published.keys() | live.keys()):
                value = inverse(
                    old.get(key, _MISSING),
                    published.get(key, _MISSING),
                    live.get(key, _MISSING),
                    path + "/" + pointer(key),
                )
                if value is not _MISSING:
                    fields[key] = value
            return fields
        if isinstance(old, list) and isinstance(published, list) and isinstance(live, list):
            if all(
                isinstance(item, dict) and isinstance(item.get("rid"), str)
                for item in old + published + live
            ):
                left, right, now = (
                    {item["rid"]: item for item in group} for group in (old, published, live)
                )
                merged = inverse(left, right, now, path)
                order = _order(list(left), list(right), list(now), set(merged))
                if order is not None:
                    return [merged[key] for key in order]
                conflict(path + "/$order")
                return live
        conflict(path)
        return live

    def content(doc: dict[str, Any] | None) -> dict[str, Any] | None:
        return semantic(historical_definition(doc)) if doc is not None else None

    live = content(current)
    result = inverse(content(before), content(after), live, "")
    if issues or result == live:
        return current, issues
    if result is None:
        return None, issues
    # The normal candidate builder stamps the next resource/embedded property revision.
    revision = (current or before or {})["version"]
    result["version"] = revision
    for prop in object_properties(result):
        prop["version"] = revision
    return result, issues
