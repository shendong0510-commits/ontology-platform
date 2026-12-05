"""提供对象读取、搜索、关系遍历和挂接检查接口。"""

from typing import Any

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE

from .contracts import EmptyRequest, LayoutRequest, TimedSearchRequest
from .find_contracts import FindRequest
from .pagination import page
from .routing import register
from .support import body, call, integer, queries


def selection(value: str | None) -> list[str] | None:
    if value is None:
        return None
    if not value or any(not field for field in value.split(",")):
        raise DomainError("QUERY_SELECT_FIELDS", "select 需要逗号分隔的属性名")
    return value.split(",")


def install(router: APIRouter) -> None:
    @register(router, "GET", "/assets", "assets", "assets:read")
    async def assets(request: Request, profileId: str) -> JSONResponse:
        params = queries(request, {"q", "pageSize", "cursor"})

        def action(s: OntologyService, c: AuthContext) -> Any:
            items = s.assets(c)
            if params.get("q"):
                items = [
                    t
                    for t in items
                    if params["q"].casefold()
                    in (t["assetId"] + t["displayName"] + t["description"]).casefold()
                ]
            return page(
                s,
                c,
                items,
                operation="assets:read",
                scope="assets",
                snapshot_items=[
                    {k: v for k, v in item.items() if k != "observedAt"} for item in items
                ],
                parameters={"q": params.get("q", "")},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "assets:read", action)

    @register(router, "GET", "/assets/{identity}", "asset", "assets:read")
    async def asset(request: Request, profileId: str, identity: str) -> JSONResponse:
        queries(request, set())
        return await call(request, profileId, "assets:read", lambda s, c: s.assets(c, identity))

    @register(
        router,
        "GET",
        "/assets/{identity}/preview",
        "asset_preview",
        "assets:read",
    )
    async def preview(request: Request, profileId: str, identity: str) -> JSONResponse:
        queries(request, set())
        return await call(
            request, profileId, "assets:read", lambda s, c: s.assets(c, identity, preview=True)
        )

    @register(router, "GET", "/bindings", "bindings", "models:read")
    async def bindings(request: Request, profileId: str) -> JSONResponse:
        params = queries(request, {"pageSize", "cursor"})
        return await call(
            request,
            profileId,
            "models:read",
            lambda s, c: page(
                s,
                c,
                s.bindings(c),
                operation="models:read",
                scope="bindings",
                parameters={},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            ),
        )

    @register(router, "GET", "/bindings/{identity}", "binding", "models:read")
    async def binding(request: Request, profileId: str, identity: str) -> JSONResponse:
        queries(request, set())
        return await call(request, profileId, "models:read", lambda s, c: s.bindings(c, identity))

    @register(
        router,
        "POST",
        "/bindings/{identity}/checks",
        "binding_check",
        "models:validate",
        model=EmptyRequest,
    )
    async def binding_check(request: Request, profileId: str, identity: str) -> JSONResponse:
        body(request, EmptyRequest)
        return await call(
            request, profileId, "models:validate", lambda s, c: s.check_binding(c, identity)
        )

    @register(router, "GET", "/scopes", "scopes", "models:read")
    async def scopes(request: Request, profileId: str) -> JSONResponse:
        params = queries(request, {"pageSize", "cursor"})
        return await call(
            request,
            profileId,
            "models:read",
            lambda s, c: page(
                s,
                c,
                s.scopes(c),
                operation="models:read",
                scope="scopes",
                parameters={},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            ),
        )

    @register(router, "GET", "/diagnostics", "diagnostics", "rules:read")
    async def diagnostics(request: Request, profileId: str) -> JSONResponse:
        queries(request, set())
        return await call(request, profileId, "rules:read", lambda s, c: s.diagnostics(c))

    @register(
        router,
        "POST",
        "/checks",
        "checks",
        "rules:run",
        model=EmptyRequest,
    )
    async def checks(request: Request, profileId: str) -> JSONResponse:
        body(request, EmptyRequest)
        return await call(request, profileId, "rules:run", lambda s, c: s.diagnostics(c, run=True))

    @register(
        router,
        "POST",
        "/diagnostics/alerts/{identity}/acknowledgement",
        "drift_acknowledge",
        "models:validate",
        model=EmptyRequest,
    )
    async def acknowledge(request: Request, profileId: str, identity: str) -> JSONResponse:
        body(request, EmptyRequest)
        return await call(
            request, profileId, "models:validate", lambda s, c: s.acknowledge_drift(c, identity)
        )

    @register(
        router,
        "GET",
        "/layouts/{identity}",
        "layout_read",
        "layouts:read|models:read",
    )
    async def layout_read(request: Request, profileId: str, identity: str) -> JSONResponse:
        queries(request, set())
        return await call(
            request, profileId, "layouts:read|models:read", lambda s, c: s.layout(c, identity)
        )

    @register(
        router,
        "PUT",
        "/layouts/{identity}",
        "layout_write",
        "layouts:write",
        model=LayoutRequest,
    )
    async def layout_write(request: Request, profileId: str, identity: str) -> JSONResponse:
        data = body(request, LayoutRequest)
        return await call(
            request, profileId, "layouts:write", lambda s, c: s.layout(c, identity, data)
        )

    @register(
        router,
        "POST",
        "/objects/{type}/search",
        "object_search",
        "instances:read",
        model=TimedSearchRequest,
        read_only=True,
    )
    async def search(request: Request, profileId: str, type: str) -> JSONResponse:
        queries(request, set())
        try:
            data = body(request, TimedSearchRequest)
        except DomainError as exc:
            if exc.code == "SAFE_INTEGER":
                raise DomainError("QUERY_VALUE_TYPE", "查询值超出安全整数范围") from exc
            raise
        cutoff = data.pop("knownAt", None)
        return await call(
            request,
            profileId,
            "instances:read",
            lambda s, c: s.instances(c, type, data, known_at=cutoff),
        )

    @register(
        router,
        "POST",
        "/objects/{type}/find",
        "object_find",
        "instances:read",
        model=FindRequest,
        read_only=True,
    )
    async def find(request: Request, profileId: str, type: str) -> JSONResponse:
        queries(request, set())
        data = body(request, FindRequest)
        return await call(
            request,
            profileId,
            "instances:read",
            lambda s, c: s.find_objects(
                c,
                type,
                data["text"],
                data.get("properties"),
                data.get("limit", 8),
                known_at=data.get("knownAt"),
                primary_keys=data.get("primaryKeys"),
            ),
        )

    @register(router, "GET", "/objects/{type}/{pk}", "object", "instances:read")
    async def one(request: Request, profileId: str, type: str, pk: str) -> JSONResponse:
        pk = getattr(request.state, "object_primary_key", pk)
        params = queries(request, {"select", "knownAt"})
        return await call(
            request,
            profileId,
            "instances:read",
            lambda s, c: s.instances(
                c,
                type,
                {"select": selection(params.get("select"))} if "select" in params else {},
                key=pk,
                known_at=params.get("knownAt"),
            ),
        )

    @register(
        router,
        "GET",
        "/objects/{type}/{pk}/links/{side}",
        "object_traverse",
        "instances:read",
    )
    async def traverse(
        request: Request, profileId: str, type: str, pk: str, side: str
    ) -> JSONResponse:
        pk = getattr(request.state, "object_primary_key", pk)
        params = queries(request, {"select", "pageSize", "cursor", "knownAt"})
        data: dict[str, Any] = {
            "pageSize": integer(
                params.get("pageSize"), default=DEFAULT_PAGE_SIZE, minimum=1, maximum=MAX_PAGE_SIZE
            )
        }
        if "select" in params:
            data["select"] = selection(params["select"])
        if "cursor" in params:
            data["cursor"] = params["cursor"]
        return await call(
            request,
            profileId,
            "instances:read",
            lambda s, c: s.instances(
                c, type, data, key=pk, side=side, known_at=params.get("knownAt")
            ),
        )

    @register(
        router,
        "GET",
        "/objects/{type}/{pk}/neighbors",
        "object_neighbors",
        "instances:read",
    )
    async def neighbors(request: Request, profileId: str, type: str, pk: str) -> JSONResponse:
        pk = getattr(request.state, "object_primary_key", pk)
        params = queries(request, {"depth", "nodeLimit"})
        return await call(
            request,
            profileId,
            "instances:read",
            lambda s, c: s.instances(
                c,
                type,
                key=pk,
                neighbors=integer(params.get("depth"), default=1, minimum=1, maximum=2),
                node_limit=integer(params.get("nodeLimit"), default=100, minimum=1, maximum=200),
            ),
        )
