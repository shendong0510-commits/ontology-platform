"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from server.kernel import AuthContext
from server.kernel.objects.object_edits import ObjectEditService
from server.kernel.ontology.package import migration_projection, validate_package
from server.kernel.ontology.yaml_codec import loads
from tests.fixtures.bindings import consumer_scope, library_bindings, object_map
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import (
    AS_OF,
    NOTICE,
    common,
    draft,
    object_doc,
    property_doc,
    replace_op,
)
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.ontology.test_shared_properties import (
    attach,
    reject_validation,
    shared_code,
    submit_draft,
)
from tests.rest.ontology.test_value_types import merge


def slot(name, *, required=True):
    return {
        "apiName": name,
        "displayName": {"caption": "名称", "tag": "标记"}.get(name, name),
        "dataType": {"base": "string", "array": False},
        "required": required,
    }


def interface(name, props, *, parents=(), links=()):
    return {
        **common("interfaceType", name),
        "properties": list(props),
        "extends": list(parents),
        "linkConstraints": list(links),
        "actionConstraints": [],
    }


def implements(name, properties, links=None):
    return {"interfaceType": name, "propertyMapping": properties, "linkMapping": links}


def test_http_interface_governance_and_yaml(live):
    profile = live.archive()
    resources, _ = library_bindings()
    branch = next(doc for doc in resources if doc["apiName"] == "LibraryBranch")
    purchase = next(doc for doc in resources if doc["apiName"] == "LoanRecord")
    shared = shared_code()
    parent = {
        **interface("NamedSubject", [attach(slot("caption"), shared)]),
        "status": "active",
    }
    child = interface(
        "OrderSubject",
        [],
        parents=["NamedSubject"],
        links=[
            {
                "apiName": "branchRef",
                "displayName": "分馆",
                "required": True,
                "targetKind": "interfaceType",
                "target": "NamedSubject",
                "cardinality": "ONE",
            }
        ],
    )
    branch["implements"] = [implements("NamedSubject", {})]
    purchase["implements"] = [
        implements("OrderSubject", {"caption": "name"}, {"branchRef": "loans"})
    ]
    body = draft([*resources, shared, parent, child])
    rejected = success(profile.req("POST", "/changesets", json=body), 201)
    assert {
        problem["path"] for problem in reject_validation(profile, rejected, "INTERFACE_COMPATIBLE")
    } >= {
        "/implements/NamedSubject/propertyMapping/caption",
        "/implements/OrderSubject/linkMapping/branchRef",
    }
    error(profile.req("GET", "/metadata/interfaces/NamedSubject"), 404, "RESOURCE_NOT_FOUND")

    branch["implements"][0]["propertyMapping"]["caption"] = "name"
    purchase["implements"][0]["linkMapping"]["branchRef"] = "branch"
    corrected = success(
        profile.req(
            "PUT",
            f"/changesets/{rejected['id']}",
            json={**draft([*resources, shared, parent, child]), "revision": rejected["revision"]},
        )
    )
    success(merge(profile, *profile.approve(corrected)))
    detail = success(profile.req("GET", "/metadata/interfaces/NamedSubject"))
    assert detail["properties"][0]["sharedPropertyType"] == shared["apiName"]
    assert {member["apiName"] for member in detail["implementations"]} == {
        "LibraryBranch",
        "LoanRecord",
    }
    ordered = success(profile.req("GET", "/metadata/interfaces/OrderSubject"))
    assert ordered["definition"]["properties"] == []
    assert ordered["properties"][0]["apiName"] == "caption"
    (actual,) = ordered["implementations"]
    assert actual["linkMapping"]["branchRef"]["side"] == "targetToSource"
    assert actual["linkMapping"]["branchRef"]["target"] == "LibraryBranch"

    added = deepcopy(detail["definition"])
    added["properties"][0]["required"] = False
    blocked = submit_draft(profile, 1, [replace_op(added)])
    assert (
        reject_validation(profile, blocked, "ACTIVE_BREAKING")[0]["path"] == "/properties/caption"
    )

    renamed = {**shared, "displayName": "正式标识"}
    candidate = submit_draft(profile, 1, [replace_op(renamed)])
    proposal, report = profile.approve(candidate)
    assert set(report["impactScope"]["resourceRids"]) >= {
        shared["rid"],
        parent["rid"],
        child["rid"],
        branch["rid"],
        purchase["rid"],
    }
    assert report["bindingChecks"] == []
    success(merge(profile, proposal, report))
    old = success(profile.req("GET", f"/metadata/resources/{parent['rid']}?version=1"))
    new = success(profile.req("GET", f"/metadata/resources/{parent['rid']}"))
    assert old["properties"][0]["displayName"] == shared["displayName"]
    assert new["version"] == 2 and new["properties"][0]["displayName"] == renamed["displayName"]

    exported = success(profile.req("GET", "/exports"))
    _, original = validate_package(loads(exported["yaml"]))
    copy = live.archive("copy")
    imported = success(
        copy.req("POST", "/imports", json={"base_version": 0, "yaml": exported["yaml"]}), 201
    )["changeSet"]
    success(merge(copy, *copy.approve(imported)))
    _, after = validate_package(loads(success(copy.req("GET", "/exports"))["yaml"]))
    assert migration_projection(after) == migration_projection(original)


def prepare_results(profile, store):
    text = object_doc("TextEntry")
    text["properties"].append(property_doc("code", "TextEntry"))
    number = {**object_doc("IntegerEntry", title="label"), "editsEnabled": True}
    number["properties"][0]["dataType"]["base"] = "integer"
    parent = interface("NamedRecord", [slot("caption"), slot("tag", required=False)])
    child = interface("NumberRecord", [], parents=["NamedRecord"])
    text["implements"] = [implements("NamedRecord", {"caption": "name", "tag": "code"})]
    number["implements"] = [implements("NumberRecord", {"caption": "label"})]
    text_map = object_map("TextEntry", "text_entries", {"id": "id", "name": "name", "code": "code"})
    int_map = object_map(
        "IntegerEntry", "int_entries", {"id": "id", "label": "label"}, title="label"
    )

    def table(key, definition, rows):
        return {
            "assetId": key,
            "displayName": definition["displayName"],
            "description": NOTICE,
            "schemaVersion": 1,
            "dataVersion": 1,
            "updatedAt": AS_OF,
            "columns": [
                {"name": p["apiName"], "dataType": p["dataType"], "nullable": False}
                for p in definition["properties"]
            ],
            "rows": rows,
        }

    load_assets(
        store,
        {
            "formatVersion": "1.0",
            "catalogId": "interface-fixture",
            "notice": NOTICE,
            "asOf": AS_OF,
            "tables": [
                table("int_entries", number, [{"id": 1, "label": "before"}]),
                table(
                    "text_entries",
                    text,
                    [
                        {"id": "1", "name": "same", "code": "secret"},
                        {"id": "2", "name": "other", "code": "another"},
                    ],
                ),
            ],
        },
    )
    scope = consumer_scope([text, number])
    scope["properties"]["TextEntry"].remove("code")
    scope["interfaceTypes"] = ["NamedRecord"]
    profile.publish(draft([text, number, parent, child, text_map, int_map, scope]))
    return scope, text, number, parent


def test_http_interface_query_effective_view_and_scope(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    scope, _, _, parent = prepare_results(profile, store)
    editor = ObjectEditService(store)
    actor = AuthContext(profile.operator)
    search = "/interfaces/NamedRecord/search"
    data = {
        "filter": {"property": "caption", "op": "eq", "value": "same"},
        "sort": [{"property": "caption", "direction": "asc"}],
        "pageSize": 1,
    }
    before = success(profile.req("POST", search, json=data))
    assert before["total"] == 1
    editor.apply_patches(
        actor,
        [patch(editor, actor, "IntegerEntry", 1, {"label": "same"})],
        idempotency_key="named-record-label",
    )
    first = success(profile.req("POST", search, json=data))
    second = success(profile.req("POST", search, json={**data, "cursor": first["nextCursor"]}))
    assert first["total"] == second["total"] == 2 and second["nextCursor"] is None
    (left,), (right,) = first["items"], second["items"]
    assert (left["objectType"], left["primaryKey"]) == ("IntegerEntry", 1)
    assert (right["objectType"], right["primaryKey"]) == ("TextEntry", "1")
    assert left["properties"] == {"caption": "same", "tag": None}
    assert right["properties"] == {"caption": "same", "tag": "secret"}
    assert "type=TextEntry&pk=1" in right["objectRef"]["href"]
    assert success(profile.req("GET", "/objects/IntegerEntry/1"))["properties"]["label"] == "same"

    grant = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "scopeRid": scope["rid"],
                "operations": ["metadata:read", "instances:read"],
            },
        ),
        201,
    )
    metadata = success(consume(profile, grant, "GET", "/metadata/interfaces/NamedRecord"))
    assert [item["apiName"] for item in metadata["properties"]] == ["caption"]
    assert len(metadata["implementations"]) == 2
    assert "propertyMapping" not in metadata["implementations"][0]
    resource = f"/metadata/resources/{parent['rid']}"
    assert success(consume(profile, grant, "GET", resource)) == metadata["definition"]
    error(
        consume(profile, grant, "POST", "/interfaces/NumberRecord/search", json={}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    error(
        consume(profile, grant, "POST", search, json={"select": ["tag"]}),
        422,
        "QUERY_SELECT_FIELDS",
    )
    observed = success(consume(profile, grant, "POST", search, json=data))
    assert observed["total"] == 2 and observed["items"][0]["properties"] == {"caption": "same"}
    changed = {**data, "filter": {"property": "tag", "op": "eq", "value": "secret"}}
    hidden_filter = success(consume(profile, grant, "POST", search, json=changed))
    assert hidden_filter["total"] == 1 and hidden_filter["items"][0]["properties"] == {
        "caption": "same"
    }

    narrower = deepcopy(scope)
    narrower["objectTypes"] = ["TextEntry"]
    narrower["properties"].pop("IntegerEntry")
    profile.publish(
        {
            "base_version": 1,
            "summary": "缩小接口实际类型范围",
            "operations": [replace_op(narrower)],
        }
    )
    error(
        consume(profile, grant, "POST", search, json={**data, "cursor": observed["nextCursor"]}),
        409,
        "CURSOR_STALE",
    )
    change_source(store, "int_entries", "drop-column", column="label")
    assert success(consume(profile, grant, "POST", search, json=data))["total"] == 1
    error(profile.req("POST", search, json=data), 409, "BINDING_STALE")
