"""验证HTTP 接口在临时档案中的行为。"""

import pytest

from server.kernel.functions.function_expression import Evaluation, compile_expression
from server.kernel.ontology.yaml_codec import loads
from server.kernel.storage.errors import DomainError
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host


def quantity_function():
    return {
        **common("functionSignature", "ScaleOrderQuantity"),
        "signatureVersion": "1.0.0",
        "parameters": [
            {
                "apiName": "order",
                "required": True,
                "dataType": {"base": "objectRef", "array": False, "objectType": "LoanRecord"},
            },
            {
                "apiName": "divisor",
                "required": True,
                "dataType": {"base": "decimal", "array": False},
            },
        ],
        "returns": {"base": "decimal", "array": False},
        "implementationState": "expression",
        "implementationVersion": "1.0.0",
        "expression": {
            "op": "div",
            "args": [
                {"op": "property", "name": "pagesRead"},
                {"op": "parameter", "name": "divisor"},
            ],
        },
    }


def test_http_expression_version_run_and_governance(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        definitions, bindings = library_bindings()
        doc = quantity_function()
        scope = consumer_scope(definitions)
        scope["functionSignatures"] = [doc["apiName"]]
        scope["operations"].append("functions:run")
        profile.publish(draft([*definitions, *bindings, doc, scope]))
        grant = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "consumer",
                    "scopeRid": scope["rid"],
                    "operations": scope["operations"],
                },
            ),
            201,
        )
        path = "/functions/ScaleOrderQuantity/run"
        ref = {"objectType": "LoanRecord", "primaryKey": "LN-100"}
        data = {"implementationVersion": "1.0.0", "parameters": {"order": ref, "divisor": "4"}}
        response = consume(profile, grant, "POST", path, json=data)
        actual = success(response)
        assert actual["result"] == "25"
        assert actual["inputs"] == {
            "parameters": data["parameters"],
            "properties": {"pagesRead": "100"},
        }
        assert actual["readContext"] == response.json()["readContext"]
        assert "bindingVersions" not in actual["readContext"]
        assert len(actual["implementation"]["digest"]) == 64
        for params, status, code in [
            ({"order": ref, "divisor": "0"}, 422, "FUNCTION_DIVISION_BY_ZERO"),
            ({"order": ref, "divisor": 4}, 422, "FUNCTION_TYPE_MISMATCH"),
            ({"order": {**ref, "primaryKey": "absent"}, "divisor": "4"}, 404, "OBJECT_NOT_FOUND"),
        ]:
            error(profile.req("POST", path, json={**data, "parameters": params}), status, code)
        updated = {**doc, "expression": {"op": "literal", "base": "decimal", "value": "9"}}
        change = {"base_version": 1, "summary": "更新表达式", "operations": [replace_op(updated)]}
        cs = success(profile.req("POST", "/changesets", json=change), 201)
        rejected = error(
            profile.req(
                "POST",
                f"/changesets/{cs['id']}/validate",
                json={"base_version": 1, "revision": cs["revision"]},
            ),
            422,
            "VALIDATION_FAILED",
        )
        assert any(
            finding["path"] == "/implementationVersion"
            for rule in rejected["details"][0]["ledger"]
            for finding in rule["findings"]
        )
        updated["implementationVersion"] = "1.1.0"
        profile.publish({**change, "operations": [replace_op(updated)]})
        assert (
            success(profile.req("POST", path, json=data))["implementation"]
            == actual["implementation"]
        )
        latest = success(profile.req("POST", path, json={**data, "implementationVersion": "1.1.0"}))
        assert latest["result"] == "9" and latest["inputs"]["properties"] == {}
        assert latest["implementation"]["digest"] != actual["implementation"]["digest"]
        catalog = success(profile.req("GET", "/metadata/resources?kind=functionSignature"))
        assert catalog["items"][0]["apiName"] == doc["apiName"]

        exported = success(profile.req("GET", "/exports"))
        archived = loads(exported["yaml"])["contracts"]["functionSignatures"]
        assert [row["implementationVersion"] for row in archived] == ["1.0.0"]
        copy = host.archive("copy")
        load_assets(host.manager.open(copy.name))
        payload = {"base_version": 0, "yaml": exported["yaml"]}
        preview = success(copy.req("POST", "/imports/preview", json=payload))
        assert preview["validation"]["valid"] and not preview["persisted"]
        imported = success(copy.req("POST", "/imports", json=payload), 201)["changeSet"]
        proposal, validation = copy.approve(imported)
        success(
            copy.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 0, "digest": validation["digest"]},
            )
        )
        assert (
            success(copy.req("POST", path, json=data))["implementation"] == actual["implementation"]
        )

        scope["properties"]["LoanRecord"].remove("pagesRead")
        profile.publish(
            {"base_version": 2, "summary": "收窄字段", "operations": [replace_op(scope)]}
        )
        error(consume(profile, grant, "POST", path, json=data), 403, "OPERATION_FORBIDDEN")


def test_expression_conditional_short_circuit_and_runtime_limits():
    value = {"op": "literal", "base": "integer", "value": 1}
    zero = {**value, "value": 0}
    tree = {
        "op": "if",
        "args": [
            {"op": "gt", "args": [value, zero]},
            value,
            {"op": "div", "args": [value, zero]},
        ],
    }
    compiled = compile_expression(tree, {}, {})
    assert Evaluation({}, {}, float("inf")).run(compiled) == 1
    with pytest.raises(DomainError, match="时间预算") as timeout:
        Evaluation({}, {}, 0).run(compiled)
    assert timeout.value.code == "FUNCTION_TIMEOUT"
    wide = value
    for _ in range(7):
        wide = {"op": "add", "args": [wide, wide]}
    with pytest.raises(DomainError, match="节点预算") as budget:
        Evaluation({}, {}, float("inf")).run(compile_expression(wide, {}, {}))
    assert budget.value.code == "FUNCTION_BUDGET_EXCEEDED"
