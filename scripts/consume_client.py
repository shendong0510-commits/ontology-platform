"""Minimal external read-only client for the local Ontology Platform."""

import argparse
import asyncio
import getpass
import json
import logging
import os
import re
import sys
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode, urlsplit

import httpx2
from mcp import ClientSession, types
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.exceptions import MCPError

TOKEN_PLACEHOLDER = "Bearer <消费令牌>"
TOKEN_ENV = "ONTOLOGY_CONSUMER_TOKEN"
TOOLS = ("describe_ontology", "get_type", "search_objects", "get_object", "traverse_link")


class ClientFailure(Exception):
    def __init__(
        self,
        layer: str,
        code: str | int,
        message: str,
        *,
        recovery: dict[str, str | bool] | None = None,
        **details: str | int,
    ) -> None:
        super().__init__(message)
        self.error: dict[str, Any] = {"layer": layer, "code": code, "message": message, **details}
        if recovery is not None:
            self.error["recovery"] = recovery


@dataclass(frozen=True)
class Connection:
    endpoint: str
    profile: str

    @property
    def origin(self) -> str:
        return self.endpoint.removesuffix("/mcp/consume")

    @classmethod
    def read(cls, path: Path) -> "Connection":
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            endpoint = data["url"]
            headers = data["headers"]
            profile = headers["X-Profile-Id"]
            url = urlsplit(endpoint)
            if (
                set(data) == {"transport", "url", "headers"}
                and data["transport"] == "streamable-http"
                and set(headers) == {"Authorization", "X-Profile-Id"}
                and headers["Authorization"] == TOKEN_PLACEHOLDER
                and re.fullmatch(r"[a-z][a-z0-9-]{0,63}", profile)
                and url.hostname in {"127.0.0.1", "localhost"}
                and url.port
                and endpoint == f"http://{url.hostname}:{url.port}/mcp/consume"
            ):
                return cls(endpoint, profile)
        except (AttributeError, KeyError, OSError, TypeError, ValueError):
            pass
        raise ClientFailure(
            "config", "CONFIG_INVALID", "请从接口文档重新复制本机消费配置，保留凭据占位符。"
        )


def credential() -> str:
    raw = os.environ.get(TOKEN_ENV)
    if raw is None and sys.stdin.isatty():
        raw = getpass.getpass("消费令牌（隐藏输入）：")
    if not raw or not re.fullmatch(r"[A-Za-z0-9_-]{64}", raw.strip()):
        raise ClientFailure(
            "config", "TOKEN_REQUIRED", f"请粘贴消费令牌原文，或在当前进程提供 {TOKEN_ENV}。"
        )
    return raw.strip()


def safe_label(value: object, fallback: str) -> str:
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,48}", value):
        return value
    return fallback


def read_recovery(error: Any) -> dict[str, str | bool] | None:
    hint = error.get("recovery") if isinstance(error, dict) else None
    if not isinstance(hint, dict) or type(hint.get("retryable")) is not bool:
        return None
    action = safe_label(hint.get("action"), "")
    if not action:
        return None
    recovery = {"action": action, "retryable": hint["retryable"]}
    if hint.get("outcome") in ("rolled_back", "unknown"):
        recovery["outcome"] = hint["outcome"]
    return recovery


def http_failure(response: httpx2.Response, payload: Any) -> ClientFailure:
    error = payload.get("error") if isinstance(payload, dict) else None
    code = safe_label(
        error.get("code") if isinstance(error, dict) else None, f"HTTP_{response.status_code}"
    )
    request_id = safe_label(payload.get("requestId"), "—") if isinstance(payload, dict) else "—"
    message = {
        "TOKEN_INVALID": "令牌无效、已过期、已撤销或与档案不符。请核对配置或重新签发。",
        "MCP_ROLE_FORBIDDEN": "请使用从已合并范围签发的消费令牌。",
    }.get(code, "服务返回 HTTP 错误。请依据请求编号核对本机服务。")
    return ClientFailure(
        "http",
        code,
        message,
        recovery=read_recovery(error),
        status=response.status_code,
        requestId=request_id,
    )


def parse_failure(error: Exception) -> ClientFailure | None:
    if isinstance(error, ClientFailure):
        return error
    if isinstance(error, MCPError):
        return ClientFailure("protocol", error.code, "MCP 请求被拒绝。请核对协议与工具发现结果。")
    if isinstance(error, ExceptionGroup):
        for cause in error.exceptions:
            if failure := parse_failure(cause):
                return failure
    return None


@asynccontextmanager
async def connect(
    config: Connection, secret: str
) -> AsyncIterator[tuple[ClientSession, httpx2.AsyncClient]]:
    last_http_failure: ClientFailure | None = None

    async def observe(response: httpx2.Response) -> None:
        nonlocal last_http_failure
        # The SDK maps HTTP authentication failures into JSON-RPC errors. Keep
        # the status and request ID from the original POST. GET 405 is optional.
        if response.request.method == "POST" and response.url.path == "/mcp/consume":
            if response.is_error:
                await response.aread()
                try:
                    payload = response.json()
                except ValueError:
                    payload = None
                last_http_failure = http_failure(response, payload)
            else:
                last_http_failure = None

    try:
        async with httpx2.AsyncClient(
            headers={"Authorization": f"Bearer {secret}", "X-Profile-Id": config.profile},
            timeout=15,
            trust_env=False,
            event_hooks={"response": [observe]},
        ) as http:
            async with streamable_http_client(config.endpoint, http_client=http) as (read, write):
                async with ClientSession(read, write, read_timeout_seconds=15) as session:
                    yield session, http
    except Exception as error:
        failure = last_http_failure or parse_failure(error)
        if failure:
            raise failure from None
        raise ClientFailure(
            "transport", "MCP_CONNECTION_FAILED", "无法完成请求，请检查本机服务与端口后重试。"
        ) from None


async def discover(session: ClientSession) -> dict[str, types.Tool]:
    tools: dict[str, types.Tool] = {}
    cursor = None
    seen = set()
    for _ in range(20):
        page = await session.list_tools(
            params=types.PaginatedRequestParams(cursor=cursor) if cursor else None
        )
        tools.update((tool.name, tool) for tool in page.tools)
        cursor = page.next_cursor
        if cursor is None:
            return tools
        if cursor in seen:
            break
        seen.add(cursor)
    raise ClientFailure("protocol", "TOOLS_LIST_INCOMPLETE", "工具目录未能完整翻页。")


async def call(session: ClientSession, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
    result = await session.call_tool(tool, arguments)
    payload = result.structured_content or {}
    if result.is_error:
        error = payload.get("error")
        raise ClientFailure(
            "tool",
            safe_label(error.get("code") if isinstance(error, dict) else None, "TOOL_ERROR"),
            "读取被服务拒绝。请核对范围、对象挂接或游标。",
            recovery=read_recovery(error),
            tool=tool,
            requestId=safe_label(payload.get("requestId"), "—"),
        )
    if not isinstance(payload.get("data"), dict):
        raise ClientFailure("protocol", "RESULT_INVALID", "工具响应缺少结构化数据。", tool=tool)
    return payload


def advertises_paging(tool: types.Tool, field: str | None) -> bool:
    root = tool.input_schema
    schema = root
    if field:
        schema = root.get("properties", {}).get(field, {})
        ref = schema.get("$ref", "")
        if ref.startswith("#/$defs/"):
            schema = root.get("$defs", {}).get(ref.removeprefix("#/$defs/"), {})
    return {"cursor", "pageSize"} <= set(schema.get("properties", {}))


async def pages(
    session: ClientSession,
    tool: types.Tool,
    arguments: dict[str, Any],
    *,
    field: str | None,
    size: int,
    limit: int,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    paging = advertises_paging(tool, field)
    page_options: dict[str, Any] = {"pageSize": size} if paging else {}
    responses: list[dict[str, Any]] = []
    cursor = None
    seen: set[str] = set()
    for _ in range(limit):
        params = {field: page_options} if field else page_options
        request = {**arguments, **params}
        response = await call(session, tool.name, request)
        responses.append(response)
        cursor = response["data"].get("nextCursor")
        if not cursor or not paging:
            break
        if cursor in seen:
            raise ClientFailure("protocol", "CURSOR_REPEATED", "服务重复返回同一游标。")
        seen.add(cursor)
        page_options["cursor"] = cursor
    total = responses[0]["data"]["total"]
    received = sum(len(response["data"]["items"]) for response in responses)
    if not cursor and paging and received != total:
        raise ClientFailure("protocol", "PAGE_TOTAL_MISMATCH", "分页结束，读取数量与总数不一致。")
    complete = not cursor and received == total
    return {
        "received": received,
        "total": total,
        "pages": len(responses),
        "pagingAdvertised": paging,
        "status": "complete" if complete else "page_limit" if paging else "paging_unavailable",
        "reads": [receipt(response) for response in responses],
    }, responses


def receipt(response: dict[str, Any]) -> dict[str, Any]:
    keys = ("readContext", "warnings", "requestId")
    return {key: response[key] for key in keys}


def reference(config: Connection, obj: dict[str, Any], context: dict[str, Any]) -> dict[str, Any]:
    object_type, key = obj["objectType"], obj["primaryKey"]
    query = urlencode({"type": object_type, "pk": key, "view": "full"})
    expected = {
        "objectType": object_type,
        "primaryKey": key,
        "href": f"/p/{config.profile}/objects?{query}",
    }
    supplied = obj.get("objectRef")
    # Reuse the server reference only when it targets this exact local object.
    # Older servers can still be linked from the identity fields.
    link = supplied if supplied == expected else expected
    return {
        "objectType": link["objectType"],
        "primaryKey": link["primaryKey"],
        "title": obj["title"],
        "url": config.origin + link["href"],
        "asOf": context.get("asOf"),
        "observedAt": context.get("observedAt"),
        "notice": context.get("notice"),
    }


def references(config: Connection, responses: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        reference(config, item, response["readContext"])
        for response in responses
        for item in response["data"]["items"]
    ]


async def compare_search(
    http: httpx2.AsyncClient, config: Connection, object_type: str, first: dict[str, Any]
) -> dict[str, Any]:
    path = f"{config.origin}/api/v1/profiles/{config.profile}/objects/{quote(object_type, safe='')}"
    started = time.perf_counter()
    response = await http.post(path + "/search", json={"pageSize": first["data"]["pageSize"]})
    elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
    try:
        payload = response.json()
    except ValueError:
        payload = None
    if response.is_error:
        raise http_failure(response, payload)
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), dict):
        raise ClientFailure("rest", "REST_RESULT_INVALID", "REST 对账响应缺少结构化数据。")

    def stable(envelope: dict[str, Any]) -> dict[str, Any]:
        data = envelope["data"].copy()
        context = data.pop("readContext").copy()
        context.pop("observedAt", None)
        # The two reads issue independent cursor values. Compare the presence
        # of another page as well as all business data and dependency context.
        data["nextCursor"] = bool(data.get("nextCursor"))
        return {**data, "readContext": context, "warnings": envelope.get("warnings")}

    if stable(payload) != stable(first):
        raise ClientFailure("rest", "REST_DIFFERENCE", "同一消费查询的 MCP 与 REST 结果不一致。")
    return {"equal": True, "requestId": payload["requestId"], "elapsedMs": elapsed_ms}


async def read_chain(
    session: ClientSession,
    http: httpx2.AsyncClient,
    config: Connection,
    args: argparse.Namespace,
    report: dict[str, Any],
) -> None:
    initialized = await session.initialize()
    tools = await discover(session) if initialized.capabilities.tools is not None else {}
    report.update(
        protocolVersion=initialized.protocol_version,
        tools=sorted(tools),
        missingTools=[name for name in TOOLS if name not in tools],
    )
    paging = {"size": args.page_size, "limit": args.max_pages}
    if "describe_ontology" in tools:
        tool = tools["describe_ontology"]
        criteria: dict[str, Any] = {"kind": "objectType"}
        if "includeCapabilities" in tool.input_schema.get("properties", {}):
            criteria["includeCapabilities"] = True
        catalog, results = await pages(session, tool, criteria, field=None, **paging)
        catalog["items"] = [
            {key: item[key] for key in ("apiName", "displayName")}
            for response in results
            for item in response["data"]["items"]
        ]
        if "capabilities" in results[0]["data"]:
            catalog["capabilities"] = results[0]["data"]["capabilities"]
        report["catalog"] = catalog
    else:
        report["catalog"] = {"status": "unavailable", "reason": "TOOL_NOT_DISCOVERED"}
    if args.discover:
        catalog_status = report["catalog"]["status"]
        report["status"] = (
            "partial" if catalog_status in {"page_limit", "paging_unavailable"} else "discovered"
        )
        return
    if not {"search_objects", "get_object"} <= tools.keys():
        raise ClientFailure(
            "capability", "OBJECT_READ_UNAVAILABLE", "当前令牌缺少查询或对象详情工具。"
        )
    object_type = args.object_type
    if "get_type" in tools:
        definition = await call(session, "get_type", {"apiName": object_type})
        report["typeDefinition"] = {"data": definition["data"], **receipt(definition)}
    search, search_results = await pages(
        session, tools["search_objects"], {"objectType": object_type}, field="query", **paging
    )
    first = search_results[0]
    items = first["data"]["items"]
    report["search"] = {**search, "items": references(config, search_results)}
    if args.compare_rest:
        report["restComparison"] = await compare_search(http, config, object_type, first)
    if not items:
        report["status"] = "query_empty"
        return
    selected = {"objectType": items[0]["objectType"], "primaryKey": items[0]["primaryKey"]}
    detail = await call(session, "get_object", selected)
    obj = detail["data"]
    report["object"] = {
        "data": obj,
        "reference": reference(config, obj, detail["readContext"]),
        **receipt(detail),
    }
    sides = [link["apiName"] for link in obj["links"]]
    side = args.side or next(iter(sides), None)
    if "traverse_link" not in tools or side is None or side not in sides:
        report["relationship"] = {
            "status": "unavailable",
            "reason": "TOOL_NOT_DISCOVERED" if "traverse_link" not in tools else "SIDE_NOT_VISIBLE",
            "visibleSides": sides,
        }
        report["status"] = "partial"
        return
    traversal, linked_results = await pages(
        session, tools["traverse_link"], {"object": selected, "side": side}, field="page", **paging
    )
    report["relationship"] = {
        "side": side,
        **traversal,
        "items": references(config, linked_results),
    }
    complete = search["status"] == traversal["status"] == "complete"
    report["status"] = "complete" if complete else "partial"


async def run(args: argparse.Namespace, report: dict[str, Any]) -> None:
    config = Connection.read(args.config)
    report.update(profileId=config.profile, mode="read-only", policy="typeAndFieldScope")
    secret = credential()
    try:
        async with asyncio.timeout(60):
            async with connect(config, secret) as (session, http):
                await read_chain(session, http, config, args, report)
    except TimeoutError:
        raise ClientFailure(
            "transport", "CLIENT_TIMEOUT", "超过 60 秒预算，请缩小页数后重试。"
        ) from None


def main() -> int:
    parser = argparse.ArgumentParser(description="本机 Ontology Platform 外部只读消费示例")
    parser.add_argument("--config", required=True, type=Path, help="接口文档复制的 JSON 配置")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--discover", action="store_true", help="发现工具及可见对象类型")
    mode.add_argument("--object-type", help="查询已合并对象类型的 API 名")
    parser.add_argument("--side", help="关系方向 API 名，默认使用对象详情返回的第一条")
    parser.add_argument("--page-size", type=int, choices=range(1, 201), default=5, metavar="1…200")
    parser.add_argument("--max-pages", type=int, choices=range(1, 21), default=4, metavar="1…20")
    parser.add_argument(
        "--compare-rest", action="store_true", help="用同身份核对一次 REST 查询首屏"
    )
    args = parser.parse_args()
    report: dict[str, Any] = {}
    try:
        asyncio.run(run(args, report))
    except ClientFailure as failure:
        report.update(status="failed", error=failure.error)
    except (EOFError, KeyboardInterrupt):
        return 130
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return {"complete": 0, "discovered": 0, "query_empty": 3, "partial": 3}.get(report["status"], 1)


if __name__ == "__main__":
    # Print only the sanitized JSON report. SDK diagnostic logs can include
    # untrusted response or transport text.
    logging.disable(logging.CRITICAL)
    sys.exit(main())
