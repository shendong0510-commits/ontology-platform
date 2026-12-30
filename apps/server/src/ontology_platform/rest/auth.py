"""工作台自动建立本机浏览器会话，所有写入沿用同源与防跨站校验。"""

import secrets

from fastapi import APIRouter, Request
from starlette.responses import Response

from ..generated.models import SessionResponse
from ..infra.config import WORKSPACE_ORIGIN
from ..infra.context import RequestContext
from ..infra.errors import DomainError
from ..modules.access import api as access

router = APIRouter()
SESSION = "__Host-op-session"


def _local_browser(request: Request, origin: str) -> bool:
    """开发代理会将 Host 改成后端地址，浏览器来源仍须是同源的工作台页面。"""
    headers = request.headers
    origins = headers.getlist("origin")
    sources = headers.getlist("referer")
    return bool(
        request.client
        and request.client.host == "127.0.0.1"
        and headers.getlist("host") == ["127.0.0.1:8000"]
        and not any(h == "forwarded" or h.startswith("x-forwarded-") for h in headers)
        and headers.getlist("sec-fetch-site") == ["same-origin"]
        and headers.getlist("sec-fetch-mode") == ["same-origin"]
        and headers.getlist("sec-fetch-dest") == ["empty"]
        and (origins or sources)
        and (not origins or origins == [origin])
        and (not sources or len(sources) == 1 and sources[0].startswith(origin + "/"))
    )


def prepare_web_session(request: Request, ctx: RequestContext) -> None:
    """旧登录页留下的 Cookie 不再决定本机身份。只有工作台会话入口可以自动续期。"""
    token = request.cookies.get(SESSION)
    workspace = request.app.state.workspace
    if workspace is not None:
        if not _local_browser(request, WORKSPACE_ORIGIN):
            return
        if token and token.startswith("local."):
            ctx.session_digest = access.digest(token, workspace.subject)
        if (
            request.method == "GET"
            and request.scope["path"] == "/api/v1/session"
            and not request.scope["query_string"]
        ):
            request.state.workspace = workspace
        return
    provider = request.app.state.provider
    if (
        provider
        and provider.config.origin.startswith("https://")
        and token
        and not token.startswith("local.")
    ):
        ctx.session_digest = access.digest(token)


async def require_web_session(request: Request) -> None:
    """工作台专用路由先核对会话，再处理请求参数和修订条件。"""
    access.web_only(request.state.context)


def check_write(request: Request, ctx: RequestContext) -> None:
    """只对凭会话发起的写操作同时验证防跨站令牌和浏览器来源。"""
    if not ctx.csrf_token or request.method in ("GET", "HEAD", "OPTIONS"):
        return
    provider = request.app.state.provider
    origin = WORKSPACE_ORIGIN if request.app.state.workspace else provider.config.origin
    origins = request.headers.getlist("origin")
    tokens = request.headers.getlist("x-csrf-token")
    if (
        origins != [origin]
        or len(tokens) != 1
        or not secrets.compare_digest(tokens[0].encode(), ctx.csrf_token.encode())
    ):
        raise DomainError("csrf_failed")


@router.get("/session", operation_id="getSession", response_model_exclude_unset=True)
async def session(request: Request, response: Response) -> SessionResponse:
    """首次打开或会话过期时原位建立会话，不接受来自浏览器的身份选择。"""
    ctx = request.state.context
    workspace = getattr(request.state, "workspace", None)
    if workspace and not ctx.actor:
        token = await access.start_local_workspace(request.app.state.database, workspace, ctx)
        response.set_cookie(
            SESSION, token, max_age=8 * 3600, secure=True, httponly=True, samesite="lax"
        )
    result = await access.session(request.app.state.database, ctx)
    if request.app.state.ontology_id is not None:
        result.settings.ontology = request.app.state.ontology_id
    return result
