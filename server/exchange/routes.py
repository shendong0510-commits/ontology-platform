"""提供本体 YAML 导入预览、导入与导出接口。"""

from typing import Any

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.api.contracts import ImportRequest
from server.api.pagination import page
from server.api.routing import register
from server.api.support import body, call, integer, queries
from server.kernel import AuthContext, OntologyService


class ImportDraftRequest(ImportRequest):
    previewHash: str | None = None


def _history_commits(history: dict[str, Any]) -> dict[int, dict[str, Any]]:
    # 早期提交没有 publication。用已合并的提案和批准记录还原，不回写历史。
    approved = {r["proposalId"]: r for r in history["reviews"] if r["decision"] == "approve"}
    reviews = {r["id"]: r for r in approved.values()}
    by_change = {
        p["changeSetId"]: approved[p["id"]]
        for p in history["proposals"]
        if p["status"] == "merged" and p["id"] in approved
    }
    commits = {}
    for commit in history["commits"]:
        summary = {k: v for k, v in commit.items() if k not in {"snapshot", "changes"}}
        publication = summary.setdefault(
            "publication", {"policy": "reviewed", "publisherId": commit["actorId"]}
        )
        if "comment" not in publication:
            review = reviews.get(publication.get("reviewId")) or by_change.get(
                commit["changeSetId"]
            )
            publication["comment"] = review.get("comment", "") if review else ""
            if review:
                publication.setdefault("reviewId", review["id"])
        commits[commit["ontologyVersion"]] = summary
    return commits


def install(router: APIRouter) -> None:
    @register(
        router,
        "GET",
        "/exports",
        "export_yaml",
        "models:export",
    )
    async def export(request: Request, profileId: str) -> JSONResponse:
        """导出指定已合并版本或改动单候选，两者互斥。候选清单记录基线与草稿修订。"""
        params = queries(request, {"version", "changeSet"})
        version = integer(params["version"]) if "version" in params else None
        return await call(
            request,
            profileId,
            "models:export",
            lambda s, c: s.export_yaml(c, version, change_set=params.get("changeSet")),
        )

    @register(
        router,
        "POST",
        "/imports",
        "import_yaml",
        "models:propose",
        model=ImportDraftRequest,
        status=201,
        idempotent=True,
    )
    async def ingest(request: Request, profileId: str) -> JSONResponse:
        """YAML 仅生成 import 来源的草稿；相同内容为 no-op"""
        data = body(request, ImportDraftRequest)
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: s.import_yaml(c, data),
            payload=data,
            idempotent=True,
            status=201,
        )

    @register(
        router,
        "POST",
        "/imports/preview",
        "import_yaml_preview",
        "models:propose",
        model=ImportRequest,
    )
    async def preview(request: Request, profileId: str) -> JSONResponse:
        """同一导入路径的临时草稿与规则校验，全部回滚，persisted=false"""
        data = body(request, ImportRequest)
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: s.preview_import_yaml(c, data),
            payload=data,
        )

    @register(
        router,
        "GET",
        "/history",
        "history",
        "models:read",
    )
    async def history(request: Request, profileId: str) -> JSONResponse:
        """完整资源历史及对应提交摘要"""
        params = queries(request, {"rid", "version", "pageSize", "cursor"})

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            history = service.history(ctx)
            commits = _history_commits(history)
            items = [
                {
                    "rid": row["resource_rid"],
                    "version": row["version"],
                    "deleted": bool(row["deleted"]),
                    "hash": row["hash"],
                    "document": row["document"],
                    "commit": commits[row["commit_version"]],
                }
                for row in history["versions"]
            ]
            if "rid" in params:
                items = [row for row in items if row["rid"] == params["rid"]]
            if "version" in params:
                version = integer(params["version"], minimum=1)
                items = [row for row in items if row["version"] == version]
            return page(
                service,
                ctx,
                items,
                operation="models:read",
                scope="history",
                parameters={k: v for k, v in params.items() if k in {"rid", "version"}},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "models:read", action)

    @register(
        router,
        "GET",
        "/rules",
        "rules",
        "rules:read",
    )
    async def rules(request: Request, profileId: str) -> JSONResponse:
        """规则目录，含启用、未实现与模型检查状态"""
        params = queries(request, {"pageSize", "cursor"})

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            return page(
                service,
                ctx,
                service.rules(ctx),
                operation="rules:read",
                scope="rules",
                parameters={},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "rules:read", action)
