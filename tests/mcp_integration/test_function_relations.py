"""验证MCP 接口在临时档案中的行为。"""

import json

from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host

from .test_protocol import issue
from .test_security import initialize_raw


def test_trusted_catalog_for_modeling(tmp_path, registered_bundles):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        catalog_path = "/functions/trusted-implementations"
        catalog = success(profile.req("GET", catalog_path))
        assert catalog["total"] == len(catalog["items"])
        reg = next(r for r in catalog["items"] if r["id"] == "library.loan-bundles")
        assert set(reg) == {
            "id",
            "digest",
            "implementationVersion",
            "signatureVersion",
            "codeSha256",
            "parameters",
            "returns",
            "inputs",
        }
        public = {k: reg[k] for k in ("parameters", "signatureVersion", "implementationVersion")}
        trusted = {
            **common("functionSignature", "OrderPacks"),
            **public,
            "returns": reg["returns"],
            "implementationState": "trusted",
            "trustedImplementation": {"id": reg["id"], "digest": reg["digest"]},
        }
        expression = {
            **common("functionSignature", "OrderTotal"),
            **public,
            "returns": {"base": "decimal", "array": False},
            "implementationState": "expression",
            "expression": reg["inputs"]["pagesRead"],
        }
        definitions, bindings = library_bindings()
        scope = consumer_scope(definitions)
        scope["functionSignatures"] = ["OrderPacks", "OrderTotal"]
        scope["operations"].append("functions:run")
        profile.publish(draft([*definitions, *bindings, trusted, expression, scope]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        error(consume(profile, grant, "GET", catalog_path), 403, "OPERATION_FORBIDDEN")
        headers = initialize_raw(host, profile, grant)
        args = {
            "implementationVersion": reg["implementationVersion"],
            "parameters": {"branch": {"objectType": "LibraryBranch", "primaryKey": "BR-A"}},
        }
        for name, result in (("OrderPacks", 10), ("OrderTotal", "100")):
            rest = success(consume(profile, grant, "POST", f"/functions/{name}/run", json=args))
            response = host.req(
                "POST",
                "/mcp/consume",
                token=grant["token"],
                headers=headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {"name": "run_function", "arguments": {"apiName": name, **args}},
                },
            )
            rpc = response.json()["result"]
            assert json.loads(rpc["content"][0]["text"]) == rpc["structuredContent"]
            actual = rpc["structuredContent"]["data"]
            assert actual["result"] == rest["result"] == result
            for key in ("implementation", "inputs", "relationReads", "objectRef"):
                assert actual[key] == rest[key]
            assert actual["relationReads"][0]["objects"]

        scope["linkTypes"].remove("BranchLoans")
        profile.publish(
            {
                "base_version": 1,
                "summary": "撤回分馆订单链接访问",
                "operations": [replace_op(scope)],
            }
        )
        data = success(
            consume(
                profile,
                grant,
                "GET",
                "/metadata/resources",
                params={"kind": "functionSignature", "includeCapabilities": "true"},
            )
        )
        assert data["items"] == [] and "run_function" not in data["capabilities"]["tools"]
