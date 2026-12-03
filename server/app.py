"""组装平台应用、内容目录、接口文档及本地页面。"""

import json
from html import escape
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel
from starlette.staticfiles import StaticFiles
from starlette.types import ASGIApp, Receive, Scope, Send

from server.api.application import install_api
from server.kernel import ProfileManager
from server.kernel.functions.trusted_discovery import (
    Catalog,
    ContentPaths,
    discover,
    installed,
    use_content,
)
from server.local.runtime import load_manager

ROOT = Path(__file__).resolve().parent.parent


class Health(BaseModel):
    status: str = "ok"


class ContentBoundary:
    def __init__(self, app: ASGIApp, catalog: Catalog) -> None:
        self.app = app
        self.catalog = catalog

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        with use_content(self.catalog):
            await self.app(scope, receive, send)


def create_app(
    manager: ProfileManager | None = None,
    *,
    local_profiles: tuple[str, ...] = (),
    local_ports: tuple[int, ...] = (),
    content: ContentPaths | None = None,
) -> FastAPI:
    catalog = discover(content) if content is not None else installed()
    app = FastAPI(
        title="Ontology Platform",
        version="0.2.0",
        docs_url=None,
        redoc_url=None,
        openapi_url="/api/openapi.json",
    )
    manager = manager if manager is not None else load_manager()
    install_api(app, manager)
    app.add_middleware(ContentBoundary, catalog=catalog)
    if local_profiles:
        from server.local.workspace import install_local_workspace

        install_local_workspace(app, manager, local_profiles, local_ports)

    @app.get("/api/health", response_model=Health, operation_id="health")
    def health() -> Health:
        return Health()

    @app.get(
        "/api/docs", response_class=HTMLResponse, include_in_schema=False, operation_id="api_docs"
    )
    def api_docs() -> str:
        rows = []
        details = []
        for path, operations in app.openapi()["paths"].items():
            for method, operation in operations.items():
                if method.lower() not in {"get", "post", "put", "delete", "patch"}:
                    continue
                permission = operation.get("x-permission", "公开")
                rows.append(
                    "<tr><td>"
                    + escape(method.upper())
                    + "</td><td><code>"
                    + escape(path)
                    + "</code></td><td>"
                    + escape(permission)
                    + "</td></tr>"
                )
                details.append(
                    "<details><summary>"
                    + escape(method.upper() + " " + path)
                    + " · 请求、响应、认证与错误码</summary><pre>"
                    + escape(json.dumps(operation, ensure_ascii=False, indent=2))
                    + "</pre></details>"
                )
        return (
            '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
            "<title>Ontology Platform · 接口</title><h1>Ontology Platform 本机接口</h1>"
            "<p>Bearer 认证；档案路径与 token 必须一致。"
            "所有定义改动先建草稿、校验、送审、人工批准，再合并。</p>"
            "<p>响应含 data、readContext、warnings、requestId。</p>"
            '<a href="/api/openapi.json">查看 OpenAPI JSON</a>'
            "<table><thead><tr><th>方法</th><th>路径</th><th>权限</th></tr></thead><tbody>"
            + "".join(rows)
            + "</tbody></table>"
            + "<p>MCP：消费入口仅 consumer；建模入口仅 modelerMcp 且默认关闭。"
            + "本机所有者用 python -B -m server.mcp.owner &lt;profile&gt; --model on 开启。"
            + "客户端须携带 X-Profile-Id；工具错误看 isError，协议错误看 JSON-RPC error。</p>"
            + "".join(details)
            + "<details><summary>共享 schema 定义</summary><pre>"
            + escape(json.dumps(app.openapi().get("components", {}), ensure_ascii=False, indent=2))
            + "</pre></details></html>"
        )

    dist = ROOT / "web" / "dist"

    @app.get("/assets", include_in_schema=False)
    def legacy_assets() -> FileResponse:
        # /assets 同时是页面路由和静态目录，只有其下的文件按静态资源处理。
        if not (dist / "index.html").is_file():
            raise HTTPException(503, "前端尚未构建，请先运行构建命令")
        return FileResponse(dist / "index.html")

    if (dist / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def frontend(path: str) -> FileResponse:
        # Unknown API/asset paths must remain errors instead of returning an HTML success.
        if path.startswith(("api/", "mcp/", "assets/")) or path in {
            "api",
            "mcp",
            "assets",
        }:
            raise HTTPException(404, "未实现的接口或资源")
        if not (dist / "index.html").is_file():
            raise HTTPException(503, "前端尚未构建，请先运行构建命令")
        return FileResponse(dist / "index.html")

    return app


if __name__ == "__main__":
    from dev import main

    raise SystemExit(main(backend_only=True))
