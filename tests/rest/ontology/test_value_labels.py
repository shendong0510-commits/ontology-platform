"""Validate display labels through publication, exchange, and both metadata transports."""

import json
from copy import deepcopy

import pytest
from jsonschema import Draft202012Validator
from pydantic import ValidationError

from server.kernel.functions.trusted_discovery import discover
from server.kernel.functions.trusted_discovery import pin as pin_registry
from server.kernel.functions.trusted_registry import REGISTRY
from server.kernel.ontology.models import ValueType
from server.kernel.ontology.yaml_codec import loads
from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft
from tests.fixtures.http_host import error, success
from tests.mcp_integration.test_documentation import check_response
from tests.mcp_integration.test_protocol import issue
from tests.mcp_integration.test_security import initialize_raw
from tests.rest.actions.test_action_requests import action_definition
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.functions.test_struct_results import field
from tests.rest.in_process import profile_host
from tests.rest.ontology.test_shared_properties import reject_validation
from tests.rest.ontology.test_value_types import (
    merge,
    pin,
    read_resource,
    replace_draft,
    value_type,
)


def test_value_and_action_labels_remain_metadata(tmp_path):
    with profile_host(tmp_path) as host:
        src, target = host.archive(), host.archive("copy")
        obj, binding, catalog = typed_catalog()
        obj["editsEnabled"] = True
        value = value_type("ParcelStatus", "string", {"allowedValues": ["in_transit", "arrived"]})
        prop = next(p for p in obj["properties"] if p["apiName"] == "optional")
        prop["valueType"] = pin(value)
        for row in catalog["tables"][0]["rows"]:
            if row["id"] != 3:
                row["optional"] = "in_transit" if row["id"] == 1 else "arrived"
        for profile in (src, target):
            load_assets(host.manager.open(profile.name), catalog)
        action = action_definition()
        action["parameters"].append(
            {
                "apiName": "status",
                "required": True,
                "dataType": {"base": "string", "array": False},
                "validation": {"allowedValues": ["in_transit", "arrived"]},
                "valueLabels": {"ｉｎ＿ｔｒａｎｓｉｔ": "在途"},
            }
        )
        action["rules"][0]["set"]["optional"] = {"parameter": "status"}
        action["submissionCriteria"]["all"] = [
            {
                "op": "eq",
                "left": {"parameter": "status"},
                "right": {"literal": "in_transit"},
                "failureMessage": "新状态必须在途",
            },
            {
                "op": "eq",
                "left": {"literal": "in_transit"},
                "right": {"objectProperty": {"parameter": "item", "property": "optional"}},
                "failureMessage": "当前状态必须在途",
            },
        ]
        scope = consumer_scope([obj])
        scope["actionTypes"] = [action["apiName"]]
        src.publish(draft([obj, binding, value, action, scope]))
        next_value = {
            **value,
            "valueVersion": "2.0.0",
            "constraints": {"allowedValues": ["cancelled"]},
        }
        success(merge(src, *src.approve(replace_draft(src, 1, next_value))))
        baseline = success(src.req("GET", "/exports"))["manifest"]["contractHashes"]
        labels = {"in_transit": "在途", "cancelled": "取消（Café）"}
        labelled = {
            **next_value,
            "version": 2,
            "valueLabels": {"ｉｎ＿ｔｒａｎｓｉｔ": "在途", "cancelled": "取消（Cafe\u0301）"},
        }
        published = replace_draft(src, 2, labelled)
        proposal, report = src.approve(published)
        assert any(d["path"] == "/valueLabels" and d["after"] == labels for d in report["diff"])
        success(merge(src, proposal, report))
        assert read_resource(src, value)["valueLabels"] == labels
        exported = success(src.req("GET", "/exports"))
        assert exported["manifest"]["contractHashes"] == baseline
        package = loads(exported["yaml"])
        assert package["ontology"]["valueTypes"][0]["valueLabels"] == labels
        assert "valueLabels" not in package["contracts"]["valueTypes"][0]
        payload = {"base_version": 0, "yaml": exported["yaml"]}
        diff = success(target.req("POST", "/imports/preview", json=payload))
        assert diff["validation"]["valid"]
        imported = success(target.req("POST", "/imports", json=payload), 201)["changeSet"]
        success(merge(target, *target.approve(imported)))
        assert read_resource(target, value)["valueLabels"] == labels
        action_metadata = read_resource(target, action)
        assert action_metadata["parameters"][-1]["valueLabels"] == {"in_transit": "在途"}

        supplied = {"item": {"objectType": "SampleRecord", "primaryKey": 1}, "status": "in_transit"}
        preview = success(
            src.req(
                "POST",
                "/actions/AdjustUnits/preview",
                json={
                    "parameters": supplied,
                },
            )
        )
        assert preview["submittable"] and preview["parameters"] == {**supplied, "quantity": 8}
        assert all(
            "在途（in_transit）" in row["description"]
            for row in preview["definitionSnapshot"]["criteria"]
        )
        assert success(src.req("GET", "/objects/SampleRecord/1"))["properties"]["optional"] == (
            "in_transit"
        )
        error(
            src.req(
                "POST",
                "/actions/AdjustUnits/preview",
                json={
                    "parameters": {**supplied, "status": "在途"},
                },
            ),
            422,
            "ACTION_PARAMETER_INVALID",
        )

        grant = issue(src, "consumer", scope["operations"], scope)
        headers = initialize_raw(host, src, grant)
        call = _mcp_metadata(host, grant, headers)
        doc = call("get_type", {"apiName": "SampleRecord"})
        scoped_prop = next(p for p in doc["properties"] if p["apiName"] == "optional")
        assert scoped_prop["valueLabels"] == {"in_transit": "在途"}
        assert scoped_prop["valueType"] is None
        [action_doc] = call("describe_ontology", {"kind": "actionType"})["items"]
        assert action_doc["parameters"][-1]["valueLabels"] == {"in_transit": "在途"}
        response = consume(src, grant, "GET", "/metadata/resources/" + prop["rid"])
        assert success(response)["valueLabels"] == {"in_transit": "在途"}
        schema = host.req("GET", "/api/openapi.json").json()
        base = "/api/v1/profiles/{profileId}/metadata/resources"
        check_response(schema, base + "/{rid}", "get", response)
        check_response(schema, base, "get", src.req("GET", "/metadata/resources"))
        candidates = schema["components"]["schemas"]
        parameter = candidates["actionType"]["properties"]["parameters"]["items"]
        assert "valueLabels" in parameter["properties"]

        bad = {**labelled, "version": 3, "valueLabels": {"unknown": "未知"}}
        rejected = replace_draft(src, 3, bad)
        findings = reject_validation(src, rejected, "VALUE_VERSION_VALID")
        assert findings[0]["path"] == "/valueLabels/unknown"
        invalid_action = deepcopy(action)
        invalid_action["parameters"][-1]["valueLabels"] = {"unknown": "未知"}
        rejected = replace_draft(src, 3, invalid_action)
        findings = reject_validation(src, rejected, "ACTION_PARAMETER_CONTRACT")
        assert findings[0]["path"] == "/parameters/2/valueLabels/unknown"


def _mcp_metadata(host, grant, headers):
    def rpc(method, params):
        response = host.req(
            "POST",
            "/mcp/consume",
            token=grant["token"],
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 7,
                "method": method,
                "params": params,
            },
        )
        return response.json()["result"]

    tools = {item["name"]: item for item in rpc("tools/list", {})["tools"]}

    def call(name, args):
        result = rpc("tools/call", {"name": name, "arguments": args})
        value = result["structuredContent"]
        assert not result.get("isError") and json.loads(result["content"][0]["text"]) == value
        Draft202012Validator(tools[name]["outputSchema"]).validate(value)
        return value["data"]

    return call


@pytest.mark.parametrize(
    "labels",
    [
        {"a": "", "b": "乙"},
        {"a": "长" * 51},
        {"a": "Cafe\u0301", "b": "Café"},
    ],
)
def test_labels_reject_empty_overlong_and_duplicate_names(labels):
    doc = value_type("Choice", "string", {"allowedValues": ["a", "b"]})
    with pytest.raises(ValidationError, match="valueLabels"):
        ValueType.model_validate({**doc, "valueLabels": labels})


def test_registered_display_labels_are_hashed_but_not_a_signature_constraint(tmp_path, monkeypatch):
    content = tmp_path / "sample-content"
    directory = content / "ontology/functions"
    directory.mkdir(parents=True)
    (content / "content.yaml").write_text(
        "name: sample-content\ndisplayName: 示例内容\nontology: ontology\n",
        encoding="utf-8",
    )
    (directory / "codes.py").write_text(
        "def run(inputs):\n    return [{'status': inputs['status']}]\n",
        encoding="utf-8",
    )
    obj, binding, catalog = typed_catalog()
    param = {"apiName": "status", "dataType": {"base": "string", "array": False}, "required": True}
    status_field = field("status", "string")
    returns = {"base": "struct", "array": True, "fields": [status_field]}
    entry = {
        "name": "EchoCode",
        "module": "codes.py",
        "signatureVersion": "1.0.0",
        "implementationVersion": "1.0.0",
        "parameters": [
            {
                "apiName": "item",
                "required": True,
                "dataType": {"base": "objectRef", "array": False, "objectType": "SampleRecord"},
            },
            {**param, "valueLabels": {"ok": "就绪（Cafe\u0301）"}},
        ],
        "returns": {**returns, "fields": [{**status_field, "valueLabels": {"ok": "可用"}}]},
        "inputs": {"status": {"op": "parameter", "name": "status"}},
    }
    registry_path = directory / "registry.json"
    registry_path.write_text(json.dumps([entry]), encoding="utf-8")
    pin_registry(content)
    installed, rejected = discover([content])
    assert not rejected
    ((key, registration),) = installed.items()
    assert registration.parameters[-1]["valueLabels"] == {"ok": "就绪（Café）"}
    monkeypatch.setitem(REGISTRY, key, registration)
    sealed = json.loads(registry_path.read_text(encoding="utf-8"))
    sealed[0]["returns"]["fields"][0]["valueLabels"]["ok"] = "已改封存内容"
    registry_path.write_text(json.dumps(sealed), encoding="utf-8")
    assert not discover([content])[0]

    fn = {
        **common("functionSignature", "EchoCode"),
        "signatureVersion": "1.0.0",
        "implementationVersion": "1.0.0",
        "implementationState": "trusted",
        "trustedImplementation": {"id": registration.id, "digest": registration.pinned_digest},
        "parameters": [registration.parameters[0], param],
        "returns": returns,
    }
    with profile_host(tmp_path) as host:
        archive, target = host.archive(), host.archive("copy")
        for profile in (archive, target):
            load_assets(host.manager.open(profile.name), catalog)
        scope = consumer_scope([obj])
        scope["functionSignatures"] = [fn["apiName"]]
        archive.publish(draft([obj, binding, fn, scope]))
        trusted = success(archive.req("GET", "/functions/trusted-implementations"))["items"]
        assert next(row for row in trusted if row["id"] == registration.id)["returns"]["fields"][0][
            "valueLabels"
        ] == {"ok": "可用"}
        args = {
            "implementationVersion": "1.0.0",
            "parameters": {
                "item": {"objectType": "SampleRecord", "primaryKey": 1},
                "status": "unlabelled",
            },
        }

        def run():
            return success(archive.req("POST", "/functions/EchoCode/run", json=args))

        before = run()
        manifest = success(archive.req("GET", "/exports"))["manifest"]
        revised = deepcopy(fn)
        revised["parameters"][-1]["valueLabels"] = {"ok": "就绪"}
        revised["returns"]["fields"][0]["valueLabels"] = {"ok": "可采用"}
        success(merge(archive, *archive.approve(replace_draft(archive, 1, revised))))
        after = run()
        assert before["implementation"] == after["implementation"]
        assert before["result"] == after["result"] == [{"status": "unlabelled"}]
        assert after["returns"]["fields"][0]["valueLabels"] == {"ok": "可采用"}
        exported = success(archive.req("GET", "/exports"))
        assert exported["manifest"]["contractHashes"] == manifest["contractHashes"]
        exported_fn = loads(exported["yaml"])["ontology"]["functionSignatures"][0]
        assert exported_fn["parameters"][-1]["valueLabels"] == {"ok": "就绪"}
        payload = {"base_version": 0, "yaml": exported["yaml"]}
        assert success(target.req("POST", "/imports/preview", json=payload))["validation"]["valid"]
        imported = success(target.req("POST", "/imports", json=payload), 201)["changeSet"]
        success(merge(target, *target.approve(imported)))
        assert read_resource(target, fn)["returns"] == after["returns"]
        grant = issue(archive, "consumer", scope["operations"], scope)
        call = _mcp_metadata(host, grant, initialize_raw(host, archive, grant))
        [mcp_fn] = call("describe_ontology", {"kind": "functionSignature"})["items"]
        assert mcp_fn["parameters"][-1]["valueLabels"] == {"ok": "就绪"}
        assert mcp_fn["returns"] == after["returns"]
