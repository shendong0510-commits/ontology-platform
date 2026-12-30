"""工作台只叠加指定单里可见的草稿。业务视图和管理视图在服务端分开投影。"""

import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Protocol
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .action_rules import draft_findings
from .actions import action_effect, action_permitted
from .browse import browse, link_summary, manual, resource_counts
from .catalog import current_release
from .effective import definition_graph, workspace_graph
from .links import link_findings
from .removals import removals
from .retirement import check_replacements
from .reuse import REUSABLE, editable, reusable_ids, sources, validate_references
from .uses import ReferenceViews
from .view import LINKS, OPEN_DRAFTS, end_taken, models, query_args, valid_api_name


class Change(Protocol):
    """只读取改动单的状态和修订，单项权限按对象所属域单独判定。"""

    @property
    def revision(self) -> int: ...

    @property
    def status(self) -> str: ...

    def can_edit(self, ctx: RequestContext) -> bool: ...


class ReadChange(Protocol):
    async def __call__(
        self, conn: AsyncConnection, ctx: RequestContext, change_id: UUID, /
    ) -> Change | None: ...


@dataclass(frozen=True)
class Definitions:
    engine: AsyncEngine
    keys: CursorKeys
    read_change: ReadChange
    references: ReferenceViews = field(default_factory=ReferenceViews)

    @asynccontextmanager
    async def view(
        self, ctx: RequestContext, change: UUID | None, *, edit: bool = False
    ) -> AsyncIterator[tuple[AsyncConnection, Data]]:
        """在同一个只读快照中核对整单、取单项和签发续页位置。"""
        access.web_only(ctx)
        async with self.engine.begin() as conn:
            await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            meta: Data = {}
            if change is not None:
                item = await self.read_change(conn, ctx, change)
                if item is None or item.status != "draft":
                    raise DomainError("not_found")
                if edit and not item.can_edit(ctx):
                    raise DomainError("forbidden")
                meta = {"changeId": str(change), "changeRevision": item.revision}
            yield conn, meta

    async def counts(self, ctx: RequestContext, change: UUID | None, domain: UUID | None) -> Data:
        async with self.view(ctx, change) as (conn, _):
            return await resource_counts(conn, ctx, change, domain)

    async def page(
        self,
        ctx: RequestContext,
        change: UUID | None,
        domain: UUID | None,
        q: str,
        size: int | None,
        cursor: str | None,
        kind: str | None = "objectType",
        object_type: UUID | None = None,
        label: str | None = None,
        status: str | None = None,
        *,
        search: bool = False,
        workspace: bool = False,
    ) -> Data:
        """首批只传摘要，整单改动后旧游标失效。"""
        async with self.view(ctx, change) as (conn, meta):
            result = await browse(
                conn,
                ctx,
                self.keys,
                change,
                meta,
                domain,
                q,
                size,
                cursor,
                kind,
                object_type,
                label,
                status,
                search=search,
            )
            # 待移除项只随首页返回，不参与各页共用的查询条件。
            if workspace and change and cursor is None:
                result["removals"] = await removals(conn, ctx, change, meta, domain)
            return result

    async def uses(
        self,
        ctx: RequestContext,
        change: UUID | None,
        item: UUID,
        view: str,
        size: int | None,
        cursor: str | None,
    ) -> Data:
        """在同一次可读改动单快照里反查当前使用处或影响范围。"""
        async with self.view(ctx, change) as (conn, meta):
            return await self.references.uses(
                conn, ctx, self.keys, change, meta, item, view, size, cursor
            )

    async def detail(self, ctx: RequestContext, change: UUID | None, item: str) -> Data:
        """重复的暂用名称不能定位到唯一草稿时，要求从列表按稳定标识打开。"""
        if "\x00" in item:
            raise DomainError("invalid_input")
        async with self.view(ctx, change) as (conn, meta):
            by_name = re.fullmatch("[A-Za-z][A-Za-z0-9]{0,63}", item) is not None
            try:
                stable_id = None if by_name else UUID(item)
            except ValueError as exc:
                raise DomainError("not_found") from exc
            result = await conn.execute(
                text(
                    LINKS
                    + """
                    , saved AS ("""
                    + OPEN_DRAFTS
                    + """), choices AS (
                        SELECT stable_id,body,revision,model,NULL AS from_name,NULL AS to_name,
                               NULL AS from_api,NULL AS to_api,NULL::jsonb AS endpoint_marks
                        FROM visible
                        WHERE kind IN ('objectType','interface','sharedProperty','valueType')
                        UNION ALL
                        SELECT stable_id,body,revision,model,NULL,NULL,NULL,NULL,NULL
                        FROM functions WHERE revision IS NULL OR model
                        UNION ALL
                        SELECT stable_id,body,revision,model,object_name,NULL,NULL,NULL,NULL
                        FROM actions WHERE revision IS NULL OR model
                        UNION ALL
                        SELECT stable_id,body,revision,model,from_name,to_name,from_api,to_api,
                               endpoint_marks FROM links
                    )
                    SELECT choices.*,EXISTS (
                        SELECT FROM saved d WHERE d.stable_id=choices.stable_id
                            AND d.change_id<>:change
                    ) AS other FROM choices
                    WHERE stable_id=:id OR (model AND lower(body->>'apiName')=lower(:name))
                    LIMIT 2
                    """
                ),
                {
                    **query_args(ctx, None, change),
                    "id": stable_id,
                    "name": item if by_name else None,
                },
            )
            rows = result.all()
            if not rows:
                raise DomainError("not_found")
            if len(rows) > 1:
                raise DomainError("state_conflict", "名称有重复，请从列表选择。")
            row = rows[0]
            if row.body["kind"] == "linkType":
                meta["summary"] = link_summary(dict(row._mapping))
                if change is not None and row.model:
                    meta["findings"] = await link_findings(conn, ctx, change, row.body)
            elif row.body["kind"] == "objectType":
                meta["links"] = await browse(
                    conn,
                    ctx,
                    self.keys,
                    change,
                    meta,
                    None,
                    "",
                    None,
                    None,
                    "linkType",
                    row.stable_id,
                )
            elif row.body["kind"] == "actionType":
                meta["model"] = row.model
                graph = await workspace_graph(conn, ctx, change if row.model else None)
                if row.model:
                    number = await current_release(conn, ctx)
                    current = (
                        await definition_graph(conn, number)
                        if change or number != ctx.release
                        else None
                    )
                    if row.revision is not None and change is not None:
                        meta["findings"] = draft_findings(ctx, row.body, graph, current)
                    elif not action_permitted(
                        ctx, row.body, graph, current, draft=change is not None
                    ):
                        raise DomainError("forbidden")
                target = graph.documents[row.body["objectType"]]
                meta.update(
                    effect=action_effect(row.body, target), objectTypeName=target.get("name", "")
                )
                if row.revision is None and row.model:
                    meta.update(graph.action_versions.get(str(row.stable_id), {}))
            elif row.body["kind"] in REUSABLE or row.body["kind"] in {"function", "query"}:
                meta["model"] = row.model
            if row.model and "basis" in row.body:
                graph = await workspace_graph(conn, ctx, change)
                meta["basisLabel"] = graph.basis_label(row.body)
            if change is not None and row.model:
                meta["inOtherDraft"] = row.other
            if row.revision is not None:
                meta["revision"] = row.revision
            doc = row.body
            if reusable_ids(doc):
                refs = await sources(
                    conn,
                    ctx,
                    change if row.model else None,
                    doc,
                    strict=False,
                    manual=not row.model,
                )
                doc = editable(doc, refs)
                if change and row.model:
                    try:
                        validate_references(doc, refs)
                    except DomainError as exc:
                        meta["findings"] = [
                            {
                                "stableId": str(row.stable_id),
                                "severity": "blocking",
                                "pointer": error.pointer,
                                "reason": error.reason,
                            }
                            for error in exc.fields or []
                        ]
            if row.model:
                await check_replacements(conn, ctx, change, doc, writing=False)
            return {**meta, "document": doc if row.model else manual(doc)}

    async def name_check(
        self,
        ctx: RequestContext,
        change: UUID,
        api_name: str,
        item: UUID | None,
        object_type: UUID | None = None,
    ) -> Data:
        """判重覆盖当前发布和本单。其他单只给出提醒，不返回作者、域或草稿名称。"""
        async with self.view(ctx, change, edit=True) as (conn, _):
            if object_type is not None:
                if not valid_api_name(api_name, prop=True):
                    return {"result": "invalid"}
                refs = await models(conn, ctx, change, {str(object_type)})
                obj = refs[str(object_type)]
                if obj["kind"] != "objectType":
                    raise DomainError("not_found")
                taken = any(
                    p.get("apiName", "").lower() == api_name.lower() for p in obj["properties"]
                ) or await end_taken(conn, ctx, change, str(object_type), api_name, item)
                return {"result": "taken" if taken else "available"}
            if not valid_api_name(api_name):
                return {"result": "invalid"}
            result = await conn.scalar(
                text(
                    """
                    WITH saved AS ("""
                    + OPEN_DRAFTS
                    + """), names AS (
                        SELECT s.change_id<>:change AS other,s.stable_id,s.body FROM saved s
                        UNION ALL
                        SELECT false,i.stable_id,c.body FROM platform.def_release_item i
                        JOIN platform.def_content c ON c.id=i.content_id
                        WHERE i.parent_id IS NULL AND i.start_release<=:release
                          AND (i.end_release IS NULL OR :release<i.end_release)
                          AND NOT EXISTS (SELECT FROM saved s
                              WHERE s.stable_id=i.stable_id AND s.change_id=:change)
                    )
                    SELECT CASE WHEN other THEN 'otherDraft' ELSE 'taken' END FROM names
                    WHERE stable_id IS DISTINCT FROM CAST(:item AS uuid)
                      AND lower(body->>'apiName')=lower(:name)
                    ORDER BY other LIMIT 1
                """
                ),
                {**query_args(ctx, None, change), "item": item, "name": api_name},
            )
            return {"result": result or "available"}
