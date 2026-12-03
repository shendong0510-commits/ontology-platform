"""Check the exact chat model and tool protocol without sending any profile data."""

import asyncio
from time import monotonic
from typing import Any

import httpx

from server.kernel.storage.clock import timestamp, utc_now

from .reasoning import gateway_reasoning

TOOL = {
    "type": "function",
    "function": {
        "name": "connection_check",
        "description": "Confirm tool calling.",
        "parameters": {"type": "object", "properties": {}},
    },
}


async def probe_models(
    url: str,
    key: str,
    kind: str,
    models: list[str],
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    slots = asyncio.Semaphore(4)
    async with httpx.AsyncClient(
        headers={"Authorization": "Bearer " + key},
        timeout=25,
        follow_redirects=False,
        transport=transport,
    ) as client:

        async def check(mid: str) -> tuple[str, dict[str, Any]]:
            async with slots:
                start = monotonic()
                request: dict[str, Any] = {
                    "model": mid,
                    "messages": [{"role": "user", "content": "Call connection_check once."}],
                    "tools": [TOOL],
                    "max_tokens": 64,
                }
                if kind == "deepseek":
                    request["thinking"] = {"type": "disabled"}
                try:
                    response = await client.post(url + "/chat/completions", json=request)
                except httpx.RequestError:
                    return "unreachable", {}
                ms = round((monotonic() - start) * 1000)
                row = {"modelId": mid, "latencyMs": ms}
                if response.status_code in {401, 403}:
                    return "authFailed", row
                try:
                    data = response.json()
                except ValueError:
                    data = None
                if not isinstance(data, dict):
                    return "failed", row
                if response.is_success:
                    choices = data.get("choices")
                    first = choices[0] if isinstance(choices, list) and choices else None
                    msg = first.get("message") if isinstance(first, dict) else None
                    calls = msg.get("tool_calls") if isinstance(msg, dict) else None
                    ok = isinstance(calls, list) and any(
                        isinstance(c, dict)
                        and isinstance(c.get("function"), dict)
                        and c["function"].get("name") == "connection_check"
                        for c in calls
                    )
                    if not isinstance(msg, dict):
                        return "failed", row
                    return "ok", {**row, "status": "ok" if ok else "toolsUnsupported"}
                error = data.get("error")
                detail = str(error).lower()
                if response.status_code in {400, 404, 422}:
                    if "model" in detail and any(
                        s in detail
                        for s in ("not found", "not_found", "does not exist", "unknown", "不存在")
                    ):
                        return "ok", {**row, "status": "notFound"}
                    if "tool" in detail or "function call" in detail:
                        return "ok", {**row, "status": "toolsUnsupported"}
                    if response.status_code != 404:
                        return "ok", {
                            **row,
                            "status": "failed",
                            "message": "服务未接受该模型的测试请求",
                        }
                return "failed", row

        # The first chat request checks the credential too. Some compatible gateways
        # serve chat completions without implementing a separate /models endpoint.
        connection, first_row = await check(models[0])
        rows = [first_row]
        if connection == "ok":
            for state, row in await asyncio.gather(*(check(mid) for mid in models[1:])):
                if state != "ok":
                    connection = state
                    break
                rows.append(row)
        if (
            kind == "openaiCompatible"
            and connection == "ok"
            and any(row.get("status") == "ok" for row in rows)
        ):
            # Model discovery is optional for chat-only gateways. A missing catalog
            # must not invalidate a successful call with tools.
            try:
                catalog = await client.get(url + "/models", timeout=3)
                data = catalog.json() if catalog.is_success else None
            except (httpx.RequestError, ValueError):
                data = None
            if isinstance(data, dict) and isinstance(data.get("data"), list):
                by_id = {
                    m["id"]: m
                    for m in data["data"]
                    if isinstance(m, dict) and isinstance(m.get("id"), str)
                }
                for row in rows:
                    if row.get("status") == "ok" and row["modelId"] in by_id:
                        row["reasoning"] = gateway_reasoning(by_id[row["modelId"]])
    status: dict[str, Any] = {"status": connection}
    if "latencyMs" in first_row:
        status["latencyMs"] = first_row["latencyMs"]
    if connection != "ok":
        rows = [{"modelId": mid, "status": "skipped"} for mid in models]
        status["message"] = {
            "authFailed": "认证失败，请检查 API Key 和服务商权限",
            "unreachable": "连接超时或服务地址不可达",
            "failed": "服务未返回有效的对话响应，请检查兼容接口地址",
        }[connection]
    return {"testedAt": timestamp(utc_now), "connection": status, "models": rows}
