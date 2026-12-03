"""验证HTTP 接口在临时档案中的行为。"""

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft, property_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.mcp_integration.test_protocol import issue
from tests.mcp_integration.test_security import initialize_raw
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.functions.test_function_relations import CUTOFF, alert_fixture, alert_function
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch


def fixture():
    docs, bindings, catalog = alert_fixture()
    fn = alert_function()
    prop = {
        **property_doc("alert", "BookItem"),
        "dataType": fn["returns"],
        "derived": {
            "function": fn["apiName"],
            "implementationVersion": "1.0.0",
            "inputs": {"book": {"object": True}},
        },
    }
    docs[0]["properties"].append(prop)
    scope = consumer_scope(docs)
    scope["functionSignatures"].append(fn["apiName"])
    scope["operations"].append("functions:run")
    return docs, bindings, fn, scope, catalog


def test_computed_detail_page_neighbor_consumer_and_edits(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, fn, scope, catalog = fixture()
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([*docs, *bindings, fn, scope]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        path = "/objects/BookItem/BK-1"
        detail = success(consume(profile, grant, "GET", path))
        proof = detail["derived"]["alert"]
        assert proof["value"] == detail["properties"]["alert"] == "100"
        assert proof["implementation"]["implementationVersion"] == "1.0.0" and proof["computedAt"]
        assert proof["inputs"]["properties"]["demand"] == "120"
        assert proof["relationReads"][0]["relatedCount"] == 1
        assert "provenance" not in detail
        rpc = host.req(
            "POST",
            "/mcp/consume",
            token=grant["token"],
            headers=initialize_raw(host, profile, grant),
            json={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "get_object",
                    "arguments": {"objectType": "BookItem", "primaryKey": "BK-1"},
                },
            },
        ).json()["result"]["structuredContent"]["data"]
        assert rpc["properties"] == detail["properties"]
        assert rpc["derived"]["alert"]["implementation"] == proof["implementation"]
        query = {"select": ["alert"], "pageSize": 1}
        search = "/objects/BookItem/search"
        page = success(consume(profile, grant, "POST", search, json=query))
        assert page["items"][0]["properties"] == {"alert": "100"}
        second = success(
            consume(profile, grant, "POST", search, json={**query, "cursor": page["nextCursor"]})
        )
        unavailable = second["items"][0]
        assert "alert" not in unavailable["properties"]
        assert unavailable["derived"]["alert"]["error"]["code"] == "FUNCTION_EMPTY_SET"
        nodes = success(profile.req("GET", "/objects/Delivery/D-1/neighbors"))["nodes"]
        assert (
            next(n for n in nodes if n["objectType"] == "BookItem")["derived"]["alert"]["value"]
            == "100"
        )
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        with pytest.raises(DomainError, match="派生属性") as forbidden:
            editor.apply_patches(
                ctx,
                [patch(editor, ctx, "BookItem", "BK-1", {"alert": "0"})],
                idempotency_key="override",
            )
        assert forbidden.value.code == "DERIVED_READ_ONLY"
        editor.apply_patches(
            ctx, [patch(editor, ctx, "Delivery", "D-1", {"eta": CUTOFF})], idempotency_key="arrive"
        )
        assert success(profile.req("GET", path))["properties"]["alert"] == "20"
        error(
            consume(profile, grant, "POST", search, json={**query, "cursor": page["nextCursor"]}),
            409,
            "CURSOR_STALE",
        )
        scope["linkTypes"] = []
        profile.publish(
            {"base_version": 1, "summary": "撤回关系范围", "operations": [replace_op(scope)]}
        )
        denied = success(consume(profile, grant, "GET", path))
        assert denied["derived"]["alert"]["error"]["code"] == "OPERATION_FORBIDDEN"
        assert "alert" not in denied["properties"] and fn["apiName"] not in str(denied)


def test_exact_dependency_cycle_and_page_budget(tmp_path, monkeypatch):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, fn, scope, catalog = fixture()
        prop = docs[0]["properties"][-1]
        prop["derived"]["inputs"].update(quantity={"property": "demand"}, divisor={"literal": "2"})
        for name in ("quantity", "divisor"):
            fn["parameters"].append({"apiName": name, "required": True, "dataType": fn["returns"]})
        fn["expression"] = {
            "op": "div",
            "args": [
                {"op": "parameter", "name": "quantity"},
                {"op": "parameter", "name": "divisor"},
            ],
        }
        load_assets(host.manager.open(profile.name), catalog)
        profile.publish(draft([*docs, *bindings, fn, scope]))
        with monkeypatch.context() as patch_limits:
            patch_limits.setattr("server.kernel.functions.function_expression.MAX_STEPS", 3)
            page = "/objects/BookItem/search"
            assert (
                success(profile.req("POST", page, json={"pageSize": 1}))["items"][0]["properties"][
                    "alert"
                ]
                == "60"
            )
            projected = success(profile.req("POST", page, json={"pageSize": 2}))
            first, second = projected["items"]
            assert first["properties"]["alert"] == "60"
            assert second["properties"]["demand"] and "alert" not in second["properties"]
            assert second["derived"]["alert"]["error"]["code"] == "FUNCTION_BUDGET_EXCEEDED"
            for condition in (
                {"sort": [{"property": "alert", "direction": "asc"}]},
                {"filter": {"property": "alert", "op": "eq", "value": "60"}},
            ):
                error(profile.req("POST", page, json=condition), 422, "FUNCTION_BUDGET_EXCEEDED")
            error(
                profile.req(
                    "POST",
                    "/objects/BookItem/aggregate",
                    json={"metrics": [{"op": "sum", "property": "alert"}]},
                ),
                422,
                "FUNCTION_BUDGET_EXCEEDED",
            )
        filtered = success(
            profile.req(
                "POST",
                page,
                json={
                    "filter": {"property": "alert", "op": "eq", "value": "60"},
                    "sort": [{"property": "alert", "direction": "asc"}],
                },
            )
        )
        assert filtered["total"] == 2
        prop["derived"]["implementationVersion"] = "2.0.0"
        fn["implementationVersion"] = "2.0.0"
        fn["expression"] = {"op": "property", "name": "alert"}
        for ops, code in [
            ([replace_op(docs[0])], "FUNCTION_REFERENCE_INVALID"),
            ([replace_op(docs[0]), replace_op(fn)], "DERIVED_CYCLE"),
        ]:
            cs = success(
                profile.req(
                    "POST",
                    "/changesets",
                    json={"base_version": 1, "summary": "检查派生契约", "operations": ops},
                ),
                201,
            )
            failed = error(
                profile.req(
                    "POST",
                    f"/changesets/{cs['id']}/validate",
                    json={"base_version": 1, "revision": cs["revision"]},
                ),
                422,
                "VALIDATION_FAILED",
            )
            assert any(
                code in f["message"]
                for rule in failed["details"][0]["ledger"]
                for f in rule["findings"]
            )
