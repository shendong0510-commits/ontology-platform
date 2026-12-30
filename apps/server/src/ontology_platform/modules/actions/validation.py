"""可见目录负责说明。预检固定定义和清单，签名之前重新按当前身份核对提交范围。"""

from collections.abc import Awaitable, Callable
from dataclasses import replace
from uuid import UUID, uuid7

from sqlalchemy.exc import SQLAlchemyError

from ...infra import option_key
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from ..query import api as query
from . import candidates
from .confirmation import Intent
from .edits import latest_edit
from .objects import primary_parameter, resolve_published
from .trial import evaluate, parameters

type ReadCatalog = Callable[[RequestContext, Data], Awaitable[Data]]


def action_in(graph: ontology.DefinitionGraph, name: str) -> Data:
    for doc in graph.documents.values():
        if doc["kind"] == "actionType" and doc["apiName"] == name:
            return doc
    raise DomainError("not_found")


def allowed(ctx: RequestContext, doc: Data, current: ontology.DefinitionGraph) -> bool:
    """应用开放、连接用途和域内角色分别核对，公共域的隐含访问权不是提交角色。"""
    key = doc["stableId"]
    ref = access.ResourceRef(UUID(doc["domainId"]), UUID(key))
    if not access.can(ctx, access.Operation.ACTION, ref):
        return False
    active = current.documents.get(key)
    target = current.documents.get(doc["objectType"])
    if (
        not active
        or not target
        or any(d.get("status") == "deprecated" for d in (doc, active, target))
    ):
        return False
    domain = ctx.domains[UUID(doc["domainId"])]
    role = "businessUser" if domain.role == "reader" else domain.role
    return ctx.is_admin or domain.owner or role in doc["submitRoles"]


def supplied(doc: Data, request: Data) -> Data:
    """选项键只能填入本行动声明的那个对象参数，不能覆盖调用者已选的其他对象。"""
    values: Data = request["parameters"].copy()
    if "optionKey" in request:
        action, name, key = option_key.decode(request["optionKey"])
        param = doc["parameters"].get(name)
        if (
            str(action) != doc["stableId"]
            or not param
            or "candidates" not in param
            or (name in values and str(values[name]) != str(key))
        ):
            raise DomainError("invalid_input", "选项与本次行动或对象不一致。")
        values.setdefault(name, key)
    return values


def external_change(change: Data, graph: ontology.DefinitionGraph) -> Data:
    """对外投影与目录使用相同的类型、属性 API 名，不带内部稳定编号。"""
    item = {**change, "objectType": graph.names[change["objectType"]]}
    item["submitTime"] = [graph.names[k] for k in change["submitTime"]]
    for field in ("before", "set"):
        if field in change:
            item[field] = {graph.names[k]: v for k, v in change[field].items()}
    return item


class Validation:
    def __init__(self, reader: query.ObjectReader, catalog: ReadCatalog):
        self.reader = reader
        self.catalog = catalog

    async def definition(self, ctx: RequestContext, request: Data, release: int) -> Data:
        """读取目录的同一投影，旧版引用也必须对当前身份开放。"""
        result = await self.catalog(
            replace(ctx),
            {
                "ontology": request["ontology"],
                "release": release,
                "refs": [{"kind": "actionType", "id": request["action"]}],
            },
        )
        if not result["items"]:
            raise DomainError("not_found")
        item: Data = result["items"][0]["definition"]
        return item

    async def describe(self, ctx: RequestContext, request: Data) -> Data:
        release = int(request.get("release", ctx.release))
        definition = await self.definition(ctx, request, release)
        async with self.reader.engine.connect() as tx:
            current = await ontology.definition_graph(tx, ctx.release)
            graph = (
                current if release == ctx.release else await ontology.definition_graph(tx, release)
            )
        doc = action_in(graph, request["action"])
        latest = current.action_versions.get(doc["stableId"], {})
        result = {
            "request": request,
            "release": release,
            "definition": definition,
            "submittable": latest.get("version") == int(definition["version"])
            and allowed(ctx, doc, current),
        }
        if ctx.authorization:
            result["application"] = ctx.authorization.api_name
        return result

    def _check_ontology(self, request: Data) -> None:
        if not self.reader.ontology_id:
            raise DomainError("dependency_unavailable")
        if request["ontology"] != self.reader.ontology_id:
            raise DomainError("invalid_input", "请核对本体 ID。")

    async def candidates(self, ctx: RequestContext, request: Data) -> Data:
        return await self._options(ctx, request, batch=False)

    async def validate_batch(self, ctx: RequestContext, request: Data) -> Data:
        return await self._options(ctx, request, batch=True)

    async def _options(self, ctx: RequestContext, request: Data, *, batch: bool) -> Data:
        origin = query.origin(ctx)
        self._check_ontology(request)
        read, previous = await self.reader.candidate_scope(ctx, request)
        await self.definition(ctx, request, read.release)
        doc = action_in(read.graph, request["action"])
        key = doc["stableId"]
        versions = read.graph.action_versions[key]
        models, props = ontology.action_dependencies(doc, read.graph)
        name, typ, scope = candidates.selection(doc, request, read.graph)
        result: Data = {
            "request": request,
            "version": versions["version"],
            "release": read.release,
            "dataSnapshot": str(read.id),
            "withheld": [],
        }
        if batch:
            items, points = await candidates.batch(
                ctx, self.reader, read, request, doc, name, scope
            )
            result.update(
                items=items,
                receipt=str(uuid7()),
                page=1,
                conditionVersion=versions["conditionVersion"],
            )
        else:
            visible = query.view(ctx, read, typ)
            fields = [p["apiName"] for p in query.prominent_properties(visible)]
            points = query.PointBatch()
            page = await self.reader.candidate_page(
                ctx, read, request, scope, fields, points, previous=previous
            )
            if page["missingKeys"]:
                raise DomainError("not_found")
            result.update({k: page[k] for k in ("receipt", "page", "next") if k in page})
            if not previous:
                result["total"] = page["total"]
            result.update(
                parameter=name,
                items=[
                    {
                        **{k: item[k] for k in ("objectType", "key", "title", "properties")},
                        "optionKey": option_key.encode(UUID(key), name, item["key"]),
                    }
                    for item in page["items"]
                ],
            )
        result.update(
            dataVersion=read.version(points.snapshots),
            rowScope=list(points.scopes.values()),
            freshness=list(points.freshness.values()),
            issues=points.issues,
        )
        if ctx.authorization:
            result["application"] = ctx.authorization.api_name
        try:
            await query.write_receipt(
                self.reader.engine,
                ctx,
                read,
                source="precheck",
                tool="validate_actions" if batch else "list_action_candidates",
                request=request,
                result=result,
                resources={key},
                definitions={key} | models | props | points.definitions,
                snapshots=points.snapshots,
                precheck_source=origin if batch else None,
            )
        except SQLAlchemyError as exc:
            raise DomainError("dependency_unavailable", "读取回执未保存，请稍后重试。") from exc
        return result

    async def validate(self, ctx: RequestContext, request: Data) -> Data:
        origin = query.origin(ctx)
        self._check_ontology(request)
        read = await self.reader.open_read(ctx, request)
        await self.definition(ctx, request, read.release)
        graph = read.graph
        doc = action_in(graph, request["action"])
        key = doc["stableId"]
        versions = graph.action_versions[key]
        models, props = ontology.action_dependencies(doc, graph)
        docs = {k: graph.effective(k) for k in models if graph.documents[k]["kind"] == "objectType"}
        values = parameters(doc, docs, supplied(doc, request))
        rows, missing, points = await resolve_published(
            ctx, self.reader, read, doc, docs, values, source="precheck"
        )
        outcome, updates = evaluate(ctx, doc, docs, versions, values, rows, missing)
        objects = {
            name: points.summaries[UUID(p["object"]["objectType"]), str(values[name])]
            for name, p in doc["parameters"].items()
            if name in rows
        }
        current = read.current
        active_version = current.action_versions.get(key, {}).get("version")
        can_submit = active_version == versions["version"] and allowed(ctx, doc, current)
        target = doc["objectType"]
        creating = doc["template"] == "createObject"
        if creating:
            obj = current.documents[target]
            scope = access.scope(ctx, ontology.object_policy(obj, ctx.release))
            plant = updates.get(obj.get("plantPropertyId", ""))
            can_submit &= scope.rows == "all" or (
                scope.rows == "plants" and plant is not None and str(plant) in scope.plants
            )
        else:
            can_submit &= any(p.get("target") and n in rows for n, p in doc["parameters"].items())
        result: Data = {
            **outcome,
            "request": request,
            "release": read.release,
            "objects": objects,
            "changes": [external_change(c, graph) for c in outcome["changes"]],
            "submittable": can_submit,
            "receipt": str(uuid7()),
            "page": 1,
            "dataSnapshot": str(read.id),
            "dataVersion": read.version(points.snapshots),
            "rowScope": list(points.scopes.values()),
            "freshness": list(points.freshness.values()),
            "issues": points.issues,
            "withheld": [],
        }
        if ctx.authorization:
            result["application"] = ctx.authorization.api_name
        if can_submit and result["status"] == "met":
            new_key = result["changes"][0]["key"] if creating else None
            main = primary_parameter(doc)
            primary = values.get(main) if main else new_key
            if primary is None:
                raise DomainError("invalid_input", "请选择主对象。")
            last_edit = None
            if not creating:
                async with self.reader.engine.connect() as tx:
                    last_edit = await latest_edit(tx, UUID(target), str(primary), read.commit_seq)
            intent = Intent(
                key,
                doc["apiName"],
                result["version"],
                result["conditionVersion"],
                values,
                primary,
                last_edit,
            )
            result.update(intent.issue(ctx, self.reader.keys, new_key))
        try:
            await query.write_receipt(
                self.reader.engine,
                ctx,
                read,
                source="precheck",
                tool="validate_action",
                request=request,
                result=result,
                resources={key},
                definitions={key} | models | props | points.definitions,
                snapshots=points.snapshots,
                precheck_source=origin,
            )
        except SQLAlchemyError as exc:
            raise DomainError("dependency_unavailable", "读取回执未保存，请稍后重试。") from exc
        return result
