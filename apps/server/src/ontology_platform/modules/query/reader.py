"""各协议和内部试算都从这里按当前身份读取，执行期间不持有平台库事务。"""

import asyncio
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID, uuid7

from asyncmy.errors import Error
from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.doris import RowLimitExceeded
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..data import api as data
from .aggregate import aggregate as aggregate_groups
from .calculations import Calculation, ReceiptReplayer
from .compiler import Scan, Statement
from .manifest import (
    CommitSeqSource,
    Continuation,
    Read,
    ReadCheck,
    binding,
    no_commits,
    open_read,
    resume,
)
from .objects import Page
from .receipts import write_receipt
from .sets import ObjectSet
from .values import freshness
from .views import registered_request
from .visibility import prominent_properties, view

# 只有工作台概览共用这一批等待时间。业务查询与聚合仍沿用各自的时限。
_COUNT_SECONDS = 2.0

type PointRequests = tuple[tuple[UUID, str, frozenset[UUID]], ...]
type ObjectValues = dict[tuple[UUID, str], dict[UUID, object]]


@dataclass
class PointBatch:
    """同一清单内的点查结果。组合读取只对外签发一张完整回执。"""

    values: ObjectValues = field(default_factory=dict)
    summaries: dict[tuple[UUID, str], Data] = field(default_factory=dict)
    snapshots: dict[str, int] = field(default_factory=dict)
    definitions: set[str] = field(default_factory=set)
    scopes: dict[str, Data] = field(default_factory=dict)
    freshness: dict[str, Data] = field(default_factory=dict)
    issues: list[Data] = field(default_factory=list)


def origin(ctx: RequestContext) -> str:
    """业务入口只信任已登记的客户端用途，浏览器必须已有工作台会话。"""
    if ctx.application is None:
        access.web_only(ctx)
        return "browse"
    return "agent" if ctx.authorization and ctx.authorization.purpose == "agent_read" else "api"


class ObjectReader:
    def __init__(
        self,
        engine: AsyncEngine,
        keys: CursorKeys,
        ontology_id: str | None,
        probe: data.Probe,
        limit: int = 16,
        commits: CommitSeqSource = no_commits,
    ) -> None:
        self.engine = engine
        self.keys = keys
        self.ontology_id = ontology_id
        self.probe = probe
        self.slots = asyncio.Semaphore(limit)
        self.commits = commits
        self.replayer: ReceiptReplayer | None = None

    async def open_read(
        self, ctx: RequestContext, request: Data, *, check: ReadCheck | None = None
    ) -> Read:
        """内部调用方可先固定清单，多次查询传回它的编号。"""
        return await open_read(self.engine, ctx, request, self.commits, check=check)

    async def candidate_scope(
        self, ctx: RequestContext, request: Data
    ) -> tuple[Read, Continuation | None]:
        """候选范围取自发布定义。先核对原请求和游标，再按同一清单编译对象集。"""
        if "cursor" not in request:
            return await self.open_read(ctx, request), None
        release, mid, previous = await resume(
            ctx, self.keys, "list_action_candidates", request, "precheck"
        )
        read = await open_read(self.engine, ctx, request, self.commits, pinned=(release, mid))
        return read, previous

    async def candidate_page(
        self,
        ctx: RequestContext,
        read: Read,
        request: Data,
        object_set: Data,
        fields: list[str],
        points: PointBatch,
        *,
        previous: Continuation | None = None,
        keys: list[str | int] | None = None,
    ) -> Data:
        """列表和批量预检均由授权对象查询执行，只有行动服务签发完整回执。"""
        args = {
            "ontology": request["ontology"],
            "objectSet": object_set,
            "select": fields,
            "count": keys is None,
            "pageSize": len(keys) if keys else request.get("pageSize", 50),
        }
        if keys and "searchAround" not in object_set:
            args["objectSet"] = {**object_set, "keys": keys}
        return await self._read(
            ctx,
            args,
            "list_action_candidates",
            "precheck",
            fixed=read,
            points=points,
            cursor_request=request,
            previous=previous,
            target_keys=keys,
        )

    async def lookup(
        self, ctx: RequestContext, request: Data, *, source: str | None = None
    ) -> Data:
        return await self._read(ctx, request, "lookup_objects", source or origin(ctx))

    async def query(self, ctx: RequestContext, request: Data, *, source: str | None = None) -> Data:
        return await self._read(ctx, request, "query_objects", source or origin(ctx))

    async def aggregate(
        self, ctx: RequestContext, request: Data, *, source: str | None = None
    ) -> Data:
        return await self._read(ctx, request, "aggregate_objects", source or origin(ctx))

    async def counts(self, ctx: RequestContext, ids: list[str]) -> dict[str, int | None]:
        """仅工作台概览使用。整批共用当前发布和快照，单表未就绪不影响其余计数。"""
        access.web_only(ctx)
        if not 1 <= len(ids) <= 100 or len(set(ids)) != len(ids):
            raise DomainError("invalid_input")
        deadline = asyncio.get_running_loop().time() + _COUNT_SECONDS
        try:
            async with asyncio.timeout_at(deadline):
                read = await open_read(self.engine, ctx, {}, self.commits, persist=False)
        except TimeoutError as exc:
            # 未取得核权后的快照时，不能把整批失败伪装成每张表都无数据。
            raise DomainError("query_timeout") from exc

        async def count(key: str) -> int | None:
            doc = read.graph.documents.get(key)
            if not doc or doc["kind"] != "objectType" or not doc.get("apiName"):
                return None
            try:
                obj = view(ctx, read, doc["apiName"])
                scan = Scan(read, obj, [])
                if scan.empty:
                    return 0
                # 按同一截止点分别取消；包含核表、并发槽、首连和查询，已返回的其他项不受影响。
                # 让底层驱动完成有界清理。外部取消继续向上传播。
                async with asyncio.timeout_at(deadline):
                    await self._verify(read, set(scan.tables))
                    rows = await self._run(ctx, scan.select("COUNT(*)"))
                    return int(rows[0][0])
            except DomainError, TimeoutError:
                return None

        values = await asyncio.gather(*(count(k) for k in ids))
        return dict(zip(ids, values, strict=True))

    async def _verify(self, read: Read, tables: set[str]) -> None:
        async with self.engine.connect() as tx:
            for table in tables:
                await data.schema_at(tx, UUID(table), read.point(table)["snapshot"])

    async def _run(self, ctx: RequestContext, statement: Statement) -> list[tuple[Any, ...]]:
        try:
            await asyncio.wait_for(self.slots.acquire(), timeout=2)
        except TimeoutError as exc:
            raise DomainError("rate_limited", retry_after=1) from exc
        try:
            sql, params = statement
            return await self.probe.query(ctx.trace, sql, *params)
        except TimeoutError as exc:
            raise DomainError("query_timeout") from exc
        except RowLimitExceeded as exc:
            raise DomainError("limit_exceeded", limit="rows") from exc
        except (Error, EOFError, OSError, ValidationError) as exc:
            if isinstance(exc, Error) and "overflow" in str(exc).lower():
                raise DomainError("limit_exceeded", limit="precision") from exc
            raise DomainError("data_unavailable", "无法读取指定快照，请核对数据来源。") from exc
        finally:
            self.slots.release()

    async def registered(self, ctx: RequestContext, args: Data, source: str) -> Data:
        return await self._read(ctx, args, "call_function", source)

    async def _read(
        self,
        ctx: RequestContext,
        args: Data,
        tool: str,
        source: str,
        *,
        fixed: Read | None = None,
        replay: UUID | None = None,
        points: PointBatch | None = None,
        inputs: Calculation | None = None,
        cursor_request: Data | None = None,
        previous: Continuation | None = None,
        target_keys: list[str | int] | None = None,
    ) -> Data:
        if not ctx.actor:
            raise DomainError("unauthenticated")
        if not self.ontology_id:
            raise DomainError("dependency_unavailable", "尚未设置本体 ID。")
        if args.get("ontology") != self.ontology_id:
            raise DomainError("invalid_input", "请核对本体 ID。")
        pinned = None
        if "cursor" in args:
            release, mid, previous = await resume(ctx, self.keys, tool, args, source)
            pinned = (release, mid)
        read = fixed or await open_read(self.engine, ctx, args, self.commits, pinned=pinned)
        lookup = tool == "lookup_objects"
        aggregate = tool == "aggregate_objects"
        params = args
        registered = None
        calls: set[str] = set()
        if tool == "call_function":
            if self.replayer is None:
                raise DomainError("dependency_unavailable")
            registered = self.replayer.verify(ctx, args, read)
            params = registered_request(registered, read, args)
            aggregate = registered["operation"] == "aggregate"
        obj = params.get("objectSet", {})
        checked = False

        async def execute(statement: Statement) -> list[tuple[Any, ...]]:
            nonlocal checked
            if not checked:
                # 编译完成后才校验各端全部读取点，不给旧清单补新表。
                await self._verify(read, set().union(*page.sources.values()))
                checked = True
            return await self._run(ctx, statement)

        page: Page | ObjectSet
        if aggregate or "searchAround" in obj or "interface" in obj:
            page = ObjectSet(
                ctx, read, params, previous, execute, aggregate, target_keys=target_keys
            )
            result = await aggregate_groups(page) if aggregate else await page.objects()
        else:
            visible = view(ctx, read, args["objectType"] if lookup else obj["objectType"])
            page = Page(read, visible, params, previous, execute)
            result = await page.lookup(ctx) if lookup else await page.objects()
        snapshots = {k: read.point(k)["snapshot"] for ts in page.sources.values() for k in ts}
        receipt = previous.receipt if previous else replay or uuid7()
        number = previous.page if previous else 1
        result.update(
            request=args,
            release=read.release,
            receipt=str(receipt),
            page=number,
            dataSnapshot=str(read.id),
            dataVersion=read.version(snapshots),
            rowScope=[item.rows() for item in page.views.values()],
            withheld=[
                {"objectType": name, "property": k, "reason": "not_released"}
                for name, item in page.views.items()
                for k in sorted(item.withheld)
                if "select" not in params and not aggregate
            ],
            issues=page.issues,
            freshness=[
                freshness(
                    name,
                    [read.point(t) for t in sorted(tables)],
                    ctx.clock(),
                    committed_at=read.opened_at
                    if page.views[name].doc["source"]["kind"] == "action"
                    else None,
                )
                for name, tables in page.sources.items()
            ],
        )
        if registered:
            identity = registered["stableId"]
            calls.add(identity)
            result["function"] = {
                "id": registered["apiName"],
                "version": str(read.versions[identity]),
            }
            result["operation"] = registered["operation"]
        if ctx.authorization:
            result["application"] = ctx.authorization.api_name
        if page.more:
            cursor = binding(
                ctx, self.keys, tool, cursor_request or args, source, read.release, read.id
            )
            state = {
                "receipt": str(receipt),
                "page": number + 1,
                "key": page.anchor if isinstance(page, ObjectSet) else result["items"][-1]["key"],
                "policy": page.policy,
                "similar": page.similar,
                "total": result.get("total"),
            }
            prefix = f"{read.release}:{read.id}:"
            token = prefix + cursor.issue([page.position, state])
            if len(token) > 4096:
                token = prefix + cursor.issue([None, state])
                if len(token) > 4096:
                    raise DomainError("invalid_input", "主键过长，无法生成游标。")
            result["next"] = token
        if inputs is not None:
            inputs.snapshots.update(snapshots)
            inputs.definitions.update(page.used)
            inputs.resources.update(
                key
                for key in page.used
                if read.graph.documents.get(key, {}).get("kind") in {"objectType", "linkType"}
            )
            return result
        if points is not None:
            points.snapshots.update(snapshots)
            points.definitions.update(page.used)
            points.scopes.update({name: item.rows() for name, item in page.views.items()})
            points.freshness.update({item["objectType"]: item for item in result["freshness"]})
            points.issues.extend(page.issues)
            return result
        # 复现原页只比较摘要，不在原回执上追加，也不重复计为新的读取。
        if replay:
            return result
        try:
            await write_receipt(
                self.engine,
                ctx,
                read,
                request=args,
                result=result,
                resources=page.resources | calls,
                definitions=page.used | calls,
                snapshots=snapshots,
                source=source,
                tool=tool,
            )
        except SQLAlchemyError as exc:
            raise DomainError("dependency_unavailable", "读取回执未保存，请稍后重试。") from exc
        return result

    async def read_objects(
        self,
        ctx: RequestContext,
        requests: PointRequests,
        *,
        source: str = "trial",
    ) -> ObjectValues:
        """按稳定 ID 批量取值，同一类型和属性集合合并读取，缺行不补空值。"""
        if not requests:
            return {}
        read = await self.open_read(ctx, {})
        return (await self.read_points(ctx, read, requests, source=source)).values

    async def read_points(
        self, ctx: RequestContext, read: Read, requests: PointRequests, *, source: str
    ) -> PointBatch:
        """预检和提交固定清单批读，另取授权重点属性。其他内部调用保留逐次读取的回执。"""
        points = PointBatch()
        collect = source in {"precheck", "submit"}
        # 两个行动参数可以引用同一个对象的不同属性。仅合并同一个键的请求。
        required: dict[tuple[UUID, str], set[UUID]] = defaultdict(set)
        for type_id, key, attrs in requests:
            required[type_id, key].update(attrs)
        batches: dict[tuple[UUID, frozenset[UUID]], set[str]] = defaultdict(set)
        for (type_id, key), needed in required.items():
            batches[type_id, frozenset(needed)].add(key)
        for (type_id, attrs), keys in batches.items():
            doc = read.graph.documents.get(str(type_id))
            if not doc or doc["kind"] != "objectType":
                raise DomainError("not_found")
            visible = view(ctx, read, doc["apiName"])
            if any(str(p) not in visible.by_id for p in attrs):
                raise DomainError("invalid_input")
            mapping = {visible.by_id[str(p)]["apiName"]: p for p in sorted(attrs)}
            visible.check(set(mapping))
            prominent = prominent_properties(visible) if collect else []
            for prop in prominent:
                mapping[prop["apiName"]] = UUID(prop["stableId"])
            ordered = sorted(keys)
            for start in range(0, len(keys), 200):
                args = {
                    "ontology": self.ontology_id,
                    "dataSnapshot": str(read.id),
                    "objectSet": {"objectType": visible.name, "keys": ordered[start : start + 200]},
                    "select": list(mapping),
                    "pageSize": 200,
                }
                try:
                    batch = await self._read(
                        ctx,
                        args,
                        "query_objects",
                        source,
                        fixed=read,
                        points=points if collect else None,
                    )
                except DomainError as error:
                    if source != "precheck" or error.code != "data_not_ready":
                        raise
                    # 未就绪不表示属性为空，也不能据此断言对象不存在。
                    points.scopes[visible.name] = visible.rows()
                    continue
                for item in batch["items"]:
                    ref = type_id, str(item["key"])
                    props = item["properties"]
                    points.values[ref] = {
                        mapping[k]: v for k, v in props.items() if mapping[k] in attrs
                    }
                    if collect:
                        points.summaries[ref] = {
                            **item,
                            "properties": {p["apiName"]: props[p["apiName"]] for p in prominent},
                        }
        return points
