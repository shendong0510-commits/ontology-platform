"""按已发布的引用关系定位修复位置与所属分组。"""

import sqlite3
from collections import defaultdict, deque
from typing import Any

from server.kernel.ontology.definition_comparison import DISPLAY_ONLY_KINDS
from server.kernel.ontology.models import object_properties
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import pointer

from .impact import Documents, definition_scope

type Doc = dict[str, Any]


def _reference_edges(
    db: sqlite3.Connection, documents: Documents, owners: dict[str, str]
) -> list[Doc]:
    edges: list[Doc] = []
    for row in db.execute(
        "SELECT source_rid, path, target_rid, target_version FROM reference_index "
        "ORDER BY source_rid, path"
    ):
        owner, path, target, version = row
        edge = {
            "sourceRid": owner,
            "targetRid": target,
            "resourceRid": owner,
            "fieldPath": path,
            "targetVersion": version,
            "kind": "reference",
        }
        edges.append(edge)
        # The index records embedded fields on the document that a modeler can repair.
        # Also expose the individual property's own use of the referenced concept.
        if documents[owner]["kind"] == "objectType" and path.startswith("/properties/"):
            prop_rid = path.split("/", 3)[2]
            if owners.get(prop_rid) == owner:
                edges.append({**edge, "sourceRid": prop_rid})
    for prop, owner in sorted(owners.items()):
        edges.append(
            {
                "sourceRid": owner,
                "targetRid": prop,
                "resourceRid": owner,
                "fieldPath": "/properties/" + pointer(prop),
                "targetVersion": None,
                "kind": "contains",
            }
        )
    return edges


def _domains(
    entities: Documents, owners: dict[str, str], edges: list[Doc]
) -> tuple[dict[str, set[str]], dict[str, str]]:
    domains: dict[str, set[str]] = defaultdict(set)
    basis = {}
    by_name = {d["apiName"]: rid for rid, d in entities.items() if d["kind"] == "objectType"}
    for rid, doc in entities.items():
        if doc["kind"] == "typeGroup":
            domains[rid].add(rid)
            for member in doc["members"]:
                domains[by_name[member]].add(rid)
    dependents: dict[str, set[str]] = defaultdict(set)
    for prop, owner in owners.items():
        dependents[owner].add(prop)
    for edge in edges:
        source, target = edge["sourceRid"], edge["targetRid"]
        source_kind, target_kind = entities[source]["kind"], entities[target]["kind"]
        if source_kind in {"actionType", "functionSignature", "linkType", "binding"}:
            dependents[target].add(source)
        if target_kind in {"sharedPropertyType", "valueType", "interfaceType"} and source_kind in {
            "objectType",
            "property",
            "interfaceType",
            "sharedPropertyType",
        }:
            dependents[source].add(target)
    # Invalid/cyclic group inference must never be used for authorization. Each
    # membership comes from an actual object member and propagates only once per node.
    pending = deque(domains)
    while pending:
        current = pending.popleft()
        for dependent in dependents[current]:
            if domains[current] - domains[dependent]:
                domains[dependent].update(domains[current])
                pending.append(dependent)
    for rid, doc in entities.items():
        basis[rid] = {
            "typeGroup": "group",
            "objectType": "membership",
            "property": "owner",
            "interfaceType": "users",
            "valueType": "users",
            "sharedPropertyType": "users",
            "scope": "none",
        }.get(doc["kind"], "references")
    return domains, basis


def resource_impact(db: sqlite3.Connection, documents: Documents, rid: str) -> Doc:
    entities = dict(documents)
    owners = {}
    for owner, obj in documents.items():
        for prop in object_properties(obj):
            entities[prop["rid"]] = prop
            owners[prop["rid"]] = owner
    if rid not in entities:
        raise DomainError("RESOURCE_NOT_FOUND", "当前本体中没有该资源", 404)
    edges = _reference_edges(db, documents, owners)
    domains, basis = _domains(entities, owners, edges)
    users: dict[str, list[Doc]] = defaultdict(list)
    for edge in edges:
        users[edge["targetRid"]].append(edge)

    # One shortest explanation per user. Alternate repair locations are kept in
    # edges. Sharing path suffixes bounds the response even for long inheritance chains.
    distances = {rid: 0}
    paths = []
    relevant = []
    pending = deque([rid])
    while pending:
        target = pending.popleft()
        for edge in users[target]:
            source = edge["sourceRid"]
            relevant.append(edge)
            if source in distances:
                continue
            distances[source] = distances[target] + 1
            paths.append({"resourceRid": source, "nextRid": target, "edgeIndex": len(relevant) - 1})
            pending.append(source)

    nodes = [
        {
            **{key: entities[node][key] for key in ("rid", "kind", "apiName", "displayName")},
            "ownerRid": owners.get(node),
            "distance": distance,
            "domainRids": sorted(domains[node]),
            "domainBasis": basis[node],
        }
        for node, distance in distances.items()
    ]
    group_ids = sorted({group for node in distances for group in domains[node]})
    root = owners.get(rid, rid)
    kind = documents[root]["kind"]
    bindings = sorted(definition_scope((documents,), {root}, set()).bindings)
    return {
        "rootRid": rid,
        "nodes": nodes,
        "paths": paths,
        "edges": relevant,
        "domains": [
            {key: entities[group][key] for key in ("rid", "apiName", "displayName")}
            for group in group_ids
        ],
        "dataGates": {
            "completeCandidateChecks": ["structure", "references"],
            "metadata": {
                "bindingRids": [] if kind in DISPLAY_ONLY_KINDS | {"valueType"} else bindings
            },
            "structural": {"bindingRids": [] if kind == "valueType" else bindings},
        },
    }
