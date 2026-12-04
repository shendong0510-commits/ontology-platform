"""验证临时档案中的接口契约。"""

import json

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client


async def assert_private_binding_error(live, profile, token, forbidden):
    async with httpx2.AsyncClient(
        headers={"Authorization": "Bearer " + token["token"], "X-Profile-Id": profile.name},
        timeout=15,
        trust_env=False,
    ) as http:
        async with streamable_http_client(
            f"http://127.0.0.1:{live.port}/mcp/consume",
            http_client=http,
        ) as (read, write):
            async with ClientSession(read, write, read_timeout_seconds=15) as client:
                await client.initialize()
                assert {t.name for t in (await client.list_tools()).tools} == {
                    "describe_ontology",
                    "get_type",
                    "find_objects",
                    "search_objects",
                    "aggregate_objects",
                    "list_saved_object_sets",
                    "get_saved_object_set",
                    "get_object",
                    "traverse_link",
                }
                result = await client.call_tool(
                    "search_objects",
                    {
                        "objectType": "LoanRecord",
                        "query": {},
                    },
                )
                assert result.is_error
                payload = result.structured_content
                assert payload == json.loads(result.content[0].text)
                assert payload["error"]["code"] == "BINDING_INVALID"
                assert all(
                    set(detail) == {"state", "ruleIds", "count"}
                    for detail in payload["error"]["details"]
                )
                text = json.dumps(payload, ensure_ascii=False)
                assert all(word not in text for word in forbidden)
