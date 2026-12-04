"""验证MCP 接口在临时档案中的行为。"""

import json
import os
import subprocess
import sys
from contextlib import asynccontextmanager
from copy import deepcopy

import httpx2
import pytest
from jsonschema import Draft202012Validator
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from server.api.error_recovery import error_payload
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft, object_doc, replace_op
from tests.fixtures.http_host import ROOT, error, success
from tests.fixtures.untrusted_text import INJECTION

CONSUME = {
    "describe_ontology",
    "get_type",
    "search_objects",
    "find_objects",
    "aggregate_objects",
    "get_object",
    "traverse_link",
    "list_saved_object_sets",
    "get_saved_object_set",
}
MODEL = {"describe_model", "validate_changeset", "create_model_proposal", "get_model_proposal"}


def issue(profile, role, operations, scope=None, **extra):
    body = {"role": role, "operations": operations, **extra}
    if scope:
        body["scopeRid"] = scope["rid"]
    return success(profile.req("POST", "/tokens", json=body), 201)


def owner_switch(live, profile, setting):
    result = subprocess.run(
        [
            sys.executable,
            "-B",
            "-m",
            "server.mcp.owner",
            profile.name,
            "--data-root",
            str(live.root),
            "--model",
            setting,
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env={**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
    )
    assert result.returncode == 0, result.stderr + result.stdout
    return json.loads(result.stdout)


def prepare(live):
    profile = live.archive()
    definitions, bindings = library_bindings()
    book = next(d for d in definitions if d["apiName"] == "BookItem")
    next(p for p in book["properties"] if p["apiName"] == "aliasesText")["apiName"] = "aliases"
    book_binding = next(b for b in bindings if b["target"] == "BookItem")
    mapping = book_binding["propertyMappings"]
    mapping["aliases"] = mapping.pop("aliasesText")
    for doc in definitions:
        doc["description"] = INJECTION
        doc["aliases"] = [INJECTION]
    profile.publish(draft(definitions))
    store = live.manager.open(profile.name)
    load_assets(store)
    change_source(store, "books", "set-value", column="name", row=0, value=INJECTION)
    change_source(
        store, "books", "set-value", column="aliases_text", row=0, value=[INJECTION, INJECTION]
    )
    scope = consumer_scope(definitions)
    profile.publish(draft(bindings + [scope], 1))
    consumer = issue(profile, "consumer", ["metadata:read", "instances:read"], scope)
    modeler = issue(
        profile, "modelerMcp", ["metadata:read", "models:read", "models:propose", "models:validate"]
    )
    return profile, store, definitions, scope, consumer, modeler


@asynccontextmanager
async def session(live, profile, grant, surface="consume"):
    seen = {"methods": [], "sessionIds": [], "versions": []}

    async def response_hook(response):
        if "mcp-session-id" in response.headers:
            seen["sessionIds"].append(response.headers["mcp-session-id"])

    async def request_hook(request):
        seen["methods"].append(request.method)
        if "mcp-protocol-version" in request.headers:
            seen["versions"].append(request.headers["mcp-protocol-version"])

    async with httpx2.AsyncClient(
        headers={"Authorization": "Bearer " + grant["token"], "X-Profile-Id": profile.name},
        timeout=15,
        trust_env=False,
        event_hooks={"request": [request_hook], "response": [response_hook]},
    ) as http:
        async with streamable_http_client(
            f"http://127.0.0.1:{live.port}/mcp/{surface}",
            http_client=http,
        ) as (read, write):
            async with ClientSession(read, write, read_timeout_seconds=15) as client:
                initialized = await client.initialize()
                tools = {t.name: t for t in (await client.list_tools()).tools}
                yield client, initialized, tools, seen
    assert "DELETE" in seen["methods"]


async def call(client, tools, name, arguments, code=None):
    result = await client.call_tool(name, arguments)
    assert len(result.content) == 1 and result.content[0].type == "text"
    payload = json.loads(result.content[0].text)
    assert payload == result.structured_content
    assert result.is_error == (code is not None), payload
    if name in tools:
        Draft202012Validator(tools[name].output_schema).validate(payload)
    if code:
        assert payload["error"]["code"] == code, payload
    return payload


@pytest.mark.asyncio
async def test_single_type_object_pages_are_interchangeable_with_rest(mcp_live):
    profile, _, _, _, consumer, _ = prepare(mcp_live)
    object_type = "LoanRecord"
    path = f"/api/v1/profiles/{profile.name}/objects/{object_type}/search"
    query = {
        "pageSize": 1,
        "sort": [{"property": "pagesRead", "direction": "desc"}],
        "select": ["id"],
    }

    def rest_search(body):
        return success(mcp_live.req("POST", path, token=consumer["token"], json=body))

    async with session(mcp_live, profile, consumer) as (client, _, tools, _):
        rest_response = mcp_live.req("POST", path, token=consumer["token"], json=query)
        rest_first = success(rest_response)
        mcp_envelope = await call(
            client, tools, "search_objects", {"objectType": object_type, "query": query}
        )
        mcp_first = mcp_envelope["data"]
        assert rest_first["nextCursor"] and mcp_first["nextCursor"]
        assert {**rest_first, "nextCursor": None} == {**mcp_first, "nextCursor": None}
        assert mcp_envelope["readContext"] == mcp_first["readContext"]
        assert mcp_envelope["readContext"] == rest_response.json()["readContext"]
        assert mcp_envelope["warnings"] == rest_response.json()["warnings"]
        primary_key = mcp_first["items"][0]["primaryKey"]
        assert mcp_first["items"][0]["objectRef"] == {
            "objectType": object_type,
            "primaryKey": primary_key,
            "href": f"/p/{profile.name}/objects?type={object_type}&pk={primary_key}&view=full",
        }

        rest_second = rest_search({**query, "cursor": mcp_first["nextCursor"]})
        mcp_second = (
            await call(
                client,
                tools,
                "search_objects",
                {"objectType": object_type, "query": {**query, "cursor": rest_first["nextCursor"]}},
            )
        )["data"]
        assert rest_second == mcp_second
        assert rest_second["nextCursor"] is None and rest_second["total"] == 2
        assert rest_second["items"][0]["properties"] == {"id": "LN-100"}

        # The relation filter uses the same negotiated tool and request schema as ordinary search.
        related = {"filter": {"related": {"side": "branch", "quantifier": "any", "filter": None}}}
        related_result = await call(
            client, tools, "search_objects", {"objectType": object_type, "query": related}
        )
        assert related_result["data"] == rest_search(related)
        assert related_result["data"]["total"] == 2
        catalog = await call(client, tools, "describe_ontology", {"includeCapabilities": True})
        limits = catalog["data"]["capabilities"]["search"]
        assert limits["relationFilters"] is True
        assert limits["relationQuantifiers"] == ["any", "none"]
        assert (
            limits["maxRelationDepth"],
            limits["maxRelationTypes"],
            limits["maxRelationPairs"],
        ) == (2, 10, 100_000)

        metadata = f"/api/v1/profiles/{profile.name}/metadata/resources"
        actions = mcp_live.req(
            "GET",
            metadata,
            token=consumer["token"],
            params={"kind": "actionType"},
        )
        assert success(actions)["items"] == []
        unsupported = mcp_live.req(
            "GET",
            metadata,
            token=consumer["token"],
            params={"kind": "unsupportedKind"},
        )
        assert error(unsupported, 422, "RESOURCE_KIND_DISABLED")["recovery"] == {
            "action": "use_supported_operation",
            "retryable": False,
        }
        mcp_live.advance(601)
        expired = {**query, "cursor": rest_first["nextCursor"]}
        rest_refusal = error(
            mcp_live.req("POST", path, token=consumer["token"], json=expired), 422, "CURSOR_INVALID"
        )
        mcp_refusal = await call(
            client,
            tools,
            "search_objects",
            {"objectType": object_type, "query": expired},
            "CURSOR_INVALID",
        )
        assert mcp_refusal["error"] == rest_refusal
        assert rest_refusal["recovery"] == {"action": "restart_pagination", "retryable": False}


@pytest.mark.asyncio
async def test_aggregate_consume_contract_matches_rest(mcp_live):
    profile, _, definitions, _, consumer, _ = prepare(mcp_live)
    path = f"/api/v1/profiles/{profile.name}/objects/LoanRecord/aggregate"
    query = {
        "filter": {"related": {"side": "branch", "quantifier": "any", "filter": None}},
        "groupBy": [{"via": ["branch"], "property": "name"}],
        "evidence": {"sample": 1},
        "metrics": [{"op": "sum", "property": "pagesRead"}],
    }
    body = {"objectType": "LoanRecord", "query": query}
    async with session(mcp_live, profile, consumer) as (client, _, tools, _):
        result = await call(client, tools, "aggregate_objects", body)
        rest = mcp_live.req("POST", path, token=consumer["token"], json=query)
        assert result["data"] == success(rest)
        assert result["readContext"] == rest.json()["readContext"]
        assert result["data"]["matchedCount"] == 2
        assert all(g["sample"] and g["sampleComplete"] for g in result["data"]["groups"])

    scope = consumer_scope(definitions, name="AggregateIdOnly")
    scope["properties"]["LoanRecord"] = ["id"]
    profile.publish(draft([scope], 2))
    limited = issue(profile, "consumer", ["instances:read"], scope)
    async with session(mcp_live, profile, limited) as (client, _, tools, _):
        result = await call(client, tools, "aggregate_objects", body, "QUERY_SELECT_FIELDS")
        rest = mcp_live.req("POST", path, token=limited["token"], json=query)
        assert result["error"] == error(rest, 422, "QUERY_SELECT_FIELDS")


@pytest.mark.asyncio
async def test_saved_object_sets_are_private_and_read_only_over_mcp(mcp_live):
    profile, _, definitions, _, owner, _ = prepare(mcp_live)
    path = f"/api/v1/profiles/{profile.name}/saved-object-sets"
    condition = {"related": {"side": "branch", "quantifier": "any", "filter": None}}
    created = success(
        mcp_live.req(
            "POST",
            path,
            token=owner["token"],
            json={
                "name": "有关联分馆的订单",
                "objectType": "LoanRecord",
                "query": {"filter": condition},
            },
        ),
        201,
    )
    location = f"{path}/{created['id']}"
    async with session(mcp_live, profile, owner) as (client, _, tools, _):
        assert {"list_saved_object_sets", "get_saved_object_set"} <= set(tools)
        assert {"create_saved_object_set", "delete_saved_object_set"}.isdisjoint(tools)
        listing = await call(client, tools, "list_saved_object_sets", {})
        assert listing["data"] == success(mcp_live.req("GET", path, token=owner["token"]))
        detail = await call(client, tools, "get_saved_object_set", {"id": created["id"]})
        rest = mcp_live.req("GET", location, token=owner["token"])
        assert detail["data"] == success(rest)
        assert detail["data"]["query"]["filter"] == condition

    same_scope = consumer_scope(definitions)
    other = issue(profile, "consumer", ["instances:read"], same_scope)
    async with session(mcp_live, profile, other) as (client, _, tools, _):
        denied = await call(
            client, tools, "get_saved_object_set", {"id": created["id"]}, "RESOURCE_NOT_FOUND"
        )
        rest = mcp_live.req("GET", location, token=other["token"])
        assert denied["error"] == error(rest, 404, "RESOURCE_NOT_FOUND")


def test_mcp_timeout_recovery_never_replays_persistent_work():
    timeout = DomainError("MCP_TIMEOUT", "测试超时", 408)
    assert error_payload(timeout, "server-id")["error"]["recovery"] == {
        "action": "check_request_status",
        "retryable": False,
        "outcome": "unknown",
    }
    assert error_payload(timeout, "server-id", tool_writes=False)["error"]["recovery"] == {
        "action": "retry_read",
        "retryable": True,
        "outcome": "rolled_back",
    }
    assert error_payload(timeout, "server-id", tool_writes=True)["error"]["recovery"] == {
        "action": "verify_proposal",
        "retryable": False,
        "outcome": "rolled_back",
    }


@pytest.mark.asyncio
async def test_mcp_official_nine_tools_and_human_gate(mcp_live):
    live = mcp_live
    profile, store, definitions, scope, consumer, modeler = prepare(live)
    before = success(profile.req("GET", "/metadata/graph"))
    with store.read() as db:
        initial_drafts = db.execute("SELECT count(*) FROM changesets").fetchone()[0]
    tool_contracts, protocols = {}, {}
    async with session(live, profile, consumer) as (client, init, tools, seen):
        assert set(tools) == CONSUME
        assert init.protocol_version == "2025-11-25"
        assert init.capabilities.tools is not None
        protocols["consume"] = init.model_dump(mode="json", by_alias=True)
        tool_contracts["consume"] = [
            t.model_dump(mode="json", by_alias=True) for t in tools.values()
        ]
        catalog = await call(client, tools, "describe_ontology", {"kind": "objectType"})
        assert catalog["data"]["total"] == 3
        assert catalog["data"].pop("guidance") == {
            "scope": scope["apiName"],
            "text": scope["description"],
            "scopeVersion": 1,
        }
        assert catalog["data"] == success(
            live.req(
                "GET",
                f"/api/v1/profiles/{profile.name}/metadata/resources?kind=objectType",
                token=consumer["token"],
            )
        )
        typ = await call(client, tools, "get_type", {"apiName": "BookItem"})
        assert typ["data"]["description"] == INJECTION
        assert typ["data"]["aliases"] == [INJECTION]
        link = await call(client, tools, "get_type", {"apiName": "LoanBook"})
        link_definition = next(d for d in definitions if d["apiName"] == "LoanBook")
        assert link["data"] == success(
            live.req(
                "GET",
                f"/api/v1/profiles/{profile.name}/metadata/resources/{link_definition['rid']}",
                token=consumer["token"],
            )
        )
        objects = await call(
            client, tools, "search_objects", {"objectType": "BookItem", "query": {}}
        )
        key = objects["data"]["items"][0]["primaryKey"]
        obj = await call(client, tools, "get_object", {"objectType": "BookItem", "primaryKey": key})
        assert any(x["properties"]["name"] == INJECTION for x in objects["data"]["items"])
        assert any(
            x["properties"]["aliases"] == [INJECTION, INJECTION] for x in objects["data"]["items"]
        )
        linked = await call(
            client,
            tools,
            "traverse_link",
            {"object": {"objectType": "BookItem", "primaryKey": key}, "side": "loans", "page": {}},
        )
        assert linked["data"]["total"] >= 1
        assert "provenance" not in obj["data"]
        assert seen["sessionIds"]
    owner_switch(live, profile, "on")
    async with session(live, profile, modeler, "model") as (client, init, tools, _):
        assert set(tools) == MODEL
        protocols["model"] = init.model_dump(mode="json", by_alias=True)
        tool_contracts["model"] = [t.model_dump(mode="json", by_alias=True) for t in tools.values()]
        await call(client, tools, "describe_model", {"q": "BookItem", "kind": "objectType"})
        candidate = object_doc("McpCandidate")
        candidate["description"] = INJECTION
        proposed_draft = draft([candidate], 2)
        with store.read() as db:
            initial_audits = db.execute("SELECT count(*) FROM audit_events").fetchone()[0]
        preview = await call(client, tools, "validate_changeset", {"draft": proposed_draft})
        assert preview["data"]["validation"]["valid"]
        assert preview["data"]["persisted"] is False
        with store.read() as db:
            assert db.execute("SELECT count(*) FROM changesets").fetchone()[0] == initial_drafts
            assert db.execute("SELECT count(*) FROM audit_events").fetchone()[0] == initial_audits
        created = (await call(client, tools, "create_model_proposal", {"draft": proposed_draft}))[
            "data"
        ]
        assert created["persisted"] and created["changeSet"]["source"] == "mcp"
        assert created["changeSet"]["actorId"] == modeler["actorId"]
        proposal, report = created["proposal"], created["validation"]
        fetched = (await call(client, tools, "get_model_proposal", {"id": proposal["id"]}))["data"]
        assert fetched["proposal"]["status"] == "in_review" and fetched["diff"]["diff"]
        assert success(profile.req("GET", "/metadata/graph")) == before
        path = f"/api/v1/profiles/{profile.name}"
        review_body = {
            "base_version": 2,
            "digest": report["digest"],
            "decision": "approve",
            "acknowledgedWarnings": [
                r["id"]
                for r in report["ledger"]
                if r["severity"] == "Warning" and r["status"] == "failed"
            ],
        }
        for suffix, body in [
            (f"/proposals/{proposal['id']}/reviews", review_body),
            (f"/proposals/{proposal['id']}/merge", {"base_version": 2, "digest": report["digest"]}),
            ("/tokens", {"role": "operator", "operations": []}),
            ("/model-providers/no", {}),
        ]:
            error(
                live.req(
                    "PUT" if "providers" in suffix else "POST",
                    path + suffix,
                    token=modeler["token"],
                    json=body,
                ),
                403,
                "OPERATION_FORBIDDEN",
            )
        error(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 2, "digest": report["digest"]},
            ),
            409,
            "STATE_TRANSITION_INVALID",
        )
        success(
            profile.req(
                "POST", f"/proposals/{proposal['id']}/reviews", role="reviewer", json=review_body
            )
        )
        assert success(profile.req("GET", "/metadata/graph")) == before
        success(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 2, "digest": report["digest"]},
            )
        )
        assert (
            success(profile.req("GET", "/metadata/object-types/McpCandidate"))["description"]
            == INJECTION
        )
    for group in tool_contracts.values():
        for tool in group:
            assert not any(
                word in tool["name"] for word in ("approve", "merge", "execute", "token")
            )
            assert tool["inputSchema"]["additionalProperties"] is False
            assert tool["outputSchema"]["additionalProperties"] is False
            assert any("\u4e00" <= c <= "\u9fff" for c in tool["description"])


@pytest.mark.asyncio
async def test_mcp_scope_fields_operations_match_rest(mcp_live):
    live = mcp_live
    profile, store, definitions, scope, full, _ = prepare(live)
    small = deepcopy(scope)
    small["objectTypes"].remove("LibraryBranch")
    small["linkTypes"].remove("BranchLoans")
    small["properties"]["LoanRecord"] = ["id", "bookId"]
    small["properties"].pop("LibraryBranch")
    profile.publish(
        {
            "base_version": 2,
            "summary": "示意缩范围",
            "operations": [replace_op(small)],
            "observations": [],
        }
    )
    path = f"/api/v1/profiles/{profile.name}"
    rows = []
    async with session(live, profile, full) as (client, _, tools, _):
        for name, args, rest_method, suffix, body, code, status in [
            (
                "get_type",
                {"apiName": "BookItem"},
                "GET",
                "/metadata/object-types/BookItem",
                None,
                None,
                200,
            ),
            (
                "get_type",
                {"apiName": "LibraryBranch"},
                "GET",
                "/metadata/object-types/LibraryBranch",
                None,
                "RESOURCE_NOT_FOUND",
                404,
            ),
            (
                "get_type",
                {"apiName": "LoanRecord"},
                "GET",
                "/metadata/object-types/LoanRecord",
                None,
                None,
                200,
            ),
            (
                "get_object",
                {"objectType": "LoanRecord", "primaryKey": "LN-100"},
                "GET",
                "/objects/LoanRecord/LN-100",
                None,
                None,
                200,
            ),
            (
                "search_objects",
                {"objectType": "LibraryBranch", "query": {}},
                "POST",
                "/objects/LibraryBranch/search",
                {},
                "RESOURCE_NOT_FOUND",
                404,
            ),
            (
                "search_objects",
                {"objectType": "LoanRecord", "query": {"select": ["pagesRead"]}},
                "POST",
                "/objects/LoanRecord/search",
                {"select": ["pagesRead"]},
                "QUERY_SELECT_FIELDS",
                422,
            ),
            (
                "traverse_link",
                {
                    "object": {"objectType": "LoanRecord", "primaryKey": "LN-100"},
                    "side": "branch",
                },
                "GET",
                "/objects/LoanRecord/LN-100/links/branch",
                None,
                "RESOURCE_NOT_FOUND",
                404,
            ),
            (
                "traverse_link",
                {
                    "object": {"objectType": "LoanRecord", "primaryKey": "LN-100"},
                    "side": "book",
                },
                "GET",
                "/objects/LoanRecord/LN-100/links/book",
                None,
                None,
                200,
            ),
        ]:
            mcp = await call(client, tools, name, args, code)
            rest = live.req(
                rest_method,
                path + suffix,
                token=full["token"],
                **({"json": body} if body is not None else {}),
            )
            if code:
                assert error(rest, status, code) == mcp["error"]
            else:
                assert success(rest) == mcp["data"]
                if name == "get_object":
                    assert set(mcp["data"]["properties"]) == {"id", "bookId"}
                    assert mcp["data"]["title"] == "LN-100"
            rows.append(
                {"tool": name, "arguments": args, "status": status, "code": code, "restEqual": True}
            )
    for operations, expected in [
        (["metadata:read"], {"describe_ontology", "get_type"}),
        (
            ["instances:read"],
            {
                "find_objects",
                "search_objects",
                "aggregate_objects",
                "get_object",
                "traverse_link",
                "list_saved_object_sets",
                "get_saved_object_set",
            },
        ),
    ]:
        grant = issue(profile, "consumer", operations, small)
        async with session(live, profile, grant) as (client, _, tools, _):
            assert set(tools) == expected
            denied = "get_object" if "metadata:read" in operations else "get_type"
            args = (
                {"objectType": "BookItem", "primaryKey": "BK-001"}
                if denied == "get_object"
                else {"apiName": "BookItem"}
            )
            await call(client, tools, denied, args, "OPERATION_FORBIDDEN")
            rest = live.req(
                "GET",
                path
                + (
                    "/objects/BookItem/BK-001"
                    if denied == "get_object"
                    else "/metadata/object-types/BookItem"
                ),
                token=grant["token"],
            )
            error(rest, 403, "OPERATION_FORBIDDEN")
            rows.append(
                {"operations": operations, "toolNames": sorted(tools), "denialMatchesREST": True}
            )
    for docs, label, expected in (
        (
            [],
            "EmptyDiscover",
            {"describe_ontology", "list_saved_object_sets", "get_saved_object_set"},
        ),
        (
            [d for d in definitions if d["apiName"] == "BookItem"],
            "NoLinkDiscover",
            CONSUME - {"traverse_link"},
        ),
    ):
        discovery_scope = consumer_scope(docs, name=label)
        head = profile.req("GET", "/metadata/graph").json()["readContext"]["ontologyVersion"]
        profile.publish(draft([discovery_scope], head))
        grant = issue(profile, "consumer", ["metadata:read", "instances:read"], discovery_scope)
        async with session(live, profile, grant) as (_, _, tools, _):
            assert set(tools) == expected
            rows.append({"scopeCase": label, "toolNames": sorted(tools), "typeFiltered": True})


@pytest.mark.asyncio
async def test_mcp_packages_baselines_claims_and_tool_denials(mcp_live):
    live = mcp_live
    profile, store, _, scope, consumer, modeler = prepare(live)
    owner_switch(live, profile, "on")
    with store.read() as db:
        before = fingerprint(
            [list(r) for r in db.execute("SELECT rid,hash FROM resources ORDER BY rid")]
        )
    rows = []
    async with session(live, profile, modeler, "model") as (client, _, tools, _):
        candidate = draft([object_doc("UnsafeCandidate")], 2)
        cases = []
        for field in ("token", "reviewerId", "forceMerge", "scopeRid", "actorId"):
            cases.append(({"draft": candidate, field: "forged"}, "SCHEMA_INVALID"))
        no_base = deepcopy(candidate)
        no_base.pop("base_version")
        cases.append(({"draft": no_base}, "SCHEMA_INVALID"))
        unknown = deepcopy(candidate)
        unknown["operations"][0]["resourceKind"] = "unsupportedKind"
        unknown["operations"][0]["value"]["kind"] = "unsupportedKind"
        cases.append(({"draft": unknown}, "RESOURCE_KIND_DISABLED"))
        unsafe = draft([scope], 2)
        cases.append(({"draft": unsafe}, "OPERATION_FORBIDDEN"))
        nested = deepcopy(candidate)
        nested["operations"][0]["value"]["reviewerId"] = "forged"
        cases.append(({"draft": nested}, "SCHEMA_INVALID"))
        protected = deepcopy(candidate)
        protected["operations"][0]["value"]["protected"] = True
        cases.append(({"draft": protected}, "OPERATION_FORBIDDEN"))
        current = success(profile.req("GET", "/metadata/object-types/BookItem"))
        for field, replacement in (
            ("owner", "forged-team"),
            ("apiName", "RenamedByMachine"),
            ("protected", True),
        ):
            edited = deepcopy(current)
            edited[field] = replacement
            cases.append(
                (
                    {
                        "draft": {
                            "base_version": 2,
                            "summary": "示意禁止机器改保护信息",
                            "operations": [replace_op(edited)],
                            "observations": [],
                        }
                    },
                    "OPERATION_FORBIDDEN",
                )
            )
        deletion = replace_op(current)
        deletion["op"] = "deleteResource"
        deletion.pop("value")
        cases.append(
            (
                {
                    "draft": {
                        "base_version": 2,
                        "summary": "示意禁止机器删除",
                        "operations": [deletion],
                        "observations": [],
                    }
                },
                "OPERATION_FORBIDDEN",
            )
        )
        omitted = deepcopy(current)
        omitted["properties"] = [p for p in omitted["properties"] if p["apiName"] != "code"]
        cases.append(
            (
                {
                    "draft": {
                        "base_version": 2,
                        "summary": "示意禁止替换时隐式删属性",
                        "operations": [replace_op(omitted)],
                        "observations": [],
                    }
                },
                "OPERATION_FORBIDDEN",
            )
        )
        for args, code in cases:
            await call(client, tools, "create_model_proposal", args, code)
            rows.append(
                {
                    "arguments": args,
                    "expectedCode": code,
                    "refused": True,
                    "claimsAreSynthetic": True,
                }
            )
        # A malformed resource produces the very same rule ledger used by REST validation.
        bad = deepcopy(candidate)
        bad["operations"][0]["value"]["unexpected"] = True
        failure = await call(
            client, tools, "create_model_proposal", {"draft": bad}, "VALIDATION_FAILED"
        )
        malformed_rid = deepcopy(candidate)
        malformed_rid["operations"][0]["value"]["rid"] = ["not-a-resource-id"]
        await call(
            client, tools, "create_model_proposal", {"draft": malformed_rid}, "VALIDATION_FAILED"
        )
        details = failure["error"]["details"][0]
        assert details["ledger"] and details["changeSetId"]
        retained = success(profile.req("GET", "/changesets/" + details["changeSetId"]))
        assert retained["state"] == "invalid" and retained["source"] == "mcp"
        assert (
            success(profile.req("GET", "/validations/" + details["validationRun"]))["ledger"]
            == details["ledger"]
        )
        # A real current baseline is mandatory; stale baselines cannot be auto-overwritten.
        stale = draft([object_doc("StaleCandidate")], 0)
        await call(client, tools, "create_model_proposal", {"draft": stale}, "CHANGESET_STALE")
    path = f"/api/v1/profiles/{profile.name}"
    error(
        live.req("POST", path + "/changesets", token=modeler["token"], json=unsafe),
        403,
        "OPERATION_FORBIDDEN",
    )
    with store.read() as db:
        after = fingerprint(
            [list(r) for r in db.execute("SELECT rid,hash FROM resources ORDER BY rid")]
        )
    assert before == after
    async with session(live, profile, consumer) as (client, _, tools, _):
        from mcp.shared.exceptions import MCPError

        assert "preview_action" not in tools
        await call(
            client,
            tools,
            "preview_action",
            {"actionType": "AdjustUnits", "parameters": {}},
            "OPERATION_FORBIDDEN",
        )
        for name in (
            "approve",
            "merge",
            "execute",
            "create_model_proposal",
            "search_interface",
            "validate_action",
            "propose_action",
            "get_action_proposal",
        ):
            with pytest.raises(MCPError) as caught:
                await client.call_tool(name, {})
            assert caught.value.code == -32602
