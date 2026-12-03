"""验证MCP 接口在临时档案中的行为。"""

import pytest

from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import create_op, draft, replace_op
from tests.fixtures.http_host import success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.objects.test_interface_queries import implements, interface, slot
from tests.rest.ontology.test_value_types import merge

from .test_documentation import check_response
from .test_protocol import call, issue, owner_switch, session


@pytest.mark.asyncio
async def test_interface_query_discovery_and_governed_model_proposal(mcp_live):
    live = mcp_live
    profile = live.archive()
    documents, bindings = library_bindings()
    store = live.manager.open(profile.name)
    load_assets(store)
    profile.publish(draft([*documents, *bindings]))

    definition = interface("NamedAsset", [slot("caption")])
    implemented = [doc for doc in documents if doc["apiName"] in {"BookItem", "LibraryBranch"}]
    for doc in implemented:
        doc["implements"] = [implements("NamedAsset", {"caption": "name"})]
    owner_switch(live, profile, "on")
    modeler = issue(
        profile, "modelerMcp", ["metadata:read", "models:read", "models:propose", "models:validate"]
    )
    async with session(live, profile, modeler, "model") as (model, _, tools, _):
        created = (
            await call(
                model,
                tools,
                "create_model_proposal",
                {
                    "draft": {
                        "summary": "接口定义与实现映射",
                        "base_version": 1,
                        "operations": [create_op(definition), *map(replace_op, implemented)],
                        "observations": [],
                    }
                },
            )
        )["data"]
        proposal, report = created["proposal"], created["validation"]
        assert report["valid"] and proposal["status"] == "in_review"
        assert not {"approve", "merge", "execute"} & tools.keys()

    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/reviews",
            role="reviewer",
            json={
                "base_version": 1,
                "decision": "approve",
                "digest": report["digest"],
                "acknowledgedWarnings": [
                    rule["id"]
                    for rule in report["ledger"]
                    if rule["severity"] == "Warning" and rule["status"] == "failed"
                ],
            },
        )
    )
    success(merge(profile, proposal, report))
    scope = consumer_scope(implemented)
    scope["interfaceTypes"] = ["NamedAsset"]
    profile.publish(draft([scope], 2))
    grant = issue(profile, "consumer", ["metadata:read", "instances:read"], scope)
    async with session(live, profile, grant) as (client, _, tools, _):
        assert "search_interface_objects" in tools
        discovered = (
            await call(
                client,
                tools,
                "describe_ontology",
                {"kind": "interfaceType", "includeCapabilities": True},
            )
        )["data"]
        assert [doc["apiName"] for doc in discovered["items"]] == ["NamedAsset"]
        rest_catalog = success(
            consume(
                profile,
                grant,
                "GET",
                "/metadata/resources",
                params={"kind": "interfaceType", "includeCapabilities": "true"},
            )
        )
        assert discovered["capabilities"] == rest_catalog["capabilities"]
        assert set(discovered["capabilities"]["tools"]) == set(tools)
        assert discovered["capabilities"]["interfaceSearch"]["relationFilters"] is False
        query = {"select": ["caption"], "pageSize": 200}
        response = consume(profile, grant, "POST", "/interfaces/NamedAsset/search", json=query)
        check_response(
            live.req("GET", "/api/openapi.json").json(),
            "/api/v1/profiles/{profileId}/interfaces/{type}/search",
            "post",
            response,
        )
        rest = success(response)
        mcp = (
            await call(
                client,
                tools,
                "search_interface_objects",
                {"interfaceType": "NamedAsset", "query": query},
            )
        )["data"]
        assert mcp == rest
        assert {record["objectType"] for record in mcp["items"]} == {"BookItem", "LibraryBranch"}

    metadata = issue(profile, "consumer", ["metadata:read"], scope)
    async with session(live, profile, metadata) as (client, _, tools, _):
        assert "search_interface_objects" not in tools
        await call(
            client,
            tools,
            "search_interface_objects",
            {"interfaceType": "NamedAsset"},
            "OPERATION_FORBIDDEN",
        )
