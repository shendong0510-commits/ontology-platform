"""授权发现只使用部署时登记的资源地址，不根据请求头拼装签发方。"""

from typing import Literal

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from ..infra.errors import DomainError

router = APIRouter(prefix="/.well-known/oauth-protected-resource")


def metadata(request: Request, protocol: Literal["mcp", "api/v1"]) -> JSONResponse:
    provider = request.app.state.provider
    if provider is None:
        raise DomainError("dependency_unavailable")
    return JSONResponse(
        {
            "resource": provider.config.resource(protocol),
            "authorization_servers": [provider.config.issuer],
            "scopes_supported": ["platform:read", "platform:submit"],
            "bearer_methods_supported": ["header"],
        }
    )


@router.get("/mcp", operation_id="getMcpResourceMetadata")
async def mcp_metadata(request: Request) -> JSONResponse:
    return metadata(request, "mcp")


@router.get("/api/v1", operation_id="getRestResourceMetadata")
async def rest_metadata(request: Request) -> JSONResponse:
    return metadata(request, "api/v1")
