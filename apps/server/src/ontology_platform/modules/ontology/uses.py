"""按身份裁剪引用和影响范围。缓存仅保存原始定义图，不跨请求复用权限结论。"""

from collections import OrderedDict
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from .browse import hit
from .effective import DefinitionGraph, affected_ids, definition_graph
from .view import LINKS, query_args


def _direct(graph: DefinitionGraph, key: str) -> set[str]:
    """补上链接通过对象引用的主键。外键匹配起点主键，多对多匹配两端主键。"""
    users = graph.users.get(key, set())
    owner = graph.owners.get(key)
    if owner is None or graph.documents[owner].get("primaryKey") != key:
        return users
    return users | {
        item
        for item in graph.users.get(owner, ())
        if (link := graph.documents.get(item))
        and link["kind"] == "linkType"
        and (link["from"] == owner or (link["source"]["kind"] != "fk" and link["to"] == owner))
    }


def _impact(before: DefinitionGraph, after: DefinitionGraph, key: str) -> set[str]:
    """从具体属性反查时，不经所属对象扩展到所有兄弟属性及其使用方。"""
    owner = after.owners.get(key)
    if owner is None:
        return affected_ids(before, after, [key])
    reached: set[str] = set()
    pending = [key]
    while pending:
        current = pending.pop()
        for graph in (before, after):
            users = set(graph.dependents(current))
            if graph.owners.get(current) == owner:
                # 仅包含该属性不构成使用。主键、标题等显式引用仍要列出所属对象。
                users.discard(owner)
                users.update(_direct(graph, current))
            pending.extend(users - reached - {key, owner})
            reached.update(users)
    return reached - {key}


class ReferenceViews:
    """按服务实例保留最近的发布和候选视图，缓存键绑定发布、单及整单修订。"""

    def __init__(self) -> None:
        self._cache: OrderedDict[tuple[int, UUID | None, int], DefinitionGraph] = OrderedDict()

    async def _graph(
        self, conn: AsyncConnection, release: int, change: UUID | None, revision: int
    ) -> DefinitionGraph:
        key = release, change, revision
        if key not in self._cache:
            if change is None:
                graph = await definition_graph(conn, release)
            else:
                base = await self._graph(conn, release, None, 0)
                rows = (
                    await conn.execute(
                        text("""
                    SELECT c.id,c.body,d.is_removal FROM platform.change_draft d
                    JOIN platform.def_content c ON c.id=d.content_id
                    WHERE d.change_id=:change AND d.is_open
                """),
                        {"change": change},
                    )
                ).all()
                graph = base.overlay(
                    (r.body for r in rows if not r.is_removal),
                    (r.body["stableId"] for r in rows if r.is_removal),
                )
                graph.content_ids.update(
                    (r.body["stableId"], str(r.id)) for r in rows if not r.is_removal
                )
            self._cache[key] = graph
            if len(self._cache) > 4:
                self._cache.popitem(last=False)
        self._cache.move_to_end(key)
        return self._cache[key]

    async def uses(
        self,
        conn: AsyncConnection,
        ctx: RequestContext,
        keys: CursorKeys,
        change: UUID | None,
        meta: Data,
        item: UUID,
        view: str,
        size: int | None,
        cursor: str | None,
    ) -> Data:
        """先裁剪反查路径，再按顶层使用者去重和分页。无权项不出现在名字、计数和游标中。"""
        binding = Cursor(ctx, keys, {"list": "uses", "view": view, "item": str(item), **meta})
        last = (await binding.read(cursor))[0] if cursor else ""
        rows = await conn.execute(
            text(
                LINKS
                + """
            SELECT stable_id,revision FROM visible WHERE model AND kind NOT IN ('linkType','function','query','actionType')
            UNION ALL SELECT stable_id,revision FROM actions WHERE model
            UNION ALL SELECT stable_id,revision FROM functions WHERE model
            UNION ALL SELECT stable_id,revision FROM links WHERE model
        """
            ),
            query_args(ctx, None, change),
        )
        revisions = {str(row.stable_id): row.revision for row in rows}
        key = str(item)
        if not revisions:
            raise DomainError("not_found")
        baseline = await self._graph(conn, ctx.release, None, 0)
        candidate = await self._graph(conn, ctx.release, change, meta.get("changeRevision", 0))

        # 可见已发布项不等于可见它的草稿。切掉不可见的中间依赖，不能只在最后一跳过滤。
        def permitted(graph: DefinitionGraph) -> DefinitionGraph:
            if graph.documents.keys() == revisions.keys() and all(
                revisions[k] or graph.documents[k] is baseline.documents.get(k) for k in revisions
            ):
                return graph
            return DefinitionGraph(
                current
                for k, rev in revisions.items()
                if (current := (graph if rev else baseline).documents.get(k))
            )

        before = permitted(baseline)
        after = permitted(candidate)
        if key not in after.documents:
            parent = after.owners.get(key)
            if parent is None or after.documents[parent]["kind"] != "objectType":
                raise DomainError("not_found")
        direct = _direct(after, key)
        previous_only: set[str] = set()
        if view == "impact":

            def owners(graph: DefinitionGraph, changed: set[str]) -> set[str]:
                return {graph.owners.get(k, before.owners.get(k, k)) for k in changed}

            current = owners(after, _impact(after, after, key))
            targets = owners(after, _impact(before, after, key))
            previous_only = targets - current
        else:
            targets = {after.owners.get(k, k) for k in direct}
        items = []
        for owner in sorted(targets & after.documents.keys() - {key}):
            if owner <= last:
                continue
            doc = after.documents[owner]
            entry = hit(doc, True, revisions[owner])
            if owner in previous_only:
                entry["previousOnly"] = True
            if fields := [
                p["stableId"] for p in doc.get("properties", []) if p["stableId"] in direct
            ]:
                entry["properties"] = fields
            if impl := after.implementations.get(key, {}).get(owner):
                entry["implementation"] = impl
            items.append(entry)
            if len(items) > page_size(size):
                break
        return {"kind": "definitions", **meta, **binding.page(items, size, ["id"])}
