"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from server.kernel.ontology.yaml_codec import dumps, loads
from server.kernel.storage.normalization import normalize
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.ontology.test_yaml import package


def shared_code():
    return {
        **common("sharedPropertyType", "CommonBusinessCode"),
        "displayName": "共享业务标识",
        "dataType": {"base": "string", "array": False},
        "visibility": "normal",
        "valueType": None,
    }


def attach(prop, shared):
    return {
        **prop,
        **{name: shared[name] for name in ("displayName", "description", "dataType", "visibility")},
        "sharedPropertyType": shared["apiName"],
    }


def code(obj):
    return next(prop for prop in obj["properties"] if prop["apiName"] == "code")


def submit_draft(profile, base, operations):
    return success(
        profile.req(
            "POST",
            "/changesets",
            json={"summary": "共享属性候选", "base_version": base, "operations": operations},
        ),
        201,
    )


def reject_validation(profile, cs, rule):
    invalid = error(
        profile.req(
            "POST",
            f"/changesets/{cs['id']}/validate",
            json={"base_version": cs["base_version"], "revision": cs["revision"]},
        ),
        422,
        "VALIDATION_FAILED",
    )
    return next(
        entry["findings"]
        for entry in invalid["details"][0]["ledger"]
        if entry["id"] == rule and entry["status"] == "failed"
    )


def test_http_shared_property_adoption_updates_effective_types_after_merge(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    load_assets(store)
    definitions, bindings = library_bindings()
    shared = shared_code()
    scope = consumer_scope(definitions)
    profile.publish(draft([*definitions, *bindings, scope, shared]))

    def read_type(name):
        return success(profile.req("GET", "/metadata/object-types/" + name))

    names = ("LibraryBranch", "BookItem")
    initial = {name: read_type(name) for name in names}
    adopted = deepcopy(initial)
    for obj in adopted.values():
        current = code(obj)
        current.update(attach(current, shared))
    adoption = submit_draft(profile, 1, [replace_op(obj) for obj in adopted.values()])
    assert all(code(read_type(name))["sharedPropertyType"] is None for name in names)
    proposal, report = profile.approve(adoption)
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 1, "digest": report["digest"]},
        )
    )
    for name in names:
        actual, original = code(read_type(name)), code(initial[name])
        assert (actual["rid"], actual["apiName"], actual["required"]) == (
            original["rid"],
            original["apiName"],
            original["required"],
        )
        assert actual["sharedPropertyType"] == shared["apiName"] and actual["version"] == 2

    # Structural changes reach the same source gates as an ordinary attribute change.
    incompatible = {**shared, "dataType": {"base": "timestamp", "array": False}}
    bad = submit_draft(profile, 2, [replace_op(incompatible)])
    assert reject_validation(profile, bad, "MAPPING_TYPE_COMPATIBLE")
    revised = {**shared, "displayName": "跨域业务标识", "description": "已审阅的共享业务说明"}
    edit = submit_draft(profile, 2, [replace_op(revised)])
    proposal, report = profile.approve(edit)
    assert report["impactScope"]["directResourceRids"] == [shared["rid"]]
    assert {obj["rid"] for obj in adopted.values()} <= set(report["impactScope"]["resourceRids"])
    assert {d["resourceRid"] for d in report["diff"] if d["path"].endswith("/description")} >= {
        shared["rid"],
        *(obj["rid"] for obj in adopted.values()),
    }
    assert report["bindingChecks"] == []
    assert code(read_type("LibraryBranch"))["displayName"] == shared["displayName"]
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 2, "digest": report["digest"]},
        )
    )
    shared_path = f"/metadata/resources/{shared['rid']}"
    assert success(profile.req("GET", shared_path))["version"] == 2
    assert (
        success(profile.req("GET", shared_path, params={"version": 1}))["displayName"]
        == shared["displayName"]
    )
    for name, key in (("LibraryBranch", "BR-A"), ("BookItem", "BK-001")):
        actual = code(read_type(name))
        assert (actual["displayName"], actual["version"]) == ("跨域业务标识", 3)
        assert success(profile.req("GET", f"/objects/{name}/{key}"))["properties"]["code"] == key
    credential = success(
        profile.req(
            "POST",
            "/tokens",
            json={"role": "consumer", "scopeRid": scope["rid"], "operations": ["metadata:read"]},
        ),
        201,
    )
    visible = success(consume(profile, credential, "GET", "/metadata/object-types/LibraryBranch"))
    assert code(visible)["displayName"] == revised["displayName"]
    assert code(visible)["sharedPropertyType"] is None
    error(consume(profile, credential, "GET", shared_path), 404, "RESOURCE_NOT_FOUND")


def test_http_shared_property_yaml_round_trip_and_deliberate_detach(live):
    profile = live.archive()
    shared = shared_code()
    obj = object_doc("ReusableRecord")
    obj["properties"][1] = attach(obj["properties"][1], shared)
    source_payload = package([obj, shared])
    for_invalid = deepcopy(source_payload)
    prop = for_invalid["ontology"]["objectTypes"][0]["properties"][1]
    prop["description"] = "试图用本地字段覆盖共享说明"
    body = {"base_version": 0, "yaml": dumps(for_invalid)}
    preview = success(profile.req("POST", "/imports/preview", json=body))
    assert preview["persisted"] is False and not preview["validation"]["valid"]
    assert any(
        rule["id"] == "SPT_COMPATIBLE" and rule["status"] == "failed"
        for rule in preview["validation"]["ledger"]
    )

    def import_and_publish(target, text):
        imported = success(
            target.req("POST", "/imports", json={"base_version": 0, "yaml": text}), 201
        )
        cs = imported["changeSet"]
        proposal, report = target.approve(cs)
        success(
            target.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 0, "digest": report["digest"]},
            )
        )

    import_and_publish(profile, dumps(source_payload))
    first = success(profile.req("GET", "/exports"))
    assert loads(first["yaml"])["ontology"]["sharedPropertyTypes"] == [normalize(shared)]
    copy = live.archive("copy")
    import_and_publish(copy, first["yaml"])
    second = success(copy.req("GET", "/exports"))
    assert second["manifest"]["resourceHashes"] == first["manifest"]["resourceHashes"]

    delete = {
        **replace_op(shared),
        "op": "deleteResource",
    }
    del delete["value"]
    blocked = submit_draft(profile, 1, [delete])
    assert reject_validation(profile, blocked, "REFERENCE_RESOLVE")[0]["path"].endswith(
        "/sharedPropertyType"
    )
    saved = success(profile.req("GET", "/metadata/object-types/ReusableRecord"))
    local = deepcopy(saved)
    local["properties"][1]["sharedPropertyType"] = None
    detached = submit_draft(profile, 1, [replace_op(local), delete])
    proposal, report = profile.approve(detached)
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 1, "digest": report["digest"]},
        )
    )
    final = success(profile.req("GET", "/metadata/object-types/ReusableRecord"))
    assert final["properties"][1] == {
        **saved["properties"][1],
        "version": 2,
        "sharedPropertyType": None,
    }
    error(profile.req("GET", f"/metadata/resources/{shared['rid']}"), 404, "RESOURCE_NOT_FOUND")
