import json

import httpx
import pytest

from server.agent.model_probe import probe_models


@pytest.mark.asyncio
async def test_probe_checks_real_tool_calls_and_does_not_echo_upstream_errors():
    def upstream(request):
        if request.method == "GET":
            assert request.url.path == "/v1/models"
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "works",
                            "effort": {
                                "supported_levels": ["none", "weird", "high", "high"],
                                "default_level": "high",
                            },
                        }
                    ]
                },
            )
        body = json.loads(request.content)
        assert request.url.path == "/v1/chat/completions"
        assert request.headers["Authorization"] == "Bearer probe-only"
        assert body["messages"] == [{"role": "user", "content": "Call connection_check once."}]
        assert [t["function"]["name"] for t in body["tools"]] == ["connection_check"]
        mid = body["model"]
        if mid == "missing":
            return httpx.Response(404, json={"error": {"code": "model_not_found"}})
        if mid == "denied":
            return httpx.Response(403, json={"error": "Bad api key: probe-only"})
        if mid == "redirect":
            return httpx.Response(307, headers={"location": "https://elsewhere.test"})
        if mid == "down":
            raise httpx.ConnectError("unreachable")
        calls = (
            [{"function": {"name": "connection_check", "arguments": "{}"}}]
            if mid == "works"
            else []
        )
        return httpx.Response(200, json={"choices": [{"message": {"tool_calls": calls}}]})

    async def probe(*models):
        return await probe_models(
            "https://models.example.test/v1",
            "probe-only",
            "openaiCompatible",
            list(models),
            transport=httpx.MockTransport(upstream),
        )

    result = await probe("works", "text", "missing")
    assert result["connection"]["status"] == "ok"
    assert [row["status"] for row in result["models"]] == ["ok", "toolsUnsupported", "notFound"]
    assert result["models"][0]["reasoning"] == {"levels": ["off", "high"], "defaultLevel": "high"}
    for mid, status in (("denied", "authFailed"), ("redirect", "failed"), ("down", "unreachable")):
        result = await probe(mid, "works")
        assert result["connection"]["status"] == status
        assert all(row["status"] == "skipped" for row in result["models"])
        assert "probe-only" not in str(result)


@pytest.mark.asyncio
async def test_chat_only_gateway_still_passes_if_no_model_catalog():
    def upstream(request):
        if request.method == "GET":
            return httpx.Response(404)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {"message": {"tool_calls": [{"function": {"name": "connection_check"}}]}}
                ]
            },
        )

    result = await probe_models(
        "https://models.example.test/v1",
        "probe-only",
        "openaiCompatible",
        ["chat"],
        transport=httpx.MockTransport(upstream),
    )
    assert result["connection"]["status"] == result["models"][0]["status"] == "ok"
    assert "reasoning" not in result["models"][0]
