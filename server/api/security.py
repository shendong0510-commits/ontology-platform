"""统一检查 HTTP 边界、请求标识和错误响应。"""

import logging
from typing import Any
from urllib.parse import unquote_to_bytes
from uuid import uuid4

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_BYTES

from .error_recovery import error_payload

logger = logging.getLogger("ontology.requests")
if not logger.handlers:
    logger.addHandler(logging.StreamHandler())
logger.setLevel(logging.INFO)
logger.propagate = False


def preserve_encoded_primary_key(scope: Scope) -> None:
    parts = scope.get("raw_path", b"").split(b"/")
    if (
        scope.get("method") != "GET"
        or len(parts) not in {8, 9, 10}
        or parts[1:4] != [b"api", b"v1", b"profiles"]
        or parts[5] != b"objects"
        or b"%2f" not in parts[7].lower()
        or (len(parts) == 9 and parts[8] != b"neighbors")
        or (len(parts) == 10 and parts[8] != b"links")
    ):
        return
    try:
        decoded = [unquote_to_bytes(part).decode("utf-8") for part in parts]
    except UnicodeError as exc:
        raise DomainError("QUERY_VALUE_TYPE", "对象主键必须为 UTF-8") from exc
    # ASGI decodes %2F before routing. Keep that segment opaque so a key containing
    # /links/ cannot accidentally select another operation.
    scope["state"]["object_primary_key"] = decoded[7]
    decoded[7] = "__encoded_object_key__"
    scope["path"] = "/".join(decoded)


def error_response(error: DomainError, request_id: str) -> JSONResponse:
    return JSONResponse(
        error_payload(error, request_id),
        status_code=error.status,
        headers={
            "Cache-Control": "no-store",
            "X-Request-ID": request_id,
            **({"Retry-After": "1"} if error.code == "PROFILE_BUSY" else {}),
        },
    )


class RequestBoundary:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        request_id = str(uuid4())
        scope.setdefault("state", {})["request_id"] = request_id
        headers = {key.lower(): value for key, value in scope["headers"]}
        started = False
        status = 500

        async def guarded_send(message: Message) -> None:
            nonlocal started, status
            if message["type"] == "http.response.start":
                started = True
                status = message["status"]
                message["headers"] = [
                    *[
                        (key, value)
                        for key, value in message.get("headers", [])
                        if key.lower() not in {b"cache-control", b"x-request-id"}
                    ],
                    (b"cache-control", b"no-store"),
                    (b"x-request-id", request_id.encode("ascii")),
                ]
            await send(message)

        try:
            if scope.get("path", "").startswith("/mcp/"):
                # MCP applies admission and a read deadline before buffering its body.
                await self.app(scope, receive, guarded_send)
                return
            preserve_encoded_primary_key(scope)
            if headers.get(b"content-encoding", b"identity") != b"identity":
                raise DomainError("CONTENT_ENCODING_UNSUPPORTED", "不接受压缩请求体", 415)
            length = headers.get(b"content-length")
            if length is not None:
                try:
                    declared = int(length)
                except ValueError as exc:
                    raise DomainError("SCHEMA_INVALID", "Content-Length 无效", 400) from exc
                if declared < 0:
                    raise DomainError("SCHEMA_INVALID", "Content-Length 无效", 400)
                if declared > MAX_BYTES:
                    raise DomainError("BODY_TOO_LARGE", "请求体超过 2 MB", 413)
            chunks = []
            size = 0
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                chunk = message.get("body", b"")
                size += len(chunk)
                if size > MAX_BYTES:
                    raise DomainError("BODY_TOO_LARGE", "请求体超过 2 MB", 413)
                chunks.append(chunk)
                if not message.get("more_body", False):
                    break
            raw = b"".join(chunks)
            scope["state"]["raw_body"] = raw
            delivered = False

            async def replay() -> Message:
                nonlocal delivered
                if not delivered:
                    delivered = True
                    return {"type": "http.request", "body": raw, "more_body": False}
                return await receive()

            await self.app(scope, replay, guarded_send)
        except DomainError as exc:
            if not started:
                await error_response(exc, request_id)(scope, receive, guarded_send)
        except Exception:
            if not started:
                await error_response(
                    DomainError("INTERNAL_ERROR", "服务内部错误", 500), request_id
                )(scope, receive, guarded_send)
        finally:
            route: Any = scope.get("route")
            # Never log a URL, headers, body, exception text or generated credentials.
            operation = (
                getattr(route, "operation_id", None) or getattr(route, "name", None) or "unmatched"
            )
            if operation == "unmatched" and scope.get("path") == "/api/openapi.json":
                operation = "openapi"
            logger.info("requestId=%s operation=%s status=%s", request_id, operation, status)
