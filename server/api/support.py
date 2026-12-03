"""提取 HTTP 请求的凭据和参数，并调用领域服务。"""

import json
import re
from collections.abc import Callable
from typing import Any

from fastapi import Request
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from server.kernel import AuthContext, DomainError, OntologyService, ProfileManager
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.normalization import (
    MAX_BYTES,
    MAX_SAFE_INTEGER,
    canonical_json,
    parse_json,
)

from .transactions import execute


def credential(request: Request) -> str:
    values = request.headers.getlist("authorization")
    if len(values) != 1:
        raise DomainError("TOKEN_INVALID", "需要一枚 Bearer 凭据", 401)
    pieces = values[0].split()
    if len(pieces) != 2 or pieces[0].lower() != "bearer" or len(pieces[1]) > 1024:
        raise DomainError("TOKEN_INVALID", "Bearer 凭据无效", 401)
    return pieces[1]


def body(
    request: Request,
    model: type[StrictModel],
    *,
    metadata_aliases: bool = True,
    exact_strings: bool = False,
) -> dict[str, Any]:
    if (
        request.headers.get("content-type", "application/json").split(";", 1)[0]
        != "application/json"
    ):
        raise DomainError("CONTENT_TYPE_UNSUPPORTED", "此接口接受 application/json", 415)
    try:
        raw = request.state.raw_body.decode("utf-8") or "{}"
        value = parse_json(raw, metadata_aliases=metadata_aliases)
        encoded = canonical_json(value, metadata_aliases=metadata_aliases).encode("utf-8")
        if len(encoded) > MAX_BYTES:
            raise DomainError("CAPACITY_LIMIT", "规范化后的请求体超过 2 MB")
        # Credentials and gateway identifiers are byte-sensitive. Keep the same
        # duplicate-key and capacity checks, then validate their original strings.
        return model.model_validate(json.loads(raw) if exact_strings else value).model_dump(
            exclude_none=True
        )
    except UnicodeError as exc:
        raise DomainError("SCHEMA_INVALID", "请求体必须为 UTF-8") from exc
    except ValidationError as exc:
        # Pydantic errors can contain raw input; retain only field location and a fixed explanation.
        raise DomainError(
            "SCHEMA_INVALID",
            "请求字段、类型或必填项无效",
            details=[
                {
                    "path": (
                        "/(unknown)"
                        if item["type"] == "extra_forbidden"
                        else "/" + "/".join(map(str, item["loc"]))
                    ),
                    "message": "字段不符合接口约定",
                }
                for item in exc.errors(include_input=False, include_url=False)
            ],
        ) from exc


def queries(request: Request, allowed: set[str]) -> dict[str, str]:
    pairs = list(request.query_params.multi_items())
    if len(pairs) != len({k for k, _ in pairs}) or any(k not in allowed for k, _ in pairs):
        raise DomainError("SCHEMA_INVALID", "查询包含重复或未知参数")
    return dict(pairs)


def integer(
    value: str | None,
    *,
    default: int | None = None,
    minimum: int = 0,
    maximum: int = MAX_SAFE_INTEGER,
) -> int:
    if value is None and default is not None:
        return default
    if value is None or not re.fullmatch(r"0|[1-9][0-9]*", value):
        raise DomainError("SCHEMA_INVALID", "查询参数必须为非负十进制整数")
    result = int(value)
    if not minimum <= result <= maximum:
        raise DomainError("SCHEMA_INVALID", "查询整数不在允许范围内")
    return result


async def call(
    request: Request,
    profile_id: str,
    operation: str,
    action: Callable[[OntologyService, AuthContext], Any],
    *,
    payload: dict[str, Any] | None = None,
    idempotent: bool = False,
    status: int = 200,
) -> JSONResponse:
    token = credential(request)
    manager: ProfileManager = request.app.state.profile_manager
    ctx = AuthContext(token, request.state.request_id)

    def perform() -> dict[str, Any]:
        service = OntologyService(manager.open(profile_id))
        return execute(
            service,
            ctx,
            operation,
            lambda: action(service, ctx),
            idempotency_key=request.headers.get("idempotency-key") if idempotent else None,
            idempotency_scope=request.method + " " + request.url.path,
            body=payload,
            read_first=request.method == "GET" or request.state.read_only,
        )

    result = await run_in_threadpool(perform)
    return JSONResponse({**result, "requestId": request.state.request_id}, status_code=status)


def openapi_body(model: type[StrictModel]) -> dict[str, Any]:
    # Use the complete local schema instead of a parallel handwritten resource contract.
    schema = model.model_json_schema()
    return {"requestBody": {"required": True, "content": {"application/json": {"schema": schema}}}}
