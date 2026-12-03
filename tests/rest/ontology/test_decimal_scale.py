"""Exercise exact decimal scale at definition, write, and source boundaries."""

from decimal import Decimal

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.objects.object_edits import ObjectEditService
from server.kernel.ontology.value_types import ValueContractError, compile_contract
from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.mcp_integration.test_protocol import issue
from tests.mcp_integration.test_security import initialize_raw
from tests.rest.actions.test_action_execution import command
from tests.rest.actions.test_action_requests import action_definition
from tests.rest.binding.test_binding_workflows import recheck
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.ontology.test_value_types import merge, pin, read_resource, value_type


@pytest.mark.parametrize("bad", [-1, 19, 1.0, True, "2", None])
def test_max_scale_requires_an_integer_between_zero_and_eighteen(bad):
    with pytest.raises(ValueContractError) as bad_scale:
        compile_contract(
            "MeasuredQuantity", value_type("MeasuredQuantity", "decimal", {"maxScale": bad})
        )
    assert bad_scale.value.field == "/constraints/maxScale"


def test_max_scale_uses_significant_decimal_places_without_rounding():
    for base in ("boolean", "string", "integer", "double", "timestamp", "date"):
        with pytest.raises(ValueContractError) as unsupported:
            compile_contract(
                "MeasuredQuantity", value_type("MeasuredQuantity", base, {"maxScale": 0})
            )
        assert unsupported.value.field == "/constraints/maxScale"

    def check(scale, allowed, refused):
        contract = compile_contract(
            "MeasuredQuantity",
            value_type(
                "MeasuredQuantity",
                "decimal",
                {
                    "maxScale": scale,
                },
            ),
        )
        for exact in allowed:
            contract.check(Decimal(exact))
        for exact in refused:
            with pytest.raises(ValueContractError, match="MeasuredQuantity@1.0.0"):
                contract.check(Decimal(exact))

    check(0, ["1.000", "120e-1", "-0e-999999999"], ["10.010", "987e-1"])
    check(1, ["1.500", "-2.100", "20e-2"], ["1.0500", "-0.0100"])
    check(18, ["123456789012345678901234567890.1234567890123456780"], ["1e-19"])


def test_max_scale_for_actions_edits_sources_indexes_and_metadata(tmp_path):
    obj, binding, catalog = typed_catalog()
    obj["editsEnabled"] = True
    binding["readMode"] = "materialized"
    quantity = value_type("MeasuredQuantity", "decimal", {"minimum": "0", "maxScale": 2})
    for prop in obj["properties"]:
        if prop["apiName"] in {"amount", "numbers"}:
            prop["valueType"] = pin(quantity)
    action = action_definition()
    action["parameters"][1].update(
        dataType={"base": "decimal", "array": False},
        defaultValue={"literal": "1.500"},
        validation={"maxScale": 3},
    )
    action["rules"][0]["set"] = {"amount": {"parameter": "quantity"}}
    action["submissionCriteria"]["all"][0]["right"]["literal"] = "10"
    scope = consumer_scope([obj])
    scope["actionTypes"] = [action["apiName"]]

    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([obj, binding, quantity, action, scope]))
        model_path = "/read-models/SampleRecord"
        built = success(profile.req("POST", model_path + "/build", json={}))
        object_path = "/objects/SampleRecord/1"
        action_path = "/actions/AdjustUnits"
        ref = {"objectType": "SampleRecord", "primaryKey": 1}

        def preview(value):
            return profile.req(
                "POST",
                action_path + "/preview",
                json={
                    "parameters": {"item": ref, "quantity": value},
                },
            )

        error(preview("1.2345"), 422, "ACTION_PARAMETER_INVALID")
        error(preview("1.234"), 422, "ACTION_VALUE_INVALID")
        before = success(profile.req("GET", object_path))["properties"]["amount"]
        assert before == "20"
        ready = success(preview("1.500"))
        proposal = success(
            profile.req(
                "POST",
                action_path + "/proposals",
                json={
                    "previewId": ready["previewId"],
                    "digest": ready["digest"],
                },
            ),
            201,
        )
        approval = success(
            profile.req(
                "POST",
                f"/action-proposals/{proposal['id']}/review",
                role="reviewer",
                json={
                    "decision": "approve",
                    "digest": proposal["digest"],
                },
            )
        )
        assert success(command(profile, approval, "execute", "scale"))["status"] == "executed"
        assert success(profile.req("GET", object_path))["properties"]["amount"] == "1.500"

        actor = AuthContext(profile.operator)
        editor = ObjectEditService(store)
        with pytest.raises(DomainError) as too_precise:
            editor.apply_patches(
                actor,
                [patch(editor, actor, "SampleRecord", 1, {"numbers": ["0.001"]})],
                idempotency_key="scale-edit",
            )
        assert too_precise.value.code == "OBJECT_EDIT_VALUE_INVALID"

        asset = binding["assetId"]
        change_source(store, asset, "set-value", row=0, column="amount", value="1.234")
        invalid = recheck(profile, binding)
        assert any(
            f["ruleId"] == "VALUE_CONSTRAINT_VIOLATION" and f["path"] == "/rows/0/amount"
            for f in invalid["findings"]
        )
        fault = error(
            profile.req("POST", model_path + "/refresh", json={}), 409, "READ_MODEL_REFRESH_FAILED"
        )
        assert fault["details"][0]["cause"] == "VALUE_CONSTRAINT_VIOLATION"
        change_source(store, asset, "set-value", row=0, column="amount", value="1.2300")
        refreshed = success(profile.req("POST", model_path + "/refresh", json={}))
        assert refreshed["version"] != built["version"]
        detail = success(profile.req("GET", "/objects/SampleRecord/3"))
        assert detail["properties"]["amount"] == "1.2300"

        assert read_resource(profile, quantity)["constraints"] == {"minimum": "0", "maxScale": 2}
        grant = issue(profile, "consumer", ["metadata:read"], scope)
        result = host.req(
            "POST",
            "/mcp/consume",
            token=grant["token"],
            headers=initialize_raw(host, profile, grant),
            json={
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {"name": "describe_ontology", "arguments": {"kind": "actionType"}},
            },
        ).json()["result"]["structuredContent"]["data"]
        assert result["items"][0]["parameters"][1]["validation"] == {"maxScale": 3}

        yaml = success(profile.req("GET", "/exports"))["yaml"]
        copy = host.archive("copy")
        load_assets(host.manager.open(copy.name), catalog)
        body = {"base_version": 0, "yaml": yaml}
        staged = success(copy.req("POST", "/imports/preview", json=body))
        assert staged["validation"]["valid"]
        imported = success(copy.req("POST", "/imports", json=body), 201)["changeSet"]
        success(merge(copy, *copy.approve(imported)))
        assert read_resource(copy, quantity)["constraints"]["maxScale"] == 2
        assert read_resource(copy, action)["parameters"][1]["validation"]["maxScale"] == 3
