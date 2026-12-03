"""管理档案引导、身份、令牌及其访问范围。"""

from typing import Any

from fastapi import APIRouter, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.storage.token_records import TokenGrant

from .contracts import ProfileRequest, RotateRequest, TokenRequest
from .pagination import page
from .routing import register
from .support import body, call, credential, integer, queries


def grant_json(grant: TokenGrant) -> dict[str, Any]:
    return {
        "tokenId": grant.id,
        "token": grant.secret,
        "actorId": grant.actor_id,
        "role": grant.role,
        "operations": sorted(grant.operations),
        "expiresAt": grant.expires_at,
    }


def selected_profile(request: Request) -> str:
    profile = request.headers.get("x-profile-id")
    if not profile:
        raise DomainError("SCHEMA_INVALID", "需 X-Profile-Id 选择调用者档案")
    return profile


def install(router: APIRouter) -> None:
    @register(router, "GET", "/api/v1/profiles", "profiles", "profiles:list", global_path=True)
    async def profiles(request: Request) -> JSONResponse:
        """仅列此凭据可打开的档案，不扫描其他档案"""
        params = queries(request, {"pageSize", "cursor"})

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            return page(
                service,
                ctx,
                [service.profile_info(ctx)],
                operation="profiles:list",
                scope="profiles",
                parameters={},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, selected_profile(request), "profiles:list", action)

    @register(
        router,
        "POST",
        "/api/v1/profiles",
        "profile_create",
        "profiles:create",
        model=ProfileRequest,
        global_path=True,
        status=201,
    )
    async def create(request: Request) -> JSONResponse:
        """operator 创建白名单内的新档案，并取得一次性引导凭据"""
        data = body(request, ProfileRequest)
        return await call(
            request,
            selected_profile(request),
            "profiles:create",
            lambda s, c: s.create_profile(c, data["profileId"]),
            status=201,
        )

    @register(
        router,
        "POST",
        "/api/v1/bootstrap/exchange",
        "bootstrap_exchange",
        "bootstrap",
        model=ProfileRequest,
        global_path=True,
    )
    async def exchange(request: Request) -> JSONResponse:
        """一次性引导 Bearer 兑换 operator 与 reviewer，两枚 token 只返回此次"""
        data = body(request, ProfileRequest)
        secret = credential(request)

        def perform() -> dict[str, Any]:
            manager = request.app.state.profile_manager
            service = OntologyService(manager.open(data["profileId"]))
            grants = service.exchange_bootstrap(secret)
            return {name: grant_json(grant) for name, grant in grants.items()}

        result = await run_in_threadpool(perform)
        return JSONResponse(
            {
                "data": result,
                "readContext": {"profileId": data["profileId"], "ontologyVersion": 0},
                "warnings": [],
                "requestId": request.state.request_id,
            }
        )

    @register(router, "GET", "/whoami", "whoami", "authenticated")
    async def whoami(request: Request, profileId: str) -> JSONResponse:
        """核验真实身份、来源和已授予操作"""
        queries(request, set())
        # models:read is not implied by every restricted token; this endpoint needs identity only.
        secret = credential(request)

        def perform() -> dict[str, Any]:
            service = OntologyService(request.app.state.profile_manager.open(profileId))
            from server.kernel import AuthContext
            from server.kernel.storage.profile_store import head_version

            ctx = AuthContext(secret, request.state.request_id)
            with service.store.read() as db:
                info = service.whoami(ctx)
                return {
                    "data": {
                        "tokenId": info["token_id"],
                        "actorId": info["actor_id"],
                        "role": info["role"],
                        "source": info["source"],
                        "operations": info["operations"],
                        "profileId": profileId,
                    },
                    "readContext": {"profileId": profileId, "ontologyVersion": head_version(db)},
                    "warnings": [],
                    "requestId": request.state.request_id,
                }

        return JSONResponse(await run_in_threadpool(perform))

    @register(
        router, "POST", "/tokens/rotate", "token_rotate", "authenticated", model=RotateRequest
    )
    async def rotate(request: Request, profileId: str) -> JSONResponse:
        """重发自己的同权限凭据，同时撤销旧 token"""
        from server.kernel import AuthContext
        from server.kernel.storage.profile_store import head_version

        data = body(request, RotateRequest)
        secret = credential(request)

        def perform() -> dict[str, Any]:
            service = OntologyService(request.app.state.profile_manager.open(profileId))
            ctx = AuthContext(secret, request.state.request_id)
            with service.store.transaction() as db:
                grant = service.rotate_token(ctx, ttl_seconds=data["ttlSeconds"])
                return {
                    "data": grant_json(grant),
                    "readContext": {"profileId": profileId, "ontologyVersion": head_version(db)},
                    "warnings": [],
                    "requestId": request.state.request_id,
                }

        return JSONResponse(await run_in_threadpool(perform))

    @register(
        router,
        "POST",
        "/tokens",
        "token_issue",
        "tokens:manage",
        model=TokenRequest,
        status=201,
    )
    async def issue(request: Request, profileId: str) -> JSONResponse:
        """发放自身与目标角色能力交集中的凭据"""
        data = body(request, TokenRequest)
        return await call(
            request,
            profileId,
            "tokens:manage",
            lambda s, c: grant_json(
                s.issue_token(
                    c,
                    role=data["role"],
                    operations=set(data["operations"]),
                    ttl_seconds=data["ttlSeconds"],
                    scope_rid=data.get("scopeRid"),
                )
            ),
            status=201,
        )

    @register(
        router,
        "GET",
        "/scopes/{identity}/tokens",
        "scope_tokens",
        "tokens:manage",
    )
    async def scope_tokens(request: Request, profileId: str, identity: str) -> JSONResponse:
        params = queries(request, {"pageSize", "cursor"})
        return await call(
            request,
            profileId,
            "tokens:manage",
            lambda s, c: page(
                s,
                c,
                s.scope_tokens(c, identity),
                operation="tokens:manage",
                scope="scope-tokens:" + identity,
                parameters={"scopeRid": identity},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            ),
        )

    @register(router, "DELETE", "/tokens/{identity}", "token_revoke", "tokens:manage")
    async def revoke(request: Request, profileId: str, identity: str) -> JSONResponse:
        """立即撤销指定 token，不返回其明文"""
        queries(request, set())

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            service.revoke_token(ctx, identity)
            return {"tokenId": identity, "revoked": True}

        return await call(request, profileId, "tokens:manage", action)
