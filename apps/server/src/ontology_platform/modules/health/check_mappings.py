"""按冻结的目录核对来源标识、列类型、键和时间含义。"""

from collections.abc import Iterator, Mapping
from dataclasses import dataclass

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from .evidence import Observation
from .mappings import _timezone
from .rules import Location
from .source_inputs import bindings, unique_keys


@dataclass(frozen=True)
class MappingCheck:
    specs: dict[str, Data]
    issues: list[Observation]


def _fields(document: Data) -> Iterator[tuple[Location, Data, str | None]]:
    source = document["source"]
    if document["kind"] == "linkType":
        for name in ("fromColumn", "toColumn"):
            ref = source[name]
            yield (
                Location.of(document, f"/source/{name}"),
                ref,
                ontology.base_type({**ref, "supported": True}),
            )
        return
    for index, prop in enumerate(document["properties"]):
        ref = prop.get("source", {})
        if ref.get("kind") == "column":
            path = f"/properties/{index}/source"
            yield Location.of(document, path, prop), ref, prop.get("baseType")
    for index, ext in enumerate(source["extensions"]):
        path = f"/source/extensions/{index}/key"
        yield Location.of(document, path), ext["key"], ext["baseType"]


def _check_columns(doc: Data, tables: Data, snapshots: Data) -> Iterator[Observation]:
    current = {}
    reading = {}
    for _, ref in bindings(doc):
        key = ref["tableId"]
        if key not in tables:
            continue
        columns = tables[key]["columns"]
        current[key] = {ontology.column_identity(c): c for c in columns}
        frozen = snapshots[key].get("columns", columns)
        reading[key] = {ontology.column_identity(c): c for c in frozen}
    for location, ref, kind in _fields(doc):
        key = ref["tableId"]
        if key not in tables:
            continue
        identity = ontology.column_identity(ref)
        column = current[key].get(identity)
        selected = reading[key].get(identity) if reading[key] else column
        evidence = {
            "tableId": key,
            "field": identity,
            "columns": [ref["name"]],
            "tableName": tables[key]["name"],
            "namespace": tables[key]["namespace"],
        }
        if (
            not column
            or not selected
            or not kind
            or any(
                c["nativeType"] != ref["nativeType"] or ontology.base_type(c) != kind
                for c in (column, selected)
            )
        ):
            yield location.problem("MAP-003", **evidence)
            continue
        if column["name"] != ref["name"]:
            renamed = evidence | {"columns": [ref["name"], column["name"]]}
            yield location.problem("MAP-004", **renamed)
        if column["nativeType"] == "timestamp":
            table = tables[key]
            zone = (
                ref.get("sourceTimezone") or table["sourceTimezone"] or table["connectionTimezone"]
            )
            if not zone or not _timezone(zone):
                yield location.problem("MAP-005", **evidence)


def check_mappings(documents: Mapping[str, Data], inputs: Data) -> MappingCheck:
    """表的声明和快照闸门共用。无效映射给出字段位置，不把无效字段交给扫描。"""
    unique = set(unique_keys(documents.values()))
    tables, snapshots = inputs["tables"], inputs["snapshots"]
    issues = []
    specs: dict[str, Data] = {}
    owners: dict[str, Location] = {}
    for doc in documents.values():
        if doc["kind"] == "objectType" and not doc.get("source"):
            issues.append(Location.of(doc, "/source").problem("MAP-001"))
            continue
        refs = list(bindings(doc))
        if not refs:
            continue
        before = len(issues)
        for pointer, ref in refs:
            key = ref["tableId"]
            table = tables.get(key)
            loc = Location.of(doc, pointer)
            if key in owners:
                issues.append(owners[key].problem("MAP-006", tableId=key))
                issues.append(loc.problem("MAP-006", tableId=key))
                specs.pop(key, None)
            owners[key] = loc
            if (
                not table
                or not table["enabled"]
                or table["status"] != "listed"
                or table["identity"] != "confirmed"
                or any(table.get(k) != ref.get(k) for k in ("namespace", "name", "tableUuid"))
            ):
                issues.append(
                    loc.problem(
                        "MAP-002", tableId=key, tableName=ref["name"], namespace=ref["namespace"]
                    )
                )
        issues.extend(_check_columns(doc, tables, snapshots))
        if any(item.severity == "blocking" for item in issues[before:]):
            continue
        try:
            specs.update(
                (str(key), spec) for key, spec in ontology.declared_tables([doc], unique).items()
            )
        except DomainError as error:
            if error.code != "state_conflict":
                raise
            issues.append(Location.of(doc, "/primaryKey").problem("MAP-007"))
    return MappingCheck(specs, issues)
