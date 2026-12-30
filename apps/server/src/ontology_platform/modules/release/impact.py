"""草稿取当前基线和工作区，送审后仅按基线与冻结的正文编号还原。"""

from dataclasses import dataclass, replace
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..consumers import api as consumers
from ..ontology import api as ontology
from .changes import read_context
from .review_plan import Items
from .review_queue import review_snapshot


@dataclass(frozen=True)
class ReviewView:
    """两张图在求影响前分别裁剪，不能沿不可见的中间项反向走到其他域。"""

    before: ontology.DefinitionGraph
    after: ontology.DefinitionGraph
    direct: set[str]

    def document(self, key: str) -> Data:
        return self.after.documents.get(key) or self.before.documents[key]

    def comparable(self, items: Items) -> Items:
        """历史标记只比较双方可见的依赖和有效内容，隐藏的接口实现不能改变提示。"""
        return {
            key: replace(
                item,
                dependencies=ontology.review_dependencies(
                    self.before if item.content_id is None else self.after, str(key)
                ),
                effective_digest=ontology.review_digest(self.after, str(key)),
            )
            for key, item in items.items()
            if str(key) in self.direct
        }

    async def impact(
        self,
        conn: AsyncConnection,
        ctx: RequestContext,
        change_id: UUID,
        revision: int,
        base: int,
        *,
        definition_domains: set[UUID] | None = None,
        usage: consumers.UsageReader | None = None,
    ) -> Data:
        """复用定义的所有可见使用者都保留在清单中，单独标记有效内容是否变化。"""
        impacted = ontology.impacted_definitions(self.before, self.after, self.direct)
        if definition_domains is not None:
            # 跨组引用允许解析端点，并不授予端点组的变更历史或使用统计。
            impacted = {
                key
                for key in impacted
                if UUID(self.document(key)["domainId"]) in definition_domains
            }
        definitions = []
        domains = set()
        for key in sorted(impacted):
            doc = self.document(key)
            domains.add(doc["domainId"])
            if doc["kind"] == "linkType":
                for endpoint in (doc["from"], doc["to"]):
                    domains.add(self.document(endpoint)["domainId"])
            definitions.append(
                {
                    "stableId": key,
                    "name": doc.get("name", ""),
                    "kind": doc["kind"],
                    "domainId": doc["domainId"],
                    "direct": key in self.direct,
                    "effectiveChanged": ontology.effective_changed(self.before, self.after, key),
                }
            )
        applications = await consumers.impact(conn, ctx, impacted)
        return {
            "changeId": str(change_id),
            "revision": revision,
            "baseRelease": base,
            "definitions": definitions,
            "domains": [{"id": d, "name": ctx.domains[UUID(d)].name} for d in sorted(domains)],
            "applicationCount": None if applications is None else len(applications),
            **({"applications": applications} if applications is not None else {}),
            "usageLast30Days": await usage(conn, set(impacted), ctx.clock()) if usage else None,
        }


async def frozen_view(
    conn: AsyncConnection, before: ontology.DefinitionGraph, items: Items, readable: frozenset[UUID]
) -> ReviewView:
    """从这一版的全部项恢复候选集。不能拿重开后的工作区作为送审时的使用者集合。"""
    ids = {str(k): str(item.content_id) for k, item in items.items() if item.content_id}
    removed = {str(k) for k, item in items.items() if item.content_id is None}
    saved = await ontology.frozen_graph(conn, ids)
    after = before.overlay(saved.documents.values(), removed)
    direct = {str(k) for k, item in items.items() if item.read_domains <= readable}
    return ReviewView(
        ontology.review_view(before, readable), ontology.review_view(after, readable), direct
    )


async def get_impact(
    engine: AsyncEngine,
    ctx: RequestContext,
    change_id: UUID,
    *,
    usage: consumers.UsageReader | None = None,
) -> Data:
    """送审前的草稿预览。可见的直接改动以当前草稿指针为准。"""
    async with review_snapshot(engine, ctx) as (conn, current):
        change = await read_context(conn, current, change_id)
        if not change:
            raise DomainError("not_found")
        change.require_draft()
        # 同一张单里，其他组的草稿不可见时仍沿用该组已发布的端点。
        readable = ontology.model_domains(current)
        base = change.base_release
        before = await ontology.definition_graph(conn, base)
        after = await ontology.definition_graph(
            conn,
            base,
            change_id,
            draft_domains=access.permitted_domains(current, access.Operation.OPEN),
        )
        visible = ontology.review_view(after, readable)
        direct = {
            key
            for key in visible.documents
            if before.content_ids.get(key) != after.content_ids[key]
        }
        previous = ontology.review_view(before, readable)
        direct.update(previous.documents.keys() - after.documents.keys())
        view = ReviewView(previous, visible, direct)
        return await view.impact(conn, current, change_id, change.revision, base, usage=usage)
