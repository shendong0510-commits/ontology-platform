"""读取、搜索和按外部标识补取定义。三种入口固定同一发布，复用同一份可见目录。"""

from collections import OrderedDict
from datetime import timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import canonical
from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ...infra.pagination import Cursor
from ..access import api as access
from ..ontology import api as ontology
from .grants import visible_tools
from .projection import KINDS, STATUS, Directory, Published, normalized, order, select


def matches(names: dict[str, str], description: str, terms: list[str]) -> list[Data]:
    """同一词只计一次，名称、别名和 API 名精确匹配优先于包含匹配。"""
    hits = []
    for index, term in enumerate(terms):
        via = names.get(term)
        exact = bool(via)
        if not via:
            if any(term in name and field != "apiName" for name, field in names.items()):
                via = "partial"
            elif term in description:
                via = "description"
        if via:
            hits.append({"index": index, "via": via, "exact": exact})
    return hits


def search(view: Directory, kinds: set[str], terms: list[str]) -> list[Data]:
    """精确命中先按状态排，一般命中再比较匹配的词数。"""
    words = [normalized(term) for term in terms]
    if not all(words):
        raise DomainError("invalid_input", fields=[field_error(["terms"], "查找词不能为空。")])
    ranked = []
    for key, item in view.items.items():
        if item["kind"] not in kinds:
            continue
        hits = matches(view.published.names[key], normalized(item.get("description", "")), words)
        if hits:
            exact = any(hit["exact"] for hit in hits)
            rank = (
                not exact,
                0 if exact else -len(hits),
                STATUS.index(item["status"]),
                order(item),
            )
            result = select(item, "kind", "id", "version", "name", "status", "group", "replacedBy")
            ranked.append((rank, {**result, "matches": hits}))
    return [hit for _, hit in sorted(ranked, key=lambda pair: pair[0])]


async def page(
    rows: list[Data], ctx: RequestContext, keys: CursorKeys, request: Data, *, listing: bool
) -> Data:
    """不可变列表中的位置由发布、调用身份、权限代次和原参数共同绑定。"""
    params = {k: v for k, v in request.items() if k != "cursor"}
    cursor = Cursor(ctx, keys, {"catalog": params, "client": ctx.client_id})
    number, offset = 1, 0
    if "cursor" in request:
        number, offset = await cursor.read(request["cursor"])
    following = min(offset + 50, len(rows))
    result: Data = {"page": number}
    if listing:
        # 首页继续计数，但只序列化单项，避免再构造整个可见目录的字节串。
        size = 2
        for i in range(offset, len(rows) if number == 1 else following):
            size += len(canonical.encode(rows[i])) + int(i > offset)
            if i > offset and size > 16 * 1024:
                following = min(following, i)
                if number > 1:
                    break
        if number == 1:
            result["totalBytes"] = size
    result["items"] = rows[offset:following]
    if following < len(rows):
        result["next"] = cursor.issue([number + 1, following])
    return result


class Catalog:
    """按服务实例保留最近使用的少量发布。缓存命中也核对读取期限和当前身份。"""

    def __init__(self, engine: AsyncEngine, keys: CursorKeys, ontology_id: str | None) -> None:
        self.engine = engine
        self.keys = keys
        self.ontology_id = ontology_id
        self._cache: OrderedDict[int, Published] = OrderedDict()

    async def published(self, conn: AsyncConnection, release: int) -> Published:
        if release not in self._cache:
            graph = await ontology.definition_graph(conn, release)
            versions = await ontology.definition_versions(conn, release)
            self._cache[release] = Published(graph, versions)
            if len(self._cache) > 4:
                self._cache.popitem(last=False)
        self._cache.move_to_end(release)
        return self._cache[release]

    async def allowed_tools(self, ctx: RequestContext) -> set[str]:
        """单次列举只计算一次可见资源，执行工具时再按请求身份复核。"""
        if not ctx.actor or not ctx.authorization:
            return set()
        keys: set[str] = set()
        if ctx.authorization.resources:
            async with self.engine.connect() as conn:
                published = await self.published(conn, ctx.release)
            keys = published.visible(ctx)
        return set(visible_tools(ctx, keys))

    def _authorize(self, ctx: RequestContext, request: Data) -> None:
        """协议入口校验参数结构。应用、成员和范围均来自已核权的请求上下文。"""
        if not ctx.actor:
            raise DomainError("unauthenticated")
        if ctx.application is None:
            access.web_only(ctx)
        elif (
            not ctx.authorization
            or not ctx.authorization.active
            or "platform:read" not in ctx.scopes
        ):
            raise DomainError("forbidden")
        if not self.ontology_id:
            raise DomainError("dependency_unavailable", "尚未设置本体 ID。")
        if request["ontology"] != self.ontology_id:
            raise DomainError(
                "invalid_input", fields=[field_error(["ontology"], "请核对本体 ID。")]
            )

    async def measure(self, ctx: RequestContext, request: Data, *, protocol: int = 1) -> Data:
        """同一只读快照按定义版本合批。只核实定义，无需建立实例读取清单。"""
        self._authorize(ctx, request)
        refs = request["refs"]
        batches: dict[int, set[str]] = {}
        for ref in refs:
            names = batches.setdefault(int(ref["version"]), set())
            if ref["query"] in names:
                raise DomainError("invalid_input", fields=[field_error(["refs"], "查询引用重复。")])
            names.add(ref["query"])

        found = {}
        async with self.engine.begin() as conn:
            await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            if await access.current_generation(conn) != ctx.authz_generation or (
                await ontology.current_release(conn, ctx) != ctx.release
            ):
                raise DomainError("state_conflict")
            current = await self.published(conn, ctx.release)
            for version, names in batches.items():
                if version > ctx.release:
                    continue
                published = (
                    current if version == ctx.release else await self.published(conn, version)
                )
                for item in published.measures(
                    ctx, current, names, str(version), protocol=protocol
                ):
                    found[item["query"], item["version"]] = item

        result: Data = {"request": request, "items": [], "missing": []}
        if ctx.authorization:
            result["application"] = ctx.authorization.api_name
        for ref in refs:
            if match := found.get((ref["query"], ref["version"])):
                result["items"].append(match)
            else:
                result["missing"].append(ref)
        return result

    async def read(self, ctx: RequestContext, request: Data) -> Data:
        self._authorize(ctx, request)
        # JSON Schema 的整数允许 1.0 这样的数值。原请求保留给回显，内部版本统一用整数。
        release = int(request.get("release", ctx.release))
        if release > ctx.release:
            raise DomainError("invalid_input", "发布号不存在。")
        async with self.engine.connect() as conn:
            current = None
            if release < ctx.release:
                replaced = await ontology.release_time(conn, release + 1)
                if ctx.clock() >= replaced + timedelta(hours=24):
                    raise DomainError("snapshot_expired", "该发布已被替换超过读取期限。")
                current = await self.published(conn, ctx.release)
            published = await self.published(conn, release)
            result: Data = {"request": request, "release": release}
            if ctx.authorization:
                result["application"] = ctx.authorization.api_name
            if "terms" not in request and "refs" not in request:
                result["timeZone"] = await access.business_timezone(conn)
        view = published.project(ctx, current)
        ctx.release = release
        if "refs" in request:
            return {**result, **view.get(request["refs"], workspace=ctx.application is None)}
        kinds = set(request.get("kinds", KINDS))
        listing = "terms" not in request
        rows = (
            [item for item in view.items.values() if item["kind"] in kinds]
            if listing
            else search(view, kinds, request["terms"])
        )
        return {**result, **await page(rows, ctx, self.keys, request, listing=listing)}
