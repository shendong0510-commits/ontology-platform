"""解析和校验消费范围，限制元数据、对象、属性及函数可见性。"""

import json
import sqlite3
from copy import deepcopy
from typing import Any

from server.kernel.objects.interface_query import plan_interface_read, scoped_interface_definition
from server.kernel.ontology.candidate import finding
from server.kernel.ontology.interface_types import InterfaceIndex
from server.kernel.ontology.models import object_properties
from server.kernel.ontology.value_labels import property_value_labels
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint

CONSUMER_OPERATIONS = frozenset(
    {
        "metadata:read",
        "instances:read",
        "functions:run",
        "actions:validate",
        "actions:preview",
        "actions:propose",
        "actions:read",
    }
)
COLLECTION_KINDS = {
    "objectTypes": "objectType",
    "linkTypes": "linkType",
    "actionTypes": "actionType",
    "interfaceTypes": "interfaceType",
    "functionSignatures": "functionSignature",
}
SCOPE_RULES = {"SCOPE_LINK", "SCOPE_OPERATION", "SCOPE_PROPERTIES", "SCOPE_RETURN_FIELDS"}


def scope_findings(rule: str, documents: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    result = []
    by_name = {d["apiName"]: d for d in documents.values()}
    for scope in (d for d in documents.values() if d["kind"] == "scope"):

        def issue(path: str, message: str, rid: str = scope["rid"]) -> None:
            result.append(finding(rid, path, message))

        if rule == "SCOPE_OPERATION":
            if not set(scope["operations"]) <= CONSUMER_OPERATIONS or len(
                scope["operations"]
            ) != len(set(scope["operations"])):
                issue("/operations", "范围操作必须属于消费能力闭集且不重复")
        elif rule == "SCOPE_LINK":
            for name in scope["linkTypes"]:
                link = by_name.get(name)
                if (
                    link is None
                    or link["kind"] != "linkType"
                    or not {
                        link.get("source"),
                        link.get("target"),
                    }
                    <= set(scope["objectTypes"])
                ):
                    issue("/linkTypes", "链接端点须在显式对象范围内闭合")
        elif rule == "SCOPE_PROPERTIES":
            for collection, kind in COLLECTION_KINDS.items():
                names = scope[collection]
                if len(set(names)) != len(names) or any(
                    name not in by_name or by_name[name]["kind"] != kind for name in names
                ):
                    issue("/" + collection, "范围类型必须存在、种类正确且不重复")
            from server.kernel.functions.function_definitions import function_releases

            for name, version in scope.get("functionVersions", {}).items():
                function = by_name.get(name)
                if (
                    name not in scope["functionSignatures"]
                    or not function
                    or function["kind"] != "functionSignature"
                    or not any(
                        r.get("implementationVersion") == version
                        and r["implementationState"] != "registeredOnly"
                        for r in function_releases(function)
                    )
                ):
                    issue("/functionVersions/" + name, "固定版本必须是范围内已发布的函数实现")
            if set(scope["properties"]) != set(scope["objectTypes"]):
                issue("/properties", "每个可见对象须显式列出字段白名单")
            for name, fields in scope["properties"].items():
                obj = by_name.get(name)
                allowed = {p["apiName"] for p in object_properties(obj or {})}
                if len(set(fields)) != len(fields) or not set(fields) <= allowed:
                    issue("/properties/" + name, "返回字段不存在或重复")
        elif rule == "SCOPE_RETURN_FIELDS":
            for name in scope["objectTypes"]:
                obj = by_name.get(name)
                if (
                    obj
                    and obj["kind"] == "objectType"
                    and obj["primaryKey"] not in scope["properties"].get(name, [])
                ):
                    issue("/properties/" + name, "返回字段必须包含对象主键")
    return result


def scope_ceiling(scope: dict[str, Any]) -> dict[str, Any]:
    return {key: deepcopy(scope[key]) for key in (*COLLECTION_KINDS, "properties")}


def effective_scope(db: sqlite3.Connection, token_id: str) -> tuple[dict[str, Any], str, set[str]]:
    row = db.execute("SELECT * FROM token_scopes WHERE token_id=?", (token_id,)).fetchone()
    if row is None:
        raise DomainError("OPERATION_FORBIDDEN", "消费凭据没有已授予的范围", 403)
    current = db.execute(
        "SELECT document_json FROM resources WHERE rid=? AND kind='scope' AND deleted=0",
        (row["scope_rid"],),
    ).fetchone()
    if current is None:
        # A deleted scope grants nothing; restoring a resource still cannot enlarge its ceiling.
        return (
            {"rid": row["scope_rid"], "properties": {}, **{k: [] for k in COLLECTION_KINDS}},
            fingerprint({"deleted": row["scope_rid"], "ceiling": row["ceiling_json"]}),
            set(),
        )
    scope, ceiling = json.loads(current[0]), json.loads(row["ceiling_json"])
    effective = {"rid": scope["rid"]}
    for key in COLLECTION_KINDS:
        effective[key] = sorted(set(scope[key]) & set(ceiling[key]))
    effective["properties"] = {
        name: sorted(
            set(scope["properties"].get(name, [])) & set(ceiling["properties"].get(name, []))
        )
        for name in effective["objectTypes"]
    }
    objects = {
        d["api_name"]: json.loads(d["document_json"])
        for d in db.execute(
            "SELECT api_name,document_json FROM resources WHERE kind='objectType' AND deleted=0"
        )
    }
    effective["objectTypes"] = [
        name
        for name in effective["objectTypes"]
        if name in objects and objects[name]["primaryKey"] in effective["properties"][name]
    ]
    links = {
        r["api_name"]: json.loads(r["document_json"])
        for r in db.execute(
            "SELECT api_name,document_json FROM resources WHERE kind='linkType' AND deleted=0"
        )
    }
    effective["linkTypes"] = [
        name
        for name in effective["linkTypes"]
        if name in links
        and {
            links[name]["source"],
            links[name]["target"],
        }
        <= set(effective["objectTypes"])
    ]
    for name in effective["linkTypes"].copy():
        pending = [links[name]]
        seen = set()
        while pending:
            current = pending.pop()
            if backing := current.get("objectBacking"):
                if backing["objectType"] not in effective["objectTypes"]:
                    effective["linkTypes"].remove(name)
                    break
                for key in ("sourceLink", "targetLink"):
                    dependency = backing[key]
                    if dependency not in seen:
                        seen.add(dependency)
                        pending.append(links[dependency])
    # Discovery uses the very same dependency checks as the projected resource catalog.
    # Narrowing a field can remove a previously callable function from an old token.
    from server.kernel.actions.action_definitions import action_visible
    from server.kernel.functions.function_definitions import (
        backing_links_visible,
        function_releases,
        function_visible,
        uses_rows,
    )
    from server.kernel.functions.trusted_registry import get_trusted_digest

    dedicated: dict[str, str] = {}
    pins = scope.get("functionVersions", {})
    effective["runnableFunctions"] = []
    for key, kind, visible in (
        ("functionSignatures", "functionSignature", function_visible),
        ("actionTypes", "actionType", action_visible),
    ):
        if effective[key]:
            candidates = db.execute(
                "SELECT document_json FROM resources WHERE kind=? AND deleted=0", (kind,)
            )
            allowed = [doc for row in candidates if visible(doc := json.loads(row[0]), effective)]
            if kind == "functionSignature":
                allowed = [d for d in allowed if backing_links_visible(d, effective, links)]
                if any(
                    r["returns"]["base"] == "struct" for d in allowed for r in function_releases(d)
                ):
                    effective["hasStructFunctions"] = True
                if any(uses_rows(r) for d in allowed for r in function_releases(d)):
                    effective["hasRowsFunctions"] = True
            effective[key] = sorted(doc["apiName"] for doc in allowed)
            if kind == "functionSignature":
                effective["runnableFunctions"] = sorted(
                    doc["apiName"]
                    for doc in allowed
                    if any(
                        r["implementationState"] != "registeredOnly" for r in function_releases(doc)
                    )
                )
                for doc in allowed:
                    name = doc["apiName"]
                    version = pins.get(name, doc.get("implementationVersion"))
                    release = next(
                        (
                            r
                            for r in function_releases(doc)
                            if r.get("implementationVersion") == version
                            and r["implementationState"] != "registeredOnly"
                        ),
                        None,
                    )
                    if release is None:
                        continue
                    if release["implementationState"] == "trusted":
                        ref = release["trustedImplementation"]
                        if get_trusted_digest(ref["id"], version) != ref["digest"]:
                            continue
                    dedicated[name] = version
    if pins:
        effective["functionVersions"] = {
            name: pins[name] for name in effective["functionSignatures"] if name in pins
        }
    digest = fingerprint(
        {"currentScope": scope, "issuanceCeiling": ceiling, "effective": effective}
    )
    # Discovery follows the selected release without changing old scope fingerprints.
    if dedicated:
        effective["dedicatedFunctions"] = dict(sorted(dedicated.items()))
    if description := scope.get("description", "").strip():
        effective["guidance"] = {
            "text": description,
            "scope": scope["apiName"],
            "scopeVersion": scope["version"],
        }
    return effective, digest, set(scope["operations"])


def visible_documents(
    documents: dict[str, dict[str, Any]], scope: dict[str, Any] | None
) -> dict[str, dict[str, Any]]:
    if scope is None:
        return deepcopy(documents)
    result = {}
    interfaces = None
    value_types = {d["apiName"]: d for d in documents.values() if d["kind"] == "valueType"}
    for rid, document in documents.items():
        kind, name = document["kind"], document["apiName"]
        if kind == "functionSignature":
            from server.kernel.functions.function_definitions import function_visible

            if function_visible(document, scope):
                result[rid] = deepcopy(document)
        elif kind == "actionType":
            from server.kernel.actions.action_definitions import action_visible

            if action_visible(document, scope):
                result[rid] = deepcopy(document)
        elif kind == "objectType" and name in scope["objectTypes"]:
            doc = deepcopy(document)
            fields = scope["properties"].get(name, [])
            doc["properties"] = [p for p in doc["properties"] if p["apiName"] in fields]
            for prop in doc["properties"]:
                if labels := property_value_labels(prop, value_types):
                    prop["valueLabels"] = labels
                prop.update(sharedPropertyType=None, valueType=None)
                config = prop.get("derived")
                if config and (
                    config["function"] not in scope["functionSignatures"]
                    or any(
                        b["property"] not in fields
                        for b in config["inputs"].values()
                        if "property" in b
                    )
                ):
                    prop.pop("derived")
            if doc["titleProperty"] not in fields:
                doc["titleProperty"] = None
            doc["implements"] = []
            result[rid] = doc
        elif kind == "interfaceType" and name in scope["interfaceTypes"]:
            if interfaces is None:
                interfaces = InterfaceIndex(documents)
            plan = plan_interface_read(interfaces, name, scope)
            result[rid] = scoped_interface_definition(plan, scope)
        elif (
            kind == "linkType"
            and name in scope["linkTypes"]
            and (
                not (backing := document.get("objectBacking"))
                or backing["objectType"] in scope["objectTypes"]
            )
            and {
                document["source"],
                document["target"],
            }
            <= set(scope["objectTypes"])
        ):
            result[rid] = deepcopy(document)
    return result
