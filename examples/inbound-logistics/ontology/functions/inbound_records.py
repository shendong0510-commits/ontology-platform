"""Pure helpers for authorized ontology rows, quantities and operating time."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal

LOCAL = timezone(timedelta(hours=8))
ZERO = Decimal("0")


def moment(value):
    return datetime.fromisoformat(value) if isinstance(value, str) else value


def rows(inputs, key):
    return [{**r["properties"], "_key": r["primaryKey"]} for r in inputs[key]]


def index(inputs, key):
    return {r["_key"]: r for r in rows(inputs, key)}


def groups(records, field):
    result = {}
    for r in records:
        result.setdefault(r[field], []).append(r)
    return result


def ref(kind, pk):
    return {"objectType": kind, "primaryKey": pk} if pk is not None else None


def minutes(later, earlier):
    if later is None or earlier is None:
        return None
    return int((later - earlier).total_seconds() // 60)


def proof(r):
    return f"{r.get('sourceSystem') or '未知系统'} | {r.get('sourceRecordId') or r['_key']}"


def first(events, kind):
    matches = [e for e in events if e["eventKind"] == kind and e["occurredAt"] is not None]
    return min(matches, key=lambda e: (e["occurredAt"], e["_key"])) if matches else None


def amount(value):
    return Decimal(str(value)) if value is not None else None


def total(records, field):
    return sum((amount(x[field]) for x in records if x[field] is not None), ZERO)


def when(ev):
    return ev["occurredAt"] if ev else None
