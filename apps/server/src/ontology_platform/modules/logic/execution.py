"""函数正式调用、按定义版本解释和同一输入上的两版试算。"""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from sqlalchemy import text

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from ..query import api as query
from .bindings import Bindings
from .executor import Batch, artifact_error
from .inputs import calculate, objects, reject, validate
from .metrics import Selection, select
from .registration import Registration
from .views import resolve_view


def authorize(
    ctx: RequestContext,
    doc: Data,
    graph: ontology.DefinitionGraph,
    current: ontology.DefinitionGraph,
) -> None:
    """按稳定编号查当前授权，同时检查旧版和当前版各自的依赖，不能从旧版绕过收窄。"""
    latest = current.documents.get(doc["stableId"])
    if not latest or latest["kind"] != doc["kind"]:
        raise DomainError("not_found")
    resource = access.ResourceRef(UUID(latest["domainId"]), UUID(doc["stableId"]))
    access.require(ctx, access.Operation.READ_MANUAL, resource)
    access.require(ctx, access.Operation.CALL, resource)
    issues = {ontology.function_input_issue(ctx, doc, graph, current=current)}
    if graph is not current:
        issues.add(ontology.function_input_issue(ctx, latest, current))
    if "not_found" in issues:
        raise DomainError("not_found")
    if "property_not_released" in issues:
        raise DomainError("property_not_released")


def resolve(
    ctx: RequestContext,
    name: str,
    graph: ontology.DefinitionGraph,
    current: ontology.DefinitionGraph,
) -> Data:
    doc = next(
        (
            d
            for d in graph.documents.values()
            if d["kind"] in {"function", "query"} and d["apiName"] == name
        ),
        None,
    )
    if not doc:
        raise DomainError("not_found")
    authorize(ctx, doc, graph, current)
    return doc


def comparison(versions: list[Data], **identity: object) -> Data:
    draft = versions[0]
    item: Data = {**identity, "draft": draft, "changed": []}
    if len(versions) == 2:
        item["published"] = versions[1]
        before, after = versions[1]["outputs"], draft["outputs"]
        item["changed"] = [
            k
            for k in sorted(before.keys() | after.keys())
            if canonical.encode(before.get(k)) != canonical.encode(after.get(k))
        ]
    return item


@dataclass(frozen=True)
class Execution:
    reader: query.ObjectReader
    definitions: ontology.Definitions
    registration: Registration
    executor_address: str | None = None

    def _enabled(self, docs: list[Data]) -> None:
        for doc in docs:
            kind = doc["implementation"]["kind"]
            if kind == "expression":
                continue
            if (
                kind != "python"
                or not self.executor_address
                or not self.registration.repository.artifacts
            ):
                reject("not_callable", "function")

    def _request(self, ctx: RequestContext, args: Data) -> None:
        if not ctx.actor:
            raise DomainError("unauthenticated")
        if ctx.application and (
            not ctx.authorization
            or not ctx.authorization.active
            or "platform:read" not in ctx.scopes
        ):
            raise DomainError("forbidden")
        if not self.reader.ontology_id:
            raise DomainError("dependency_unavailable")
        if args.get("ontology") != self.reader.ontology_id:
            raise DomainError("invalid_input", "请核对本体 ID。")

    def verify(self, ctx: RequestContext, request: Data, read: query.Read) -> Data:
        """查证原回执前只核对可见性，不读取行，也不改写回执。"""
        self._request(ctx, request)
        if "optionKeys" in request:
            group = resolve(ctx, request["group"], read.graph, read.current)
            select(ctx, group, request["optionKeys"], read.graph, read.current)
            return group
        return resolve(ctx, request["function"], read.graph, read.current)

    async def replay(
        self, ctx: RequestContext, request: Data, read: query.Read
    ) -> query.Calculation:
        if "optionKeys" in request:
            self._request(ctx, request)
            group = resolve(ctx, request["group"], read.graph, read.current)
            selection = select(ctx, group, request["optionKeys"], read.graph, read.current)
            return await self._metrics(ctx, request, read, group, selection)
        doc = self.verify(ctx, request, read)
        self._enabled([doc])
        validate([doc], request.get("arguments", {}), read.opened_at)
        return await self._compute(ctx, request, read, doc)

    async def _compute(
        self, ctx: RequestContext, request: Data, read: query.Read, doc: Data
    ) -> query.Calculation:
        calculation = await objects(self.reader, ctx, read, [doc], request, self.executor_address)
        result = calculation.result
        result["items"] = [{"key": r["key"], **r["versions"][0]} for r in result["items"]]
        result["request"] = request
        result["function"] = {"id": doc["apiName"], "version": str(read.versions[doc["stableId"]])}
        impl = doc["implementation"]
        if impl["kind"] == "python":
            result["function"].update(manifest=impl["manifest"], artifact=impl["artifact"])
        return calculation

    async def call(self, ctx: RequestContext, args: Data) -> Data:
        source = query.origin(ctx)
        self._request(ctx, args)
        if "keys" not in args:
            return await self.reader.registered(ctx, args, source)
        if {"where", "pageSize", "cursor"} & args.keys():
            raise DomainError("invalid_input", "按键调用不能另加筛选或分页。")
        doc: Data

        def check(
            graph: ontology.DefinitionGraph, current: ontology.DefinitionGraph, opened: datetime
        ) -> None:
            nonlocal doc
            doc = resolve(ctx, args["function"], graph, current)
            self._enabled([doc])
            validate([doc], args.get("arguments", {}), opened)

        read = await self.reader.open_read(ctx, args, check=check)
        calculation = await self._compute(ctx, args, read, doc)
        return await calculation.finish(self.reader, ctx, read, args, source)

    async def metrics(self, ctx: RequestContext, args: Data) -> Data:
        source = query.origin(ctx)
        self._request(ctx, args)
        group: Data
        selection: Selection

        def check(
            graph: ontology.DefinitionGraph, current: ontology.DefinitionGraph, opened: datetime
        ) -> None:
            nonlocal group, selection
            group = resolve(ctx, args["group"], graph, current)
            selection = select(ctx, group, args["optionKeys"], graph, current)

        read = await self.reader.open_read(ctx, args, check=check)
        calculation = await self._metrics(ctx, args, read, group, selection)
        return await calculation.finish(self.reader, ctx, read, args, source)

    async def _metrics(
        self,
        ctx: RequestContext,
        args: Data,
        read: query.Read,
        group: Data,
        selection: Selection,
    ) -> query.Calculation:
        self._enabled([group])
        validate([group], args.get("arguments", {}), read.opened_at)
        keys = list({str(k): k for k in selection.keys}.values())
        calc = await self._compute(ctx, {**args, "keys": keys}, read, group)
        page = calc.result
        page["request"] = args
        page["group"] = page.pop("function")
        page["items"] = selection.results(args["optionKeys"], page)
        calc.definitions.update(selection.actions)
        return calc

    async def rule(self, ctx: RequestContext, args: Data) -> Data:
        """规则正文只读不可变的定义版本，不要求原数据快照仍在保留期内。"""
        query.origin(ctx)
        self._request(ctx, args)
        release = int(args["version"])
        if release > ctx.release:
            raise DomainError("not_found")
        async with self.reader.engine.begin() as tx:
            await tx.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            if await access.current_generation(tx) != ctx.authz_generation or (
                await ontology.current_release(tx, ctx) != ctx.release
            ):
                raise DomainError("state_conflict")
            graph = await ontology.definition_graph(tx, release)
            current = (
                graph
                if release == ctx.release
                else await ontology.definition_graph(tx, ctx.release)
            )
            versions = await ontology.definition_versions(tx, release)
        doc = resolve(ctx, args["rule"], graph, current)
        if versions.get(doc["stableId"]) != release:
            raise DomainError("not_found")
        if doc["implementation"]["kind"] != "expression":
            reject("not_expression", "rule")
        rule = ontology.function_catalog(doc, graph)
        rule.pop("implementation")
        rule.pop("metricGroup", None)
        rule.update(id=doc["apiName"], version=args["version"], outputs=doc["outputs"])
        result: Data = {"request": args, "rule": rule}
        if ctx.authorization:
            result["application"] = ctx.authorization.api_name
        return result

    async def _query_trial(
        self,
        ctx: RequestContext,
        args: Data,
        meta: Data,
        docs: list[Data],
        graph: ontology.DefinitionGraph,
    ) -> Data:
        """在已发布的授权对象上试读两版首页，隐藏内部查询的续页令牌。"""
        draft = docs[0]
        checks = await self.registration.check_function(
            draft, graph, draft=len(docs) == 1 or draft != docs[1]
        )
        if any(check["severity"] == "blocking" for check in checks):
            reject("invalid_definition", "change")
        read = await self.reader.open_read(ctx, {})
        calculation = query.Calculation(result=meta)
        stable = draft["stableId"]
        if stable in read.versions:
            calculation.definitions.add(stable)
            calculation.resources.add(stable)
        scopes: Data = {}
        for doc, name in zip(docs, ("draft", "published")):
            resolve_view(doc, read.graph, stored=True)
            params = query.registered_request(doc, read, args)
            page = await calculation.inputs(
                self.reader, ctx, read, {"ontology": self.reader.ontology_id, **params}
            )
            page["more"] = page.pop("next", None) is not None
            page["operation"] = doc["operation"]
            calculation.result[name] = page
            scopes.update({s["objectType"]: s for s in page["rowScope"]})
        calculation.result["rowScope"] = list(scopes.values())
        request = {
            **args,
            "function": draft.get("apiName", stable),
            "ontology": self.reader.ontology_id,
        }
        return await calculation.finish(self.reader, ctx, read, request, "trial")

    async def trial(self, ctx: RequestContext, stable: UUID, args: Data) -> Data:
        change = UUID(args["change"]) if "change" in args else None
        key = str(stable)
        sample = "samples" in args
        if change is None:
            if args.keys() != {"release", "samples"}:
                reject("invalid_input", "samples")
            if args["release"] != ctx.release:
                raise DomainError("state_conflict", "当前发布版本已变化，请刷新后重新试算。")
        elif "release" in args:
            reject("invalid_input", "release")
        async with self.definitions.view(ctx, change) as (tx, meta):
            current = await ontology.definition_graph(tx, ctx.release)
            graph = await ontology.workspace_graph(tx, ctx, change) if change else current
            versions = await ontology.definition_versions(tx, ctx.release)
            zone = await access.business_timezone(tx) if sample else None
        draft = graph.documents.get(key)
        if not draft or draft["kind"] not in {"function", "query"}:
            raise DomainError("not_found")
        access.require(ctx, access.Operation.EDIT, access.ResourceRef(UUID(draft["domainId"])))
        authorize(ctx, draft, graph, graph)
        docs = [draft]
        if published := current.documents.get(key):
            if change:
                authorize(ctx, published, current, current)
                docs.append(published)
            meta["publishedVersion"] = str(versions[key])
        if draft["kind"] == "query":
            if args.keys() - {"change", "where", "pageSize"}:
                reject("invalid_input", "change")
            return await self._query_trial(ctx, args, meta, docs, graph)
        if (
            sample == ("keys" in args)
            or (sample and "arguments" in args)
            or {"where", "pageSize"} & args.keys()
        ):
            reject("invalid_input", "samples")
        self._enabled(docs)
        checks = await self.registration.check_function(draft, graph, draft=draft != published)
        if any(check["severity"] == "blocking" for check in checks):
            if draft["implementation"]["kind"] == "python" and any(
                c["rule"] == "LOG-001" and c.get("pointer") == "/implementation" for c in checks
            ):
                raise artifact_error()
            reject("invalid_definition", "change")
        meta.update(sample=sample, release=ctx.release)
        if sample:
            opened = ctx.clock()
            graphs = [graph, current][: len(docs)]
            batches = [Batch.for_doc(d, g) for d, g in zip(docs, graphs, strict=True)]
            items = []
            count = 0
            for i, values in enumerate(args["samples"]):
                validate(docs, values, opened, sample=i, batches=batches)
                count += sum(len(value) for value in values.values() if isinstance(value, list))
                if count > 5000:
                    raise DomainError("limit_exceeded", limit="rows")
                items.append(
                    [
                        calculate(doc, values, batch=batch, key=i + 1)
                        for doc, batch in zip(docs, batches, strict=True)
                    ]
                )
            for batch in batches:
                if batch:
                    await batch.run(self.executor_address, zone, True)
            return {
                **meta,
                "items": [
                    comparison(row, sampleIndex=i + 1)
                    if change
                    else {"published": row[0], "sampleIndex": i + 1, "changed": []}
                    for i, row in enumerate(items)
                ],
            }

        # 草稿可能同时改了主体列或单位，不能按草稿的口径误读仍在生效的列。
        Bindings(current, stored=True).resolve(draft)
        read = await self.reader.open_read(
            ctx,
            {},
            check=lambda _graph, _current, opened: validate(
                docs, args.get("arguments", {}), opened
            ),
        )
        calculation = await objects(
            self.reader, ctx, read, docs, args, self.executor_address, trial=True
        )
        page = calculation.result
        page.update(meta)
        page["items"] = [comparison(row["versions"], key=row["key"]) for row in page["items"]]
        request = {**args, "ontology": self.reader.ontology_id, "function": draft["apiName"]}
        return await calculation.finish(self.reader, ctx, read, request, "trial")
