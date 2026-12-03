"""验证临时档案中的接口契约。"""

import asyncio
import json

import httpx2
import pytest
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.kernel.test_consumer_privacy import assert_no_storage_identity


async def scan_mcp(live, profile, grant):
    async with httpx2.AsyncClient(
        headers={"Authorization": "Bearer " + grant["token"], "X-Profile-Id": profile.name},
        timeout=15,
        trust_env=False,
    ) as http:
        async with streamable_http_client(
            f"http://127.0.0.1:{live.port}/mcp/consume",
            http_client=http,
        ) as (read, write):
            async with ClientSession(read, write, read_timeout_seconds=15) as client:
                await client.initialize()
                for name, args in [
                    ("describe_ontology", {}),
                    ("get_type", {"apiName": "LoanRecord"}),
                    ("get_type", {"apiName": "BranchLoans"}),
                    ("search_objects", {"objectType": "LoanRecord", "query": {}}),
                    ("get_object", {"objectType": "LoanRecord", "primaryKey": "LN-100"}),
                    (
                        "traverse_link",
                        {
                            "object": {"objectType": "LoanRecord", "primaryKey": "LN-100"},
                            "side": "branch",
                            "page": {},
                        },
                    ),
                ]:
                    result = await client.call_tool(name, args)
                    assert not result.is_error, result
                    assert result.structured_content == json.loads(result.content[0].text)
                    assert_no_storage_identity(result.structured_content)


@pytest.mark.parametrize("state", ["healthy", "unbound", "disabled", "stale", "invalid"])
def test_consumer_rest_mcp_wire_responses_exclude_storage_identity(live, state):
    profile = live.archive()
    store = live.manager.open(profile.name)
    load_assets(store)
    definitions, bindings = library_bindings()
    scope = consumer_scope(definitions)
    if state == "unbound":
        bindings = [b for b in bindings if b["target"] not in {"BookItem", "LoanBook"}]
    if state == "disabled":
        for binding in bindings:
            if binding["target"] in {"BookItem", "LoanBook"}:
                binding["enabled"] = False
    profile.publish(draft(definitions + bindings + [scope]))
    if state in {"stale", "invalid"}:
        change_source(store, "books", "duplicate-key", column="id")
        if state == "invalid":
            success(profile.req("POST", "/checks", json={}))
    grant = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "scopeRid": scope["rid"],
                "operations": ["metadata:read", "instances:read"],
            },
        ),
        201,
    )
    base = "/api/v1/profiles/" + profile.name
    for method, path, body in [
        ("GET", "/metadata/resources", None),
        ("GET", "/metadata/object-types/LoanRecord", None),
        ("GET", "/metadata/object-types/LoanRecord/links", None),
        ("GET", "/metadata/graph", None),
        ("POST", "/objects/LoanRecord/search", {}),
        ("GET", "/objects/LoanRecord/LN-100", None),
        ("GET", "/objects/LoanRecord/LN-100/links/branch", None),
        ("GET", "/objects/LoanRecord/LN-100/neighbors?depth=2", None),
    ]:
        response = live.req(
            method,
            base + path,
            token=grant["token"],
            **({"json": body} if body is not None else {}),
        )
        success(response)
        assert_no_storage_identity(response.json())
        if "/neighbors" in path:
            data = response.json()["data"]
            assert data["skippedCount"] == (0 if state == "healthy" else 1)
            assert "skippedSides" not in data
    if state != "healthy":
        response = live.req(
            "GET", base + "/objects/LoanRecord/LN-100/links/book", token=grant["token"]
        )
        assert response.status_code == 409
        assert_no_storage_identity(response.json())
    full = success(profile.req("GET", "/objects/LoanRecord/LN-100"))
    assert full["sourceState"]["bindingRid"]
    assert full["readContext"]["bindingVersions"]
    assert full["provenance"]["assetId"] == "loan_records"
    asyncio.run(scan_mcp(live, profile, grant))
    success(profile.req("DELETE", "/tokens/" + grant["tokenId"]))
    error(live.req("GET", base + "/whoami", token=grant["token"]), 401, "TOKEN_INVALID")
