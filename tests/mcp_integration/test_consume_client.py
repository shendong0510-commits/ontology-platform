"""验证MCP 接口在临时档案中的行为。"""

import json
import os
import subprocess
import sys
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

import pytest
from mcp import types

from scripts import consume_client
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import ROOT

from .test_protocol import CONSUME, issue


def run_cli(config, token, *flags, expected=0):
    result = subprocess.run(
        [sys.executable, "-B", "-m", "scripts.consume_client", "--config", str(config), *flags],
        cwd=ROOT,
        env={**os.environ, "PYTHONUTF8": "1", consume_client.TOKEN_ENV: token},
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=70,
        check=False,
    )
    assert not result.stderr and token not in result.stdout
    assert result.returncode == expected, result.stdout
    return json.loads(result.stdout)


@pytest.mark.asyncio
async def test_consume_client_real_identity_references_and_revocation(mcp_live, tmp_path):
    profile = mcp_live.archive()
    definitions, bindings = library_bindings()
    profile.publish(draft(definitions))
    store = mcp_live.manager.open(profile.name)
    load_assets(store)
    # Two loans for one branch exercise the second relationship page.
    change_source(store, "loan_records", "set-value", column="branch_id", row=1, value="BR-A")
    scope = consumer_scope(definitions)
    scope["properties"]["LibraryBranch"] = ["id", "name"]
    no_link_scope = consumer_scope(definitions[:3], name="ObjectOnly")
    profile.publish(draft([*bindings, scope, no_link_scope], 1))
    operations = ["metadata:read", "instances:read"]
    consumer = issue(profile, "consumer", operations, scope)
    narrow = issue(profile, "consumer", operations, no_link_scope)
    instances_only = issue(profile, "consumer", ["instances:read"], scope)
    token = consumer["token"]
    configuration = tmp_path / "消费.json"
    host = f"http://127.0.0.1:{mcp_live.port}"
    configuration.write_text(
        json.dumps(
            {
                "transport": "streamable-http",
                "url": host + "/mcp/consume",
                "headers": {
                    "X-Profile-Id": profile.name,
                    "Authorization": consume_client.TOKEN_PLACEHOLDER,
                },
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    report = run_cli(
        configuration,
        token,
        "--object-type",
        "LibraryBranch",
        "--side",
        "loans",
        "--page-size",
        "1",
        "--compare-rest",
    )
    assert report["status"] == "complete"
    assert set(report["tools"]) == CONSUME
    assert report["missingTools"] == []
    assert report["catalog"]["received"] == 3
    assert report["catalog"]["pagingAdvertised"] is True
    assert report["catalog"]["pages"] == 3
    assert set(report["catalog"]["capabilities"]["tools"]) == set(report["tools"])
    assert report["search"]["pages"] == report["relationship"]["pages"] == 2
    ref = report["object"]["reference"]
    location = urlsplit(ref["url"])
    assert location.path == f"/p/{profile.name}/objects"
    assert parse_qs(location.query) == {"type": ["LibraryBranch"], "pk": ["BR-A"], "view": ["full"]}
    assert ref["asOf"] and ref["observedAt"] and ref["notice"] == "图书资料"
    assert set(report["object"]["data"]["properties"]) == {"id", "name"}
    assert [ref["primaryKey"] for ref in report["relationship"]["items"]] == ["LN-100", "LN-200"]
    assert report["restComparison"]["equal"] is True and report["restComparison"]["requestId"]
    limited = run_cli(
        configuration,
        narrow["token"],
        "--object-type",
        "LibraryBranch",
        "--page-size",
        "1",
        "--max-pages",
        "1",
        expected=3,
    )
    assert limited["status"] == "partial"
    assert limited["missingTools"] == ["traverse_link"]
    assert limited["search"]["status"] == "page_limit"
    assert limited["search"]["received"] == 1 < limited["search"]["total"]
    assert limited["relationship"]["reason"] == "TOOL_NOT_DISCOVERED"
    assert limited["object"]["reference"]["primaryKey"] == "BR-A"

    capped_discovery = run_cli(
        configuration, token, "--discover", "--page-size", "1", "--max-pages", "1", expected=3
    )
    assert capped_discovery["status"] == "partial"
    assert capped_discovery["catalog"]["status"] == "page_limit"
    assert capped_discovery["catalog"]["received"] == 1 < capped_discovery["catalog"]["total"]
    discovered = run_cli(configuration, token, "--discover")
    assert discovered["status"] == "discovered" and discovered["catalog"]["status"] == "complete"
    available = run_cli(configuration, instances_only["token"], "--discover")
    assert available["status"] == "discovered"
    assert available["missingTools"] == ["describe_ontology", "get_type"]
    assert available["catalog"] == {"status": "unavailable", "reason": "TOOL_NOT_DISCOVERED"}

    config = consume_client.Connection.read(configuration)
    with pytest.raises(consume_client.ClientFailure) as denied:
        async with consume_client.connect(config, token) as (client, _):
            await client.initialize()
            assert "get_object" in await consume_client.discover(client)
            assert profile.req("DELETE", f"/tokens/{consumer['tokenId']}").status_code == 200
            await consume_client.call(
                client, "get_object", {"objectType": "LibraryBranch", "primaryKey": "BR-A"}
            )
    assert denied.value.error["layer"] == "http"
    assert denied.value.error["code"] == "TOKEN_INVALID"
    assert denied.value.error["recovery"] == {"action": "reauthenticate", "retryable": False}
    assert denied.value.error["status"] == 401
    assert denied.value.error["requestId"] != "—"


@pytest.mark.asyncio
async def test_catalog_pages_use_only_advertised_parameters(monkeypatch):
    tool = types.Tool(
        name="describe_ontology",
        input_schema={"type": "object", "properties": {"cursor": {}, "pageSize": {}}},
    )

    def result(name, next_cursor):
        return {
            "data": {"items": [{"apiName": name}], "total": 2, "nextCursor": next_cursor},
            "readContext": {},
            "requestId": "fixture-request",
            "warnings": [],
        }

    query = AsyncMock(side_effect=[result("A", "next"), result("B", None)])
    monkeypatch.setattr(consume_client, "call", query)
    metadata, payloads = await consume_client.pages(
        None, tool, {"kind": "objectType"}, field=None, size=1, limit=2
    )
    assert metadata["status"] == "complete" and metadata["received"] == 2
    assert [payload["data"]["items"][0]["apiName"] for payload in payloads] == ["A", "B"]
    assert [call.args[2] for call in query.await_args_list] == [
        {"kind": "objectType", "pageSize": 1},
        {"kind": "objectType", "pageSize": 1, "cursor": "next"},
    ]

    tool.input_schema["properties"] = {}
    query.reset_mock(side_effect=True)
    query.return_value = result("A", "next")
    metadata, _ = await consume_client.pages(
        None, tool, {"kind": "objectType"}, field=None, size=1, limit=2
    )
    assert metadata["status"] == "paging_unavailable" and metadata["received"] == 1
    assert query.await_args.args[2] == {"kind": "objectType"}
