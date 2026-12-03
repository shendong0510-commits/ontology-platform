"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.objects.object_edits import ObjectEditService
from server.kernel.ontology.package import migration_projection, validate_package
from server.kernel.ontology.yaml_codec import loads
from server.kernel.storage.normalization import fingerprint
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.ontology.test_shared_properties import attach, code, reject_validation, shared_code


def value_type(name, base, constraints):
    return {
        **common("valueType", name),
        "baseType": base,
        "valueVersion": "1.0.0",
        "constraints": constraints,
    }


def pin(value, version=None):
    return {"apiName": value["apiName"], "version": version or value["valueVersion"]}


def replace_draft(profile, base, *documents):
    return success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "summary": "精确值类型候选",
                "base_version": base,
                "operations": [replace_op(document) for document in documents],
            },
        ),
        201,
    )


def merge(profile, proposal, report):
    return profile.req(
        "POST",
        f"/proposals/{proposal['id']}/merge",
        role="reviewer",
        json={"base_version": report["base_version"], "digest": report["digest"]},
    )


def read_resource(profile, document):
    return success(profile.req("GET", f"/metadata/resources/{document['rid']}"))


def test_http_exact_value_versions_use_current_sources_and_edited_values(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    load_assets(store)
    resources, bindings = library_bindings()
    original = value_type("BusinessIdentifier", "string", {"pattern": r"^[A-Z]+-?[A-Z0-9]{1,5}$"})
    amount = value_type("Measurement", "double", {"minimum": 1.0})
    branch, book = [
        next(doc for doc in resources if doc["apiName"] == n) for n in ("LibraryBranch", "BookItem")
    ]
    with_pin = pin(original)
    for obj in (branch, book):
        code(obj)["valueType"] = with_pin
    book["editsEnabled"] = True
    scope = consumer_scope(resources)
    profile.publish(draft([*resources, *bindings, scope, original, amount]))

    branch_path, book_path = "/objects/LibraryBranch/BR-A", "/objects/BookItem/BK-001"
    authority = f"/metadata/resources/{original['rid']}"
    assert success(profile.req("GET", branch_path))["properties"]["code"] == "BR-A"

    rejected = replace_draft(profile, 1, {**original, "constraints": {"pattern": r"^BK-[0-9]{3}$"}})
    assert reject_validation(profile, rejected, "VALUE_VERSION_VALID")[0]["path"] == "/constraints"
    unknown = deepcopy(branch)
    code(unknown)["valueType"] = pin(original, "99.0.0")
    rejected = replace_draft(profile, 1, unknown)
    assert reject_validation(profile, rejected, "VALUE_VERSION_VALID")[0]["path"].endswith(
        "/valueType"
    )

    strict = {**original, "valueVersion": "2.0.0", "constraints": {"pattern": r"^BK-[0-9]{3}$"}}
    decimal_metadata = {**amount, "constraints": {"minimum": 1}, "description": "计量下限保持 1"}
    staged = replace_draft(profile, 1, strict, decimal_metadata)
    proposal, report = profile.approve(staged)
    assert report["bindingChecks"] == []
    success(merge(profile, proposal, report))
    assert read_resource(profile, decimal_metadata)["constraints"] == {"minimum": 1}
    assert code(read_resource(profile, book))["valueType"] == with_pin
    assert success(profile.req("GET", branch_path))["properties"]["code"] == "BR-A"
    published = success(profile.req("GET", authority))
    assert published["valueVersion"] == "2.0.0"
    assert published["releases"][0]["constraints"] == original["constraints"]

    changed_branch = read_resource(profile, branch)
    code(changed_branch)["valueType"] = pin(strict)
    rejected = replace_draft(profile, 2, changed_branch)
    findings = reject_validation(profile, rejected, "VALUE_CONSTRAINT_VIOLATION")
    assert any(
        "BusinessIdentifier@2.0.0" in item["message"] and item["path"].endswith("/code")
        for item in findings
    )

    editor = ObjectEditService(store)
    actor = AuthContext(profile.operator)

    def edit(value):
        editor.apply_patches(
            actor,
            [patch(editor, actor, "BookItem", "BK-001", {"code": value})],
            idempotency_key=f"code-{value}",
        )

    edit("ALT-7")
    current = read_resource(profile, book)
    code(current)["valueType"] = pin(strict)
    rejected = replace_draft(profile, 2, current)
    assert reject_validation(profile, rejected, "VALUE_EDIT_CONTRACT")[0]["path"].endswith(
        "/valueType"
    )
    edit("BK-007")
    staged = replace_draft(profile, 2, current)
    proposal, report = profile.approve(staged)
    edit("ALT-9")
    error(merge(profile, proposal, report), 409, "APPROVAL_STALE")
    assert code(read_resource(profile, book))["valueType"] == with_pin
    edit("BK-009")
    staged = replace_draft(profile, 2, current)
    success(merge(profile, *profile.approve(staged)))

    with pytest.raises(DomainError) as caught:
        edit("ALT-8")
    assert caught.value.code == "OBJECT_EDIT_VALUE_INVALID"
    assert success(profile.req("GET", book_path))["properties"]["code"] == "BK-009"
    assert code(read_resource(profile, book))["valueType"] == pin(strict)
    credential = success(
        profile.req(
            "POST",
            "/tokens",
            json={"role": "consumer", "scopeRid": scope["rid"], "operations": ["metadata:read"]},
        ),
        201,
    )
    assert (
        code(success(consume(profile, credential, "GET", "/metadata/object-types/BookItem")))[
            "valueType"
        ]
        is None
    )
    error(consume(profile, credential, "GET", authority), 404, "RESOURCE_NOT_FOUND")


def test_http_value_versions_compose_with_shared_properties_and_yaml(live):
    profile = live.archive()
    shared = shared_code()
    initial = value_type(
        "OrderLabel", "string", {"minLength": 1, "allowedValues": ["LN-1", "LN-2"]}
    )
    next_release = {**initial, "valueVersion": "2.0.0", "constraints": {"maxLength": 4}}
    one, two, retained = [object_doc(name) for name in ("Receiving", "Dispatch", "RetainedModel")]
    for obj in (one, two):
        obj["properties"][1] = attach(obj["properties"][1], shared)
    one["properties"][1]["valueType"] = pin(initial)
    retained["properties"][1]["valueType"] = pin(initial)
    profile.publish(draft([one, two, retained, shared, initial]))
    assert read_resource(profile, one)["properties"][1]["valueType"] == pin(initial)
    assert read_resource(profile, two)["properties"][1]["valueType"] is None
    success(merge(profile, *profile.approve(replace_draft(profile, 1, next_release))))

    wrong = {**shared, "valueType": pin(next_release)}
    rejected = replace_draft(profile, 2, wrong)
    conflicts = reject_validation(profile, rejected, "SPT_COMPATIBLE")
    assert conflicts[0]["resourceRid"] == one["rid"] and conflicts[0]["path"].endswith("/valueType")
    first_shared = {**shared, "valueType": pin(initial)}
    success(merge(profile, *profile.approve(replace_draft(profile, 2, first_shared))))
    assert read_resource(profile, two)["properties"][1]["valueType"] == pin(initial)

    second_shared = {**first_shared, "version": 2, "valueType": pin(next_release)}
    staged = replace_draft(profile, 3, second_shared)
    proposal, report = profile.approve(staged)
    assert report["impactScope"]["directResourceRids"] == [shared["rid"]]
    assert {item["resourceRid"] for item in report["diff"]} >= {
        shared["rid"],
        one["rid"],
        two["rid"],
    }
    success(merge(profile, proposal, report))
    for obj in (one, two):
        assert read_resource(profile, obj)["properties"][1]["valueType"] == pin(next_release)

    def export(target, **params):
        result = success(target.req("GET", "/exports", params=params))
        payload, documents = validate_package(loads(result["yaml"]))
        assert result["manifest"]["resourceHashes"] == {
            doc["rid"]: fingerprint(doc) for doc in documents
        }
        return result["yaml"], payload, documents

    _, historical, _ = export(profile, version=1)
    assert historical["ontology"]["valueTypes"][0]["valueVersion"] == "1.0.0"
    assert historical["contracts"]["valueTypes"] == []
    yaml, original, original_docs = export(profile)
    assert original["contracts"]["valueTypes"][0]["valueVersion"] == "1.0.0"
    copied = live.archive("copy")
    body = {"base_version": 0, "yaml": yaml}
    assert success(copied.req("POST", "/imports/preview", json=body))["validation"]["valid"]
    imported = success(copied.req("POST", "/imports", json=body), 201)["changeSet"]
    success(merge(copied, *copied.approve(imported)))
    _, after, copied_docs = export(copied)
    assert original["contracts"] == after["contracts"]
    assert migration_projection(original_docs) == migration_projection(copied_docs)
    assert read_resource(copied, retained)["properties"][1]["valueType"] == pin(initial)
