"""验证MCP 接口在临时档案中的行为。"""

import json

from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, replace_op
from tests.fixtures.http_host import success
from tests.rest.actions.test_action_execution import approved_request
from tests.rest.actions.test_action_requests import action_definition
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host

from .test_protocol import issue
from .test_security import initialize_raw


def test_scoped_function_call_and_action_discovery(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        target, binding, catalog = typed_catalog()
        target["editsEnabled"] = True
        load_assets(host.manager.open(profile.name), catalog)
        action = action_definition()
        func = {
            **common("functionSignature", "ReadUnits"),
            "parameters": [action["parameters"][0]],
            "returns": {"base": "integer", "array": False},
            "signatureVersion": "1.0.0",
            "implementationVersion": "1.0.0",
            "implementationState": "expression",
            "expression": {"op": "property", "name": "units"},
        }
        computed_action = {
            **common("actionType", "CopyUnitsToScore"),
            "parameters": func["parameters"],
            "rules": [
                {
                    "kind": "function",
                    "function": "ReadUnits",
                    "implementationVersion": "1.0.0",
                    "arguments": {"item": "item"},
                    "targetParameter": "item",
                    "property": "score",
                }
            ],
            "submissionCriteria": {"all": []},
        }
        scope = consumer_scope([target])
        scope.update(
            actionTypes=[action["apiName"], computed_action["apiName"]],
            functionSignatures=[func["apiName"]],
        )
        scope["operations"].append("functions:run")
        profile.publish(draft([target, binding, action, computed_action, func, scope]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        headers = initialize_raw(host, profile, grant)

        def rpc(method, params):
            response = host.req(
                "POST",
                "/mcp/consume",
                token=grant["token"],
                headers=headers,
                json={"jsonrpc": "2.0", "id": 2, "method": method, "params": params},
            )
            assert response.status_code == 200, response.text
            return response.json()["result"]

        def tool(name, args):
            result = rpc("tools/call", {"name": name, "arguments": args})
            assert json.loads(result["content"][0]["text"]) == result["structuredContent"]
            return result["structuredContent"]

        tools = {item["name"]: item for item in rpc("tools/list", {})["tools"]}
        assert tools["fn_ReadUnits"]["annotations"]["readOnlyHint"]
        assert "run_function" not in tools
        assert not any("action" in name for name in tools)
        directory = tool("describe_ontology", {"kind": "actionType", "includeCapabilities": True})
        rest = success(
            consume(
                profile,
                grant,
                "GET",
                "/metadata/resources",
                params={"kind": "actionType", "includeCapabilities": "true"},
            )
        )
        assert directory["data"] == {
            **rest,
            "guidance": {
                "scope": scope["apiName"],
                "text": scope["description"],
                "scopeVersion": 1,
            },
        }
        assert {d["rid"] for d in rest["items"]} == {action["rid"], computed_action["rid"]}
        assert set(rest["capabilities"]["tools"]) == set(tools)
        assert "actionExecution" in rest["capabilities"]["unsupported"]
        assert {"actions:propose", "actions:execute", "actions:approve", "actions:undo"}.isdisjoint(
            rest["capabilities"]["operations"]
        )
        args = {
            "implementationVersion": "1.0.0",
            "parameters": {"item": {"objectType": "SampleRecord", "primaryKey": 1}},
        }
        actual = tool("run_function", {"apiName": "ReadUnits", **args})["data"]
        expected = success(consume(profile, grant, "POST", "/functions/ReadUnits/run", json=args))
        for field in ("inputs", "result", "implementation", "objectRef"):
            assert actual[field] == expected[field]
        assert actual["result"] == 2
        assert tool("fn_ReadUnits", {"item": "1"})["data"]["result"] == actual["result"]
        assert actual["readContext"]["asOf"] == expected["readContext"]["asOf"]

        approved = approved_request(profile, quantity=8)
        success(
            profile.req(
                "POST",
                f"/action-proposals/{approved['id']}/execute",
                headers={"Idempotency-Key": "mcp-readback"},
                json={"digest": approved["digest"]},
            )
        )
        recalculated = tool("run_function", {"apiName": "ReadUnits", **args})["data"]
        assert recalculated["inputs"]["properties"]["units"] == recalculated["result"] == 8

        scope["properties"]["SampleRecord"].remove("units")
        assert "score" in scope["properties"]["SampleRecord"]
        profile.publish(
            {"base_version": 1, "summary": "收窄可见字段", "operations": [replace_op(scope)]}
        )
        assert "fn_ReadUnits" not in {item["name"] for item in rpc("tools/list", {})["tools"]}
        assert tool("describe_ontology", {"kind": "actionType"})["data"]["total"] == 0
        denied = tool("run_function", {"apiName": "ReadUnits", **args})
        assert denied["error"]["code"] == "OPERATION_FORBIDDEN"
        assert tool("fn_ReadUnits", {"item": "1"})["error"]["code"] == "TOOL_DEFINITION_STALE"
