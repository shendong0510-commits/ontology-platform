import pytest

from tests.fixtures.knowledge import CUTOFF, prepare_timed_library

from .test_protocol import call, issue, session


@pytest.mark.asyncio
async def test_scoped_reader_gets_one_knowledge_cutoff_across_read_tools(mcp_live):
    p, _, scope = prepare_timed_library(mcp_live)
    token = issue(p, "consumer", ["metadata:read", "instances:read"], scope)
    async with session(mcp_live, p, token) as (client, _, tools, _):

        async def read(name, args, **kwargs):
            return await call(client, tools, name, {"knownAt": CUTOFF, **args}, **kwargs)

        found = (
            await read("search_objects", {"objectType": "LoanRecord", "query": {"select": ["id"]}})
        )["data"]
        assert {r["primaryKey"] for r in found["items"]} == {"LN-100", "LN-101"}
        assert all("updatedAt" not in row["properties"] for row in found["items"])
        candidates = (await read("find_objects", {"objectType": "LoanRecord", "text": "LN-"}))[
            "data"
        ]
        assert [row["primaryKey"] for row in candidates["items"]] == ["LN-100", "LN-101"]
        assert candidates["readContext"]["knownAt"] == CUTOFF
        assert tools["find_objects"].annotations.read_only_hint
        aggregate = (
            await read(
                "aggregate_objects",
                {"objectType": "LoanRecord", "query": {"metrics": [{"op": "count"}]}},
            )
        )["data"]
        assert aggregate["matchedCount"] == 2
        await read(
            "get_object",
            {"objectType": "LoanRecord", "primaryKey": "LN-200"},
            code="OBJECT_NOT_KNOWN_AT",
        )
        item = (await read("get_object", {"objectType": "LibraryBranch", "primaryKey": "BR-A"}))[
            "data"
        ]
        assert item["readContext"]["knownAtUnapplied"] == ["LibraryBranch"]
        page = (
            await read(
                "traverse_link",
                {"object": {"objectType": "LibraryBranch", "primaryKey": "BR-B"}, "side": "loans"},
            )
        )["data"]
        assert page["items"] == []
        for reply in (found, aggregate, page, item):
            assert reply["readContext"]["knownAt"] == CUTOFF
        await read(
            "search_objects",
            {"objectType": "LoanRecord", "knownAt": "2026-10-21T03:27:00"},
            code="SCHEMA_INVALID",
        )
