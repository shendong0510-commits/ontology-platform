"""Business-time visibility for the object types participating in a single query."""

import re
from datetime import UTC, datetime
from typing import Any

from server.kernel.storage.errors import DomainError

_ZONED = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.(?P<fraction>\d+))?)?(?:Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)"
)


class KnowledgeTime:
    def __init__(self, cutoff: str):
        try:
            match = _ZONED.fullmatch(cutoff)
            if match is None:
                raise ValueError
            self.at = datetime.fromisoformat(cutoff).astimezone(UTC)
        except (ValueError, OverflowError) as exc:
            raise DomainError("SCHEMA_INVALID", "knownAt 必须是带时区的 ISO 8601 时间") from exc
        fraction = (match["fraction"] or "").rstrip("0")
        second = self.at.replace(tzinfo=None).isoformat(timespec="seconds")
        self.utc = second + ("." + fraction if fraction else "") + "Z"
        self.fields: dict[str, str | None] = {}

    def bind(self, types: dict[str, dict[str, Any]]) -> None:
        for name, obj in types.items():
            self.fields[name] = next(
                (
                    p["apiName"]
                    for p in obj["properties"]
                    if p.get("semanticRole") == "knowledgeTime"
                ),
                None,
            )

    def includes(self, name: str, row: dict[str, Any]) -> bool:
        field = self.fields.get(name)
        if field is None:
            return True
        # Object rows have already passed the platform's timestamp type check.
        value = row.get(field)
        return value is not None and datetime.fromisoformat(value) <= self.at

    def context(self) -> dict[str, Any]:
        unapplied = sorted(name for name, field in self.fields.items() if field is None)
        return {"knownAt": self.utc, **({"knownAtUnapplied": unapplied} if unapplied else {})}
