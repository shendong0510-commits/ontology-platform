"""验证MCP 接口在临时档案中的行为。"""

import socket

import httpx2
import pytest
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from tests.fixtures.http_host import error, success

from .test_protocol import CONSUME, issue, owner_switch, prepare, session


async def denied_initialize(live, profile, secret, surface, expected_status, expected_code):
    observed = []

    async def capture(response):
        await response.aread()
        observed.append((response.status_code, response.json().get("error", {}).get("code")))

    headers = {"X-Profile-Id": profile.name}
    if secret is not None:
        headers["Authorization"] = "Bearer " + secret
    with pytest.raises(ExceptionGroup):
        async with httpx2.AsyncClient(
            headers=headers, trust_env=False, timeout=5, event_hooks={"response": [capture]}
        ) as http:
            async with streamable_http_client(
                f"http://127.0.0.1:{live.port}/mcp/{surface}",
                http_client=http,
            ) as (read, write):
                async with ClientSession(read, write, read_timeout_seconds=5) as client:
                    await client.initialize()
    assert observed and observed[0] == (expected_status, expected_code), observed


@pytest.mark.asyncio
async def test_mcp_official_auth_revocation_expiry_and_persisted_owner_switch(mcp_live):
    live = mcp_live
    profile, store, _, scope, consumer, modeler = prepare(live)
    await denied_initialize(live, profile, modeler["token"], "model", 403, "MCP_MODEL_DISABLED")
    for surface in ("consume", "model"):
        await denied_initialize(live, profile, None, surface, 401, "TOKEN_INVALID")
        await denied_initialize(live, profile, "invalid", surface, 401, "TOKEN_INVALID")
        for secret in (
            profile.operator,
            profile.reviewer,
            modeler["token"] if surface == "consume" else consumer["token"],
        ):
            await denied_initialize(live, profile, secret, surface, 403, "MCP_ROLE_FORBIDDEN")
    assert owner_switch(live, profile, "on")["modelMcpEnabled"]
    live.stop()
    live.start()
    assert owner_switch(live, profile, "status")["modelMcpEnabled"]
    async with session(live, profile, modeler, "model") as (_, init, tools, _):
        assert len(tools) == 4 and init.protocol_version == "2025-11-25"
    # A second profile stays off; enabling one profile cannot turn on another.
    other = live.archive("other")
    other_modeler = issue(other, "modelerMcp", ["models:read"])
    await denied_initialize(live, other, other_modeler["token"], "model", 403, "MCP_MODEL_DISABLED")
    revoked = issue(profile, "consumer", ["metadata:read", "instances:read"], scope)
    with pytest.raises(ExceptionGroup):
        async with session(live, profile, revoked) as (client, _, _, _):
            success(profile.req("DELETE", "/tokens/" + revoked["tokenId"]))
            await client.list_tools()
    await denied_initialize(live, profile, revoked["token"], "consume", 401, "TOKEN_INVALID")
    expired = issue(profile, "consumer", ["metadata:read"], scope, ttlSeconds=1)
    expired_model = issue(profile, "modelerMcp", ["models:read"], ttlSeconds=1)
    live.advance(2)
    await denied_initialize(live, profile, expired["token"], "consume", 401, "TOKEN_INVALID")
    await denied_initialize(live, profile, expired_model["token"], "model", 401, "TOKEN_INVALID")
    success(profile.req("DELETE", "/tokens/" + modeler["tokenId"]))
    await denied_initialize(live, profile, modeler["token"], "model", 401, "TOKEN_INVALID")
    assert owner_switch(live, profile, "off")["modelMcpEnabled"] is False
    live.stop()
    live.start()
    fresh = issue(profile, "modelerMcp", ["models:read"])
    await denied_initialize(live, profile, fresh["token"], "model", 403, "MCP_MODEL_DISABLED")
    async with session(live, profile, consumer) as (_, _, tools, _):
        assert set(tools) == CONSUME


def raw_headers(profile):
    return {
        "X-Profile-Id": profile.name,
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
    }


def initialize_raw(live, profile, grant, surface="consume"):
    response = live.req(
        "POST",
        "/mcp/" + surface,
        token=grant["token"],
        headers=raw_headers(profile),
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "clientInfo": {"name": "raw-negative-probe", "version": "1"},
                "capabilities": {},
            },
        },
    )
    assert response.status_code == 200, response.text
    headers = {
        **raw_headers(profile),
        "Mcp-Session-Id": response.headers["mcp-session-id"],
        "Mcp-Protocol-Version": response.json()["result"]["protocolVersion"],
    }
    notified = live.req(
        "POST",
        "/mcp/" + surface,
        token=grant["token"],
        headers=headers,
        json={"jsonrpc": "2.0", "method": "notifications/initialized"},
    )
    assert notified.status_code == 202
    return headers


def test_mcp_raw_http_protocol_host_origin_and_session_negatives(mcp_live):
    live = mcp_live
    profile, store, _, scope, consumer, modeler = prepare(live)
    headers = raw_headers(profile)
    error(
        live.req(
            "POST",
            "/mcp/consume",
            headers={"Content-Type": "application/json"},
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        ),
        401,
        "TOKEN_INVALID",
    )
    get = live.req("GET", "/mcp/consume", token=consumer["token"], headers=headers)
    assert get.status_code == 405 and get.headers["allow"] == "POST, DELETE"
    rows = []
    for content in ("{", '{"jsonrpc":"2.0","id":1}', "[]"):
        response = live.req(
            "POST", "/mcp/consume", token=consumer["token"], headers=headers, content=content
        )
        assert response.status_code == 400
        assert response.json()["error"]["code"] in {-32700, -32600, -32602}
        assert "jsonrpc" in response.json()
        rows.append(
            {
                "case": "malformed",
                "status": response.status_code,
                "rpcCode": response.json()["error"]["code"],
            }
        )
    for extra, content, status, code in [
        ({}, b" " * (2 * 1024 * 1024 + 1), 413, "BODY_TOO_LARGE"),
        ({"Content-Type": "text/plain"}, b"{}", 415, None),
        ({"Host": "attacker.example"}, b"{}", 421, "MCP_HOST_INVALID"),
        ({"Host": f"127.0.0.1:{live.port + 1}"}, b"{}", 421, "MCP_HOST_INVALID"),
        ({"Origin": "https://attacker.example"}, b"{}", 403, "MCP_ORIGIN_INVALID"),
        ({"Origin": "null"}, b"{}", 403, "MCP_ORIGIN_INVALID"),
    ]:
        response = live.req(
            "POST",
            "/mcp/consume",
            token=consumer["token"],
            headers={**headers, **extra},
            content=content,
        )
        assert response.status_code == status, response.text
        if code:
            assert response.json()["error"]["code"] == code
        rows.append({"case": next(iter(extra), "bodySize"), "status": status, "code": code})
    response = live.req(
        "POST",
        "/mcp/consume",
        token=consumer["token"],
        headers=headers,
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    )
    assert response.status_code == 400 and "session" in response.text.lower()
    headers = initialize_raw(live, profile, consumer)
    for field in (
        "token",
        "reviewerId",
        "actorId",
        "forceMerge",
        "scopeRid",
        "resourceCeilingJson",
    ):
        response = live.req(
            "POST",
            "/mcp/consume",
            token=consumer["token"],
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 20,
                "method": "tools/list",
                "params": {"arguments": {field: "forged"}},
            },
        )
        error(response, 422, "SCHEMA_INVALID")
        rows.append({"case": "nonCallControlField", "field": field, "status": 422})
    response = live.req(
        "DELETE",
        "/mcp/consume",
        token=consumer["token"],
        headers=headers,
        json={"token": "forged"},
    )
    error(response, 400, "SCHEMA_INVALID")
    rows.append({"case": "deleteBody", "status": 400})
    intact = live.req(
        "POST",
        "/mcp/consume",
        token=consumer["token"],
        headers=headers,
        json={"jsonrpc": "2.0", "id": 21, "method": "tools/list"},
    )
    assert intact.status_code == 200 and "result" in intact.json()
    different = issue(profile, "consumer", ["metadata:read", "instances:read"], scope)
    response = live.req(
        "POST",
        "/mcp/consume",
        token=different["token"],
        headers=headers,
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    )
    assert response.status_code == 404
    unknown = live.req(
        "POST",
        "/mcp/consume",
        token=consumer["token"],
        headers=headers,
        json={"jsonrpc": "2.0", "id": 3, "method": "approve"},
    )
    assert unknown.json()["error"]["code"] == -32601
    for method in ("POST", "PUT", "PATCH"):
        response = live.req(
            method,
            "/api/v1/profiles/library/mcp/model",
            token=profile.operator,
            json={"enabled": True},
        )
        assert response.status_code in {404, 405}
    response = live.req(
        "POST",
        "/mcp/model?enabled=true",
        token=modeler["token"],
        headers=raw_headers(profile),
        json={"enabled": True},
    )
    error(response, 422, "SCHEMA_INVALID")
    assert owner_switch(live, profile, "status")["modelMcpEnabled"] is False
    deleted = live.req("DELETE", "/mcp/consume", token=consumer["token"], headers=headers)
    assert deleted.status_code == 200


def test_mcp_real_body_deadline_concurrency_and_session_caps(mcp_live):
    live = mcp_live
    profile, _, _, _, consumer, _ = prepare(live)
    sockets = []
    try:
        for _ in range(16):
            conn = socket.create_connection(("127.0.0.1", live.port), timeout=15)
            conn.sendall(
                (
                    f"POST /mcp/consume HTTP/1.1\r\nHost: 127.0.0.1:{live.port}\r\n"
                    f"Authorization: Bearer {consumer['token']}\r\nX-Profile-Id: {profile.name}\r\n"
                    "Content-Type: application/json\r\n"
                    "Accept: application/json, text/event-stream\r\n"
                    "Content-Length: 1000\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n"
                ).encode()
            )
            interim = conn.recv(4096)
            assert interim.startswith(b"HTTP/1.1 100"), interim
            conn.sendall(b"{")
            sockets.append(conn)
        busy = live.req(
            "POST", "/mcp/consume", token=consumer["token"], headers=raw_headers(profile), json={}
        )
        error(busy, 429, "MCP_BUSY")
        for conn in sockets:
            response = b""
            while True:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                response += chunk
            assert response.startswith(b"HTTP/1.1 408"), response[:150]
    finally:
        for conn in sockets:
            conn.close()
    sessions = [initialize_raw(live, profile, consumer) for _ in range(64)]
    response = live.req(
        "POST",
        "/mcp/consume",
        token=consumer["token"],
        headers=raw_headers(profile),
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "clientInfo": {"name": "capacity-probe", "version": "1"},
                "capabilities": {},
            },
        },
    )
    assert response.status_code == 503
    for headers in sessions:
        assert (
            live.req("DELETE", "/mcp/consume", token=consumer["token"], headers=headers).status_code
            == 200
        )
