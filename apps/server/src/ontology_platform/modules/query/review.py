"""按请求顺序复核定义、单个对象和已读完的集合。"""

from collections.abc import Awaitable, Callable
from uuid import UUID

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from . import evidence
from .calculations import replay_page
from .manifest import Read
from .reader import ObjectReader, origin
from .receipts import chain, page_digest

type Definitions = Callable[[RequestContext, list[Data]], Awaitable[list[Data]]]
MAX_ROWS = 5000
DENIED = {"forbidden", "not_found", "property_not_released", "unauthenticated"}


def checked(status: str, **details: object) -> Data:
    return {"access": "allowed", "status": status, **details}


async def check_object(reader: ObjectReader, ctx: RequestContext, read: Read, item: Data) -> Data:
    args: Data = {
        "ontology": reader.ontology_id,
        "objectSet": {"objectType": item["objectType"], "keys": [item["key"]]},
        "select": [],
    }
    page = await reader._read(ctx, args, "query_objects", "review", fixed=read)
    if not page["items"]:
        return checked("changed")
    title = page["items"][0]["title"]
    return checked(
        "unchanged" if item.get("title", title) == title else "changed", current={"title": title}
    )


async def check_set(reader: ObjectReader, ctx: RequestContext, read: Read, item: Data) -> Data:
    prior = await evidence.load(reader, ctx, UUID(item["receipt"]))
    prior.require_replay()
    # 先验证现在能读相应类型，再提供完成情况等原始读取信息。
    original = await prior.open(reader, ctx)
    async with reader.engine.connect() as tx:
        historical = "available" if await prior.retained(tx) else "unavailable"
    if not prior.complete:
        return checked("unknown", reason="incomplete", historical=historical)
    if prior.rows > MAX_ROWS:
        return checked("unknown", reason="too_large", historical=historical)
    invalid = checked("changed", reason="request_invalid", historical=historical)
    # 换了稳定标识或 API 名时，不能把旧请求交给同名的新定义执行。
    if any(
        k not in read.graph.names or read.graph.names[k] != original.graph.names.get(k)
        for k in prior.definitions
    ):
        return invalid
    args = {
        k: v for k, v in prior.request.items() if k not in {"release", "dataSnapshot", "cursor"}
    }
    if prior.tool != "get_metrics" and (prior.tool != "call_function" or "keys" not in args):
        args["pageSize"] = prior.size
    digest = ""
    while True:
        try:
            page = await replay_page(reader, ctx, args, prior.tool, read)
        except DomainError as error:
            if error.code == "invalid_input":
                return invalid
            raise
        digest = chain(digest, page_digest(page))
        if "next" not in page:
            break
        args = {**args, "cursor": page["next"]}
    return checked(
        "unchanged" if digest == prior.digest else "changed",
        historical=historical,
        current={"receipt": page["receipt"]},
    )


class Reviews:
    """定义比较由应用目录完成，查询模块只处理对象和回执。"""

    def __init__(self, reader: ObjectReader, definitions: Definitions):
        self.reader = reader
        self.definitions = definitions

    async def review(self, ctx: RequestContext, request: Data) -> Data:
        if not ctx.actor:
            raise DomainError("unauthenticated")
        origin(ctx)
        if ctx.application and (
            not ctx.authorization
            or not ctx.authorization.active
            or "platform:read" not in ctx.scopes
        ):
            raise DomainError("forbidden")
        if not self.reader.ontology_id:
            raise DomainError("dependency_unavailable")
        if request["ontology"] != self.reader.ontology_id:
            raise DomainError("invalid_input", "请核对本体 ID。")
        refs = request["refs"]
        definitions = [r["definition"] for r in refs if r["kind"] == "definition"]
        comparisons = iter(await self.definitions(ctx, definitions) if definitions else [])
        current = None
        results = []
        for item in refs:
            try:
                if item["kind"] == "definition":
                    result = next(comparisons)
                else:
                    if current is None:
                        current = await self.reader.open_read(ctx, {})
                    check = check_object if item["kind"] == "object" else check_set
                    result = await check(self.reader, ctx, current, item)
            except DomainError as error:
                if any(field.reason == "not_replayable" for field in error.fields or ()):
                    raise
                result = {"access": "denied" if error.code in DENIED else "unavailable"}
            results.append({"id": item["id"], **result})
        response: Data = {"release": ctx.release, "request": request, "items": results}
        if ctx.authorization:
            response["application"] = ctx.authorization.api_name
        return response
