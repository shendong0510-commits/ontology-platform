"""规范化结构数据并计算稳定的序列化、快照和指纹。"""

import hashlib
import json
import math
import unicodedata
from typing import Any

from .errors import DomainError

MAX_SAFE_INTEGER = 2**53 - 1
MAX_BYTES = 2 * 1024 * 1024
MAX_DEPTH = 40


# 只给展示文字和用户填写的值使用 NFC。未声明为文字的标识沿用原有 NFKC，
# 包括映射键、单独编码的主键、API 名和精确版本。旧存量已是 NFKC 的不动点。
_TEXT_FIELDS = frozenset(
    {
        "displayName",
        "description",
        "toolDescription",
        "aliases",
        "summary",
        "comment",
        "tableComment",
        "title",
        "note",
        "notice",
        "reason",
        "message",
        "failureMessage",
        "prompt",
        "instructions",
        "question",
        "label",
        "evidence",
        "grain",
        "businessTime",
        "yaml",
        "literal",
        "value",
        "before",
        "after",
        "enum",
        "allowedValues",
        "pattern",
        "defaultValue",
        "reply",
        "opinion",
        "feedback",
        "userPrompt",
        "systemPrompt",
        "text",
        "rationale",
        "result",
        "content",
    }
)
_VALUE_MAPS = {"parameters", "properties", "set", "values", "changes", "valueLabels"}
_IDENTIFIERS = {
    "apiName",
    "rid",
    "id",
    "key",
    "primaryKey",
    "objectType",
    "property",
    "parameter",
    "target",
    "source",
    "kind",
    "base",
    "name",
    "path",
    "owner",
    "type",
}

_PROPERTY_IDENTIFIER_SUFFIXES = (
    "Id",
    "ID",
    "Rid",
    "RID",
    "Key",
    "Code",
    "Identifier",
    "_id",
    "_rid",
    "_key",
    "_code",
    "_identifier",
)


def identifier_property(name: str) -> bool:
    """Property names used for business identifiers in addition to declared keys."""
    return name.lower() in {"id", "rid", "key", "code", "identifier"} or name.endswith(
        _PROPERTY_IDENTIFIER_SUFFIXES
    )


def comparison_key(value: Any) -> Any:
    """Return the compatibility form for a comparison, leaving stored values intact."""
    if isinstance(value, str):
        return value if value.isascii() else unicodedata.normalize("NFKC", value)
    if isinstance(value, tuple):
        return tuple(comparison_key(item) for item in value)
    if isinstance(value, list):
        return [comparison_key(item) for item in value]
    return value


def normalize_identifier(value: Any) -> Any:
    return comparison_key(value)


def normalize(
    value: Any,
    depth: int = 0,
    *,
    metadata_aliases: bool = True,
    preserve_text: bool = False,
    _text: bool = False,
    _value_map: bool = False,
    _legacy: bool = False,
) -> Any:
    if depth > MAX_DEPTH:
        raise DomainError("CAPACITY_LIMIT", "内容嵌套超过 40 层")
    if value is None or type(value) is bool:
        return value
    if type(value) is int:
        if abs(value) > MAX_SAFE_INTEGER:
            raise DomainError("SAFE_INTEGER", "整数超出 JavaScript 安全范围")
        return value
    if type(value) is float:
        if not math.isfinite(value):
            raise DomainError("SCHEMA_INVALID", "不接受 NaN 或 Infinity")
        return value
    if isinstance(value, str):
        return unicodedata.normalize(
            "NFC" if (_text or preserve_text) and not _legacy else "NFKC", value
        )
    if isinstance(value, list):
        return [
            normalize(
                item,
                depth + 1,
                metadata_aliases=metadata_aliases,
                preserve_text=preserve_text,
                _text=_text,
                _value_map=_value_map,
                _legacy=_legacy,
            )
            for item in value
        ]
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise DomainError("SCHEMA_INVALID", "字典键必须为字符串")
            key = unicodedata.normalize("NFKC", key)
            if key in result:
                raise DomainError("SCHEMA_INVALID", "规范化后出现重复键")
            value_map = (key in _VALUE_MAPS and isinstance(item, dict)) or (
                key == "rows" and isinstance(item, list)
            )
            text = _value_map or value_map or (key in _TEXT_FIELDS and not isinstance(item, dict))
            if (
                _text
                and (key not in _IDENTIFIERS or (key == "name" and "op" not in value))
                and (not key.endswith(("Id", "Rid", "Key")))
            ):
                text = True
            result[key] = normalize(
                item,
                depth + 1,
                metadata_aliases=metadata_aliases,
                preserve_text=preserve_text,
                _text=text,
                _value_map=value_map,
                _legacy=_legacy,
            )
        if metadata_aliases and isinstance(result.get("aliases"), list):
            aliases = result["aliases"]
            if all(isinstance(alias, str) for alias in aliases):
                result["aliases"] = list(dict.fromkeys(aliases))
        return result
    raise DomainError("SCHEMA_INVALID", "只接受 JSON 数据类型")


def canonical_json(
    value: Any,
    *,
    metadata_aliases: bool = True,
    text_values: bool = False,
    preserve_text: bool = False,
) -> str:
    return json.dumps(
        normalize(
            value, metadata_aliases=metadata_aliases, _text=text_values, preserve_text=preserve_text
        ),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )


def fingerprint(value: Any, *, metadata_aliases: bool = True, preserve_text: bool = False) -> str:
    return hashlib.sha256(
        canonical_json(
            value, metadata_aliases=metadata_aliases, preserve_text=preserve_text
        ).encode("utf-8")
    ).hexdigest()


def legacy_fingerprint(value: Any) -> str:
    # 规则集的精确版本已经写入批准和历史校验，用原版规范编码继续计算规则编号。
    return fingerprint(normalize(value, _legacy=True))


def snapshot(documents: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    return [documents[rid] for rid in sorted(documents)]


def parse_json(text: str, *, metadata_aliases: bool = True) -> Any:
    if len(text.encode("utf-8")) > MAX_BYTES:
        raise DomainError("CAPACITY_LIMIT", "请求超过 2 MB")

    def pairs(items: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in items:
            if key in result:
                raise DomainError("SCHEMA_INVALID", "JSON 含重复键")
            result[key] = value
        return result

    def invalid_constant(value: str) -> None:
        raise DomainError("SCHEMA_INVALID", "不接受非有限数值")

    try:
        return normalize(
            json.loads(text, object_pairs_hook=pairs, parse_constant=invalid_constant),
            metadata_aliases=metadata_aliases,
        )
    except (ValueError, RecursionError) as exc:
        raise DomainError("SCHEMA_INVALID", "JSON 格式无效") from exc


def transport_document(value: Any) -> dict[str, Any]:
    normalized = normalize(value)
    if not isinstance(normalized, dict):
        raise DomainError("SCHEMA_INVALID", "请求必须为对象")
    if len(canonical_json(normalized).encode("utf-8")) > MAX_BYTES:
        raise DomainError("CAPACITY_LIMIT", "请求超过 2 MB")
    return normalized


def pointer(part: str) -> str:
    return part.replace("~", "~0").replace("/", "~1")


def diff_resources(
    before: dict[str, dict[str, Any]], after: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    changes: list[dict[str, Any]] = []

    def compare(rid: str, path: str, old: Any, new: Any) -> None:
        if old == new:
            return
        if isinstance(old, dict) and isinstance(new, dict):
            for key in sorted(old.keys() | new.keys()):
                compare(rid, path + "/" + pointer(key), old.get(key), new.get(key))
            return
        if isinstance(old, list) and isinstance(new, list):
            if all(isinstance(x, dict) and "rid" in x for x in old + new):
                left, right = {x["rid"]: x for x in old}, {x["rid"]: x for x in new}
                for child in sorted(left.keys() | right.keys()):
                    compare(rid, path + "/" + pointer(child), left.get(child), right.get(child))
                if list(left) != list(right):
                    changes.append(
                        {
                            "resourceRid": rid,
                            "path": path + "/$order",
                            "before": list(left),
                            "after": list(right),
                        }
                    )
                return
        changes.append({"resourceRid": rid, "path": path or "/", "before": old, "after": new})

    for rid in sorted(before.keys() | after.keys()):
        compare(rid, "", before.get(rid), after.get(rid))
    return changes
