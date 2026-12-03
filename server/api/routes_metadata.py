"""提供资源目录、类型图和影响分析接口。"""

from typing import Any

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.kernel import AuthContext, DomainError, OntologyService

from .catalog import catalog_resources, lookup_type
from .pagination import page
from .routing import register
from .support import call, integer, queries

PAGE_FIELDS = {"pageSize", "cursor"}


def install(router: APIRouter) -> None:
    @register(router, "GET", "/metadata/resources", "metadata_resources", "metadata:read")
    async def resources(request: Request, profileId: str) -> JSONResponse:
        """资源目录（属性由对象文档投影）"""
        params = queries(
            request, PAGE_FIELDS | {"kind", "q", "status", "group", "includeCapabilities"}
        )
        include = params.pop("includeCapabilities", "false")
        if include not in {"true", "false"}:
            raise DomainError("SCHEMA_INVALID", "includeCapabilities 必须为 true 或 false")
        return await call(
            request,
            profileId,
            "metadata:read",
            lambda s, c: catalog_resources(s, c, params, include_capabilities=include == "true"),
        )

    @register(router, "GET", "/metadata/resources/{rid}", "metadata_resource", "metadata:read")
    async def resource(request: Request, profileId: str, rid: str) -> JSONResponse:
        """按 rid 读取当前或指定资源修订"""
        params = queries(request, {"version"})
        version = integer(params["version"], minimum=1) if "version" in params else None
        return await call(
            request, profileId, "metadata:read", lambda s, c: s.resource(c, rid, version)
        )

    @register(
        router,
        "GET",
        "/metadata/resources/{rid}/impact",
        "metadata_impact",
        "models:read",
    )
    async def impact(request: Request, profileId: str, rid: str) -> JSONResponse:
        """查询当前定义的直接及间接使用方、字段位置、业务分组和相关数据检查范围"""
        queries(request, set())
        return await call(request, profileId, "models:read", lambda s, c: s.impact(c, rid))

    @register(router, "GET", "/metadata/object-types/{apiName}", "object_type", "metadata:read")
    async def object_type(request: Request, profileId: str, apiName: str) -> JSONResponse:
        """对象类型定义与内嵌属性"""
        queries(request, set())

        return await call(
            request, profileId, "metadata:read", lambda s, c: lookup_type(s, c, apiName)
        )

    @register(
        router,
        "GET",
        "/metadata/object-types/{apiName}/links",
        "object_links",
        "metadata:read",
    )
    async def links(request: Request, profileId: str, apiName: str) -> JSONResponse:
        """对象类型的双向链接访问定义"""
        params = queries(request, PAGE_FIELDS)

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            docs = list(service.metadata(ctx).values())
            if not any(d["kind"] == "objectType" and d["apiName"] == apiName for d in docs):
                raise DomainError("RESOURCE_NOT_FOUND", "对象类型不存在", 404)
            items: list[dict[str, Any]] = []
            for link in docs:
                if link["kind"] == "linkType":
                    for start, end, side in (
                        ("source", "target", "sourceToTarget"),
                        ("target", "source", "targetToSource"),
                    ):
                        if link[start] == apiName:
                            items.append(
                                {
                                    "linkTypeRid": link["rid"],
                                    "linkType": link["apiName"],
                                    "target": link[end],
                                    "side": side,
                                    **link[side],
                                }
                            )
            return page(
                service,
                ctx,
                sorted(items, key=lambda x: (x["linkTypeRid"], x["side"])),
                operation="metadata:read",
                scope="links:" + apiName,
                parameters={},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "metadata:read", action)

    @register(router, "GET", "/metadata/graph", "metadata_graph", "metadata:read|models:read")
    async def graph(request: Request, profileId: str) -> JSONResponse:
        """类型图定义数据：对象节点、链接边、显式分组，不含实例"""
        params = queries(request, {"group", "q", "centerRid", "depth"})
        return await call(
            request,
            profileId,
            "metadata:read|models:read",
            lambda s, c: s.graph(
                c,
                group=params.get("group"),
                query=params.get("q", ""),
                center=params.get("centerRid"),
                depth=integer(params.get("depth"), default=1, maximum=5),
            ),
        )
