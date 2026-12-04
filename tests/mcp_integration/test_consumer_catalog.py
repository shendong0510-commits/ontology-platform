"""验证MCP 接口在临时档案中的行为。"""

from copy import deepcopy

import pytest
from mcp.shared.exceptions import MCPError

from tests.fixtures.consumer_catalog import VISIBLE_LINK, VISIBLE_NAMES, consumer_catalog
from tests.fixtures.definitions import draft, replace_op
from tests.fixtures.http_host import success

from .test_documentation import check_response
from .test_protocol import CONSUME, call, issue, session


@pytest.mark.asyncio
async def test_consumer_catalog_mcp_exchange_cursor_and_recheck_discovery(mcp_live):
    live = mcp_live
    profile = live.archive()
    docs, scope = consumer_catalog()
    docs[2]["aliases"] = ["仪表台"]
    scope["description"] = "仅按现场首次登记的时点统计。"
    profile.publish(draft([*docs, scope]))
    operations = ["metadata:read", "instances:read"]
    full = issue(profile, "consumer", operations, scope)
    other = issue(profile, "consumer", ["metadata:read"], scope)
    base = f"/api/v1/profiles/{profile.name}/metadata/resources"
    schema = live.req("GET", "/api/openapi.json").json()
    template = "/api/v1/profiles/{profileId}/metadata/resources"
    params = schema["paths"][template]["get"]["parameters"]
    assert next(p for p in params if p["name"] == "includeCapabilities")["schema"] == {
        "type": "boolean",
        "default": False,
    }

    def rest_page(grant, **params):
        return live.req("GET", base, token=grant["token"], params=params)

    async with session(live, profile, full) as (client, _, tools, _):
        assert set(tools) == CONSUME
        inputs = tools["describe_ontology"].input_schema["properties"]
        assert {"pageSize", "cursor", "includeCapabilities"} <= set(inputs)
        assert inputs["pageSize"]["default"] == 50 and inputs["pageSize"]["maximum"] == 200
        unpaged = (await call(client, tools, "describe_ontology", {"kind": "objectType"}))["data"]
        assert len(unpaged["items"]) == 50 and unpaged["total"] == 61
        assert "capabilities" not in unpaged
        assert unpaged["guidance"] == {
            "scope": scope["apiName"],
            "scopeVersion": 1,
            "text": scope["description"],
        }

        ranked = (
            await call(
                client,
                tools,
                "describe_ontology",
                {
                    "kind": "objectType",
                    "q": "请查仪表台和 CatalogPrivate",
                    "rankForQuestion": True,
                    "pageSize": 3,
                },
            )
        )["data"]["items"]
        assert [doc["apiName"] for doc in ranked] == [VISIBLE_NAMES[2]]
        query = {"kind": "objectType", "q": "catalogdevice", "pageSize": 25}
        first_response = rest_page(full, **query, includeCapabilities="true")
        check_response(schema, template, "get", first_response)
        first = success(first_response)
        second = (
            await call(
                client,
                tools,
                "describe_ontology",
                {
                    **query,
                    "cursor": first["nextCursor"],
                    "includeCapabilities": True,
                },
            )
        )["data"]
        assert "guidance" not in first and "guidance" not in second
        third = success(rest_page(full, **query, cursor=second["nextCursor"]))
        assert first["capabilities"] == second["capabilities"]
        assert set(second["capabilities"]["tools"]) == set(tools)
        assert third["nextCursor"] is None
        aggregate = first["items"] + second["items"] + third["items"]
        assert (
            len(aggregate) == 61 and sorted(item["apiName"] for item in aggregate) == VISIBLE_NAMES
        )

        for search in ({"q": ""}, {}):
            page_args = {"kind": "objectType", "pageSize": 25, **search}
            rest_first = success(rest_page(full, **page_args))
            mcp_second = (
                await call(
                    client,
                    tools,
                    "describe_ontology",
                    {**page_args, "cursor": rest_first["nextCursor"]},
                )
            )["data"]
            rest_last = success(rest_page(full, **page_args, cursor=mcp_second["nextCursor"]))
            pages = [rest_first["items"], mcp_second["items"], rest_last["items"]]
            assert [len(items) for items in pages] == [25, 25, 11]
            assert sorted(item["apiName"] for items in pages for item in items) == VISIBLE_NAMES
            assert rest_last["nextCursor"] is None

        async with session(live, profile, other) as (metadata_only, _, visible_tools, _):
            limited = (
                await call(
                    metadata_only,
                    visible_tools,
                    "describe_ontology",
                    {
                        **query,
                        "includeCapabilities": True,
                    },
                )
            )["data"]["capabilities"]
            assert set(limited["tools"]) == set(visible_tools) == {"describe_ontology", "get_type"}
            assert limited["operations"] == ["metadata:read"]
            assert "search" not in limited and "objectPaging" not in limited
            await call(
                metadata_only,
                visible_tools,
                "describe_ontology",
                {
                    **query,
                    "cursor": first["nextCursor"],
                },
                "CURSOR_INVALID",
            )
            await call(
                metadata_only,
                visible_tools,
                "get_object",
                {
                    "objectType": VISIBLE_NAMES[0],
                    "primaryKey": "sample",
                },
                "OPERATION_FORBIDDEN",
            )

        narrowed = deepcopy(scope)
        narrowed["objectTypes"].remove(VISIBLE_NAMES[0])
        narrowed["properties"].pop(VISIBLE_NAMES[0])
        narrowed["linkTypes"] = []
        narrowed["description"] = "使用新的统计窗口。"
        profile.publish(
            {
                "base_version": 1,
                "summary": "缩小示意范围",
                "operations": [replace_op(narrowed)],
                "observations": [],
            }
        )
        assert "traverse_link" not in {tool.name for tool in (await client.list_tools()).tools}
        await call(
            client,
            tools,
            "describe_ontology",
            {
                **query,
                "cursor": second["nextCursor"],
            },
            "CURSOR_STALE",
        )
        await call(client, tools, "get_type", {"apiName": VISIBLE_LINK}, "RESOURCE_NOT_FOUND")
        updated = (await call(client, tools, "describe_ontology", query))["data"]
        assert updated["guidance"] == {
            "scope": scope["apiName"],
            "scopeVersion": 2,
            "text": narrowed["description"],
        }
        narrowed["version"] = 2
        narrowed["description"] = "   "
        profile.publish(
            {
                "base_version": 2,
                "summary": "清空范围指引",
                "operations": [replace_op(narrowed)],
                "observations": [],
            }
        )
        assert "guidance" not in (await call(client, tools, "describe_ontology", query))["data"]
        for absent in ("export_results", "execute", "approve", "merge"):
            with pytest.raises(MCPError) as unimplemented:
                await client.call_tool(absent, {})
            assert unimplemented.value.code == -32602
