"""验证HTTP 接口在临时档案中的行为。"""

from tests.fixtures.bindings import consumer_scope, library_bindings, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, link_doc, object_doc, property_doc
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_requests import action_definition
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.functions.test_expression_functions import quantity_function
from tests.rest.in_process import profile_host
from tests.rest.objects.test_interface_queries import interface
from tests.rest.ontology.test_shared_properties import shared_code
from tests.rest.ontology.test_value_types import value_type


def test_cleanup_suggestions_stage_and_review(tmp_path):
    live = {**object_doc("CurrentRecord"), "status": "active"}
    retired = {**object_doc("RetiredRecord"), "status": "deprecated"}
    definitions, bindings = library_bindings()
    obj = {**definitions[0], "status": "deprecated"}
    binding = {**bindings[0], "enabled": False}
    scope = {**consumer_scope([obj]), "status": "deprecated"}
    signature = {
        **common("functionSignature", "UnimplementedCheck"),
        "status": "deprecated",
        "signatureVersion": "1.0.0",
        "parameters": [],
        "returns": {"base": "boolean", "array": False},
        "implementationState": "registeredOnly",
    }
    value = {**value_type("LegacyCode", "string", {}), "status": "deprecated"}
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        profile.publish(draft([live, retired, obj, binding, scope, signature, value]))
        consumer = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "consumer",
                    "scopeRid": scope["rid"],
                    "operations": ["metadata:read"],
                },
            ),
            201,
        )
        query, stage = "/cleanup/suggestions", "/cleanup/stage"
        result = profile.req("GET", query)
        items = {i["rid"]: i for i in success(result)["items"]}
        base = result.json()["readContext"]["ontologyVersion"]
        assert items[retired["rid"]]["suggestedAction"] == "delete"
        assert items[live["rid"]]["suggestedAction"] == "deprecate"
        assert [r["code"] for r in items[binding["rid"]]["reasons"]] == ["disabledBinding"]
        assert set(items) == {d["rid"] for d in (retired, live, binding)}
        retained = success(profile.req("GET", query, params={"includeRetained": "true"}))
        kept = {i["rid"]: i for i in retained["items"] if i["suggestedAction"] == "keep"}
        assert set(kept) == {d["rid"] for d in (obj, scope, signature, value)}
        assert all(i["impact"]["retainReasons"] for i in kept.values())
        assert set(kept[obj["rid"]]["impact"]["definitionUserRids"]) == {
            binding["rid"],
            scope["rid"],
        }
        for resource in (scope, signature, value):
            assert kept[resource["rid"]]["impact"]["definitionUserCount"] == 0
        for reason, rid in (
            ("disabledBinding", binding["rid"]),
            ("noRunnableVersion", signature["rid"]),
        ):
            assert [
                i["rid"]
                for i in success(
                    profile.req(
                        "GET",
                        query,
                        params={
                            "reason": reason,
                            "includeRetained": "true",
                        },
                    )
                )["items"]
            ] == [rid]
        error(consume(profile, consumer, "GET", query), 403, "OPERATION_FORBIDDEN")
        selected = {
            "base_version": base,
            "items": [
                {"rid": retired["rid"], "action": "delete"},
                {"rid": live["rid"], "action": "deprecate"},
            ],
        }
        error(consume(profile, consumer, "POST", stage, json=selected), 403, "OPERATION_FORBIDDEN")
        propose_only = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "operator",
                    "operations": ["models:propose"],
                },
            ),
            201,
        )
        error(
            consume(profile, propose_only, "POST", stage, json=selected), 403, "OPERATION_FORBIDDEN"
        )
        previous = success(profile.req("GET", "/changesets"))["total"]
        invalid = {
            **selected,
            "items": [selected["items"][0], {"rid": live["rid"], "action": "delete"}],
        }
        error(profile.req("POST", stage, json=invalid), 409, "CLEANUP_SELECTION_INVALID")
        retained_selection = {**selected, "items": [{"rid": obj["rid"], "action": "delete"}]}
        error(profile.req("POST", stage, json=retained_selection), 409, "CLEANUP_SELECTION_INVALID")
        assert success(profile.req("GET", "/changesets"))["total"] == previous
        key = {"Idempotency-Key": "selected-cleanup"}
        cs = success(profile.req("POST", stage, json=selected, headers=key), 201)
        assert (
            success(profile.req("POST", stage, json=selected, headers=key), 201)["id"] == cs["id"]
        )
        assert [op["op"] for op in cs["operations"]] == ["deleteResource", "replaceResource"]
        assert cs["state"] == "draft"
        resource = "/metadata/resources/"
        assert success(profile.req("GET", resource + live["rid"]))["status"] == "active"
        assert success(profile.req("GET", resource + retired["rid"]))["status"] == "deprecated"
        proposal, report = profile.approve(cs)
        success(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": base, "digest": report["digest"]},
            )
        )
        error(profile.req("GET", resource + retired["rid"]), 404, "RESOURCE_NOT_FOUND")
        assert success(profile.req("GET", resource + live["rid"]))["status"] == "deprecated"
        error(profile.req("POST", stage, json=selected), 409, "CHANGESET_STALE")


def test_cleanup_distinguishes_reusable_definitions_from_direct_entry_points(tmp_path):
    value = value_type("SpareCode", "string", {})
    shared = shared_code()
    contract = interface("SpareInterface", [])
    definitions, bindings = library_bindings()
    branch, book, order = definitions[:3]
    binding = bindings[0]
    action_target = typed_catalog()[0]
    action = {**action_definition(), "status": "active"}
    function = {**quantity_function(), "status": "active"}
    scope = consumer_scope([book])
    linked = object_doc("TreeNode")
    link = link_doc("NodeHierarchy", "TreeNode", "TreeNode", "parent", "children")
    group = {
        **common("typeGroup", "EmptyGroup"),
        "members": [],
        "color": "#456789",
        "displayOrder": 0,
    }
    computed = object_doc("ComputedRecord")
    string = {"base": "string", "array": False}
    identity = {
        **common("functionSignature", "CopyLabel"),
        "signatureVersion": "1.0.0",
        "parameters": [
            {
                "apiName": "record",
                "dataType": {"base": "objectRef", "objectType": "ComputedRecord", "array": False},
                "required": True,
            },
            {"apiName": "label", "dataType": string, "required": True},
        ],
        "returns": string,
        "implementationState": "expression",
        "implementationVersion": "1.0.0",
        "expression": {"op": "parameter", "name": "label"},
    }
    computed["properties"].append(
        {
            **property_doc("copiedName", "ComputedRecord"),
            "derived": {
                "function": "CopyLabel",
                "implementationVersion": "1.0.0",
                "inputs": {"record": {"object": True}, "label": {"property": "name"}},
            },
        }
    )
    placeholder = {
        **common("functionSignature", "PendingCheck"),
        "signatureVersion": "1.0.0",
        "parameters": [],
        "returns": string,
        "implementationState": "registeredOnly",
    }
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        profile.publish(
            draft(
                [
                    value,
                    shared,
                    contract,
                    branch,
                    binding,
                    book,
                    scope,
                    order,
                    function,
                    action_target,
                    action,
                    linked,
                    link,
                    group,
                    computed,
                    identity,
                    placeholder,
                ]
            )
        )
        query = "/cleanup/suggestions"
        result = profile.req("GET", query, params={"includeRetained": "true"})
        items = success(result)["items"]
        assert {i["rid"]: [r["code"] for r in i["reasons"]] for i in items} == {
            value["rid"]: ["noDefinitionUsers"],
            shared["rid"]: ["noDefinitionUsers"],
            contract["rid"]: ["noDefinitionUsers"],
            placeholder["rid"]: ["noRunnableVersion"],
        }
        assert all(i["suggestedAction"] == "deprecate" for i in items)
        error(
            profile.req(
                "POST",
                "/cleanup/stage",
                json={
                    "base_version": result.json()["readContext"]["ontologyVersion"],
                    "items": [{"rid": action["rid"], "action": "deprecate"}],
                },
            ),
            409,
            "CLEANUP_SELECTION_INVALID",
        )
