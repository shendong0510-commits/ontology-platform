from copy import deepcopy
from dataclasses import replace
from pathlib import Path

from server.kernel.functions.trusted_registry import REGISTRY, measure_trusted_digest
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import common, draft, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.trusted import BRANCH_BUNDLES
from tests.rest.binding.test_binding_workflows import recheck
from tests.rest.functions.test_struct_results import field
from tests.rest.in_process import profile_host

from .test_protocol import issue
from .test_security import initialize_raw


def define_rows(monkeypatch, version="1.0.0"):
    returns = {
        "base": "struct",
        "array": True,
        "fields": [
            {
                **field("status", "string"),
                "valueLabels": {
                    "short": "短缺",
                    "insufficient": "证据不足",
                    "empty": "空白",
                },
            },
            field("quantity", "decimal"),
            field("observedAt", "timestamp"),
            field("book", "objectRef", objectType="BookItem"),
        ],
    }
    reg = replace(
        BRANCH_BUNDLES,
        id="test.function-tool-rows",
        version=version,
        package=Path(__file__).resolve().parents[1] / "fixtures/function_tool_rows.py",
        returns=returns,
        parameters=[
            *BRANCH_BUNDLES.parameters,
            {
                "apiName": "asOf",
                "required": False,
                "displayName": "观察时刻",
                "dataType": {"base": "timestamp", "array": False},
            },
        ],
        inputs={"asOf": {"op": "parameter", "name": "asOf"}},
    )
    digest = measure_trusted_digest(reg)
    monkeypatch.setitem(REGISTRY, (reg.id, reg.version), replace(reg, pinned_digest=digest))
    return {
        **common("functionSignature", "BranchRows"),
        "parameters": reg.parameters,
        "signatureVersion": reg.signature_version,
        "returns": returns,
        "implementationState": "trusted",
        "implementationVersion": version,
        "trustedImplementation": {"id": reg.id, "digest": digest},
    }


def consumer_rpc(host, profile, scope):
    grant = issue(profile, "consumer", scope["operations"], scope)
    headers = initialize_raw(host, profile, grant)

    def raw(method, params):
        return host.req(
            "POST",
            "/mcp/consume",
            token=grant["token"],
            headers=headers,
            json={"jsonrpc": "2.0", "id": 2, "method": method, "params": params},
        )

    def rpc(method, params):
        response = raw(method, params)
        assert response.status_code == 200, response.text
        return response.json()["result"]

    return grant, raw, rpc


def test_dedicated_rows_uses_selected_version_scope_and_snapshot(tmp_path, monkeypatch):
    docs, bindings = library_bindings()
    selected = define_rows(monkeypatch)
    scope = consumer_scope(docs)
    scope["functionSignatures"] = ["BranchRows"]
    scope["operations"].append("functions:run")
    hidden = deepcopy(scope)
    hidden.update(common("scope", "WithoutTitle"))
    hidden["properties"]["BookItem"].remove("name")
    denied = deepcopy(hidden)
    denied.update(common("scope", "WithoutRun"))
    denied["operations"].remove("functions:run")

    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        profile.publish(draft([*docs, *bindings, selected, scope, hidden, denied]))
        grant, raw, rpc = consumer_rpc(host, profile, scope)

        def tool(args, name="fn_BranchRows", client=rpc):
            result = client("tools/call", {"name": name, "arguments": args})
            return result["structuredContent"]

        tools = {t["name"]: t for t in rpc("tools/list", {})["tools"]}
        spec = tools["fn_BranchRows"]
        assert "run_function" not in tools
        assert spec["description"] == selected["description"]
        assert spec["title"] == selected["displayName"]
        assert spec["inputSchema"]["required"] == ["branch"]
        assert spec["inputSchema"]["properties"]["branch"]["type"] == "string"
        output = spec["outputSchema"]["properties"]["data"]["properties"]["rows"]["items"]
        status_field = next(f for f in selected["returns"]["fields"] if f["apiName"] == "status")
        assert output["properties"]["status"]["title"] == status_field["displayName"]
        assert output["properties"]["status"]["description"] == status_field["description"]
        assert output["properties"]["status"]["x-valueLabels"]["short"] == "短缺"
        args = {"branch": "BR-A"}
        first = tool(args)
        first_rows = first["data"]
        first_cursor = first_rows["nextCursor"]
        assert len(first_rows["rows"]) == 25 and first_rows["total"] == 40 and first_cursor
        first_row = first_rows["rows"][0]
        assert first_row == {
            "book": {"objectType": "BookItem", "primaryKey": "BK-001", "title": "图书甲"},
            "observedAt": "2032-04-13T08:00:00.000Z",
            "quantity": "0.250",
            "status": "short",
        }
        assert first_rows["implementation"]["signatureVersion"] == "1.0.0"
        assert first_rows["implementation"]["implementationVersion"] == "1.0.0"
        assert len(first_rows["implementation"]["digest"]) == 64
        assert first["readContext"] == first_rows["readContext"]
        tail = tool({**args, "cursor": first_cursor})["data"]
        assert len(tail["rows"]) == 15 and tail["nextCursor"] is None
        assert tail["rows"][0]["quantity"] == "25.250"

        query = {
            **args,
            "columns": ["status", "quantity"],
            "pageSize": 2,
            "where": {"status": ["ｓｈｏｒｔ", "insufficient"]},
            "asOf": "2032-04-13T16:00:00+08:00",
        }
        narrow = tool(query)["data"]
        assert narrow["total"] == 27
        assert narrow["counts"] == {
            "status": {"short": 14, "insufficient": 13, "ready": 13, "empty": 0},
        }
        assert narrow["rows"] == [
            {"status": "short", "quantity": "0.250"},
            {"status": "insufficient", "quantity": "1.250"},
        ]
        next_page = tool({**query, "cursor": narrow["nextCursor"]})["data"]
        assert next_page["rows"][0]["quantity"] == "3.250"
        assert (
            tool({**args, "where": {"observedAt": "2032-04-13T16:00:00+08:00"}})["data"]["total"]
            == 40
        )
        for bad in (
            {},
            {"branch": {"primaryKey": "BR-A"}},
            {**args, "unused": True},
            {**args, "pageSize": 101},
            {**args, "pageSize": True},
            {**args, "asOf": "2032-04-13T08:00:00+00:99"},
            {**args, "where": {"quantity": "NaN"}},
            {**args, "where": {"unknown": 1}},
            {**args, "columns": ["quantity", "quantity"]},
        ):
            assert tool(bad)["error"]["code"] == "SCHEMA_INVALID"
        assert tool({**args, "pageSize": 2, "cursor": first_cursor})["error"]["code"] == (
            "CURSOR_INVALID"
        )

        _, _, hidden_rpc = consumer_rpc(host, profile, hidden)
        assert "title" not in tool(args, client=hidden_rpc)["data"]["rows"][0]["book"]
        assert tool({**args, "cursor": first_cursor}, client=hidden_rpc)["error"]["code"] == (
            "CURSOR_INVALID"
        )
        _, _, denied_rpc = consumer_rpc(host, profile, denied)
        assert "fn_BranchRows" not in {t["name"] for t in denied_rpc("tools/list", {})["tools"]}
        assert tool(args, client=denied_rpc)["error"]["message"] == "工具已变，请重新获取工具列表"

        change_source(store, "books", "set-value", column="name", value="新书名")
        assert tool({**args, "cursor": first_cursor})["error"]["code"] == "CURSOR_STALE"
        recheck(profile, next(binding for binding in bindings if binding["target"] == "BookItem"))
        current = tool(args)["data"]
        assert current["rows"][0]["book"]["title"] == "新书名"

        latest = define_rows(monkeypatch, "1.1.0")
        hidden["functionVersions"] = {"BranchRows": "1.0.0"}
        profile.publish({**draft([], 1), "operations": [replace_op(latest), replace_op(hidden)]})
        assert tool({**args, "cursor": current["nextCursor"]})["error"]["code"] == "CURSOR_STALE"
        assert tool(args)["data"]["implementation"]["implementationVersion"] == "1.1.0"
        assert tool(args, client=hidden_rpc)["data"]["implementation"]["implementationVersion"] == (
            "1.0.0"
        )
        legacy = {
            "apiName": "BranchRows",
            "implementationVersion": "1.1.0",
            "parameters": {"branch": {"objectType": "LibraryBranch", "primaryKey": "BR-A"}},
        }
        assert tool(legacy, "run_function", hidden_rpc)["error"]["code"] == "OPERATION_FORBIDDEN"

        success(profile.req("DELETE", "/tokens/" + grant["tokenId"]))
        error(raw("tools/list", {}), 401, "TOKEN_INVALID")
        error(raw("tools/call", {"name": "fn_BranchRows", "arguments": args}), 401, "TOKEN_INVALID")


def test_seventeen_functions_lists_legacy_and_sixteen_lists_dedicated(tmp_path):
    docs, bindings = library_bindings()
    release = {
        "parameters": BRANCH_BUNDLES.parameters,
        "returns": {"base": "string", "array": False},
        "signatureVersion": "1.0.0",
        "implementationVersion": "1.0.0",
        "implementationState": "expression",
        "expression": {"op": "property", "name": "name"},
    }
    functions = [{**common("functionSignature", f"BranchName{i}"), **release} for i in range(17)]
    functions[0].update(
        parameters=[
            *release["parameters"],
            {"apiName": "cursor", "required": True, "dataType": {"base": "string", "array": False}},
        ],
        expression={"op": "parameter", "name": "cursor"},
    )
    scope = consumer_scope(docs)
    scope["operations"].append("functions:run")
    scope["functionSignatures"] = [f["apiName"] for f in functions]
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        profile.publish(draft([*docs, *bindings, *functions, scope]))
        _, _, rpc = consumer_rpc(host, profile, scope)
        names = {t["name"] for t in rpc("tools/list", {})["tools"]}
        assert "run_function" in names and not any(name.startswith("fn_") for name in names)
        refused = rpc("tools/call", {"name": "fn_BranchName0", "arguments": {"branch": "BR-A"}})
        assert refused["structuredContent"]["error"]["code"] == "TOOL_DEFINITION_STALE"
        scope["functionSignatures"].pop()
        profile.publish({**draft([], 1), "operations": [replace_op(scope)]})
        names = {t["name"] for t in rpc("tools/list", {})["tools"]}
        assert "run_function" not in names and sum(n.startswith("fn_") for n in names) == 16
        called = rpc(
            "tools/call",
            {
                "name": "fn_BranchName0",
                "arguments": {"branch": "BR-A", "cursor": "书目位置"},
            },
        )
        assert called["structuredContent"]["data"]["result"] == "书目位置"
