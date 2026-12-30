"""登记预检和审批复查使用同一份清单。页面只补充业务信息，不能改写计算字段。"""

from asyncio import to_thread
from collections.abc import Awaitable, Callable
from copy import deepcopy
from dataclasses import dataclass
from uuid import UUID, uuid7

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor
from ...infra.tracing import Trace, current_trace, trace_id
from ..access import api as access
from ..ontology import api as ontology
from ..query import api as query
from .bindings import Bindings, inputs_released, sensitive_inputs
from .expressions import RuleError, check_entry, invalid
from .repository import Package, Repository
from .views import resolve_view

_BUSINESS = {
    "domainId",
    "stableId",
    "kind",
    "name",
    "apiName",
    "description",
    "aliases",
    "category",
    "labels",
    "status",
    "group",
}


def _calculation(doc: Data) -> Data:
    result = deepcopy({k: v for k, v in doc.items() if k not in _BUSINESS})
    for item in result.get("outputs", {}).values():
        item.pop("metric", None)
    return result


def _bind(package: Package, name: str, graph: ontology.DefinitionGraph) -> Data:
    entry = package.entry(name)
    if entry["implementation"] == "view":
        fields = resolve_view(entry, graph)
        implementation = package.implementation(entry)
        if "measure" in fields:
            implementation["measure"] = fields.pop("measure")
        return {"implementation": implementation, "view": dict(entry["view"]), **fields}
    bindings = Bindings(graph)
    fields = (
        bindings.basis(entry)
        if entry["implementation"] == "attribution"
        else bindings.resolve(entry)
    )
    return {"implementation": package.implementation(entry), **fields}


def _metrics(doc: Data) -> list[Data]:
    """指标单独维护。新版输出没有沿用的标准时，必须补齐才能保存。"""
    outputs = doc["outputs"]
    standards = set()
    for name, value in outputs.items():
        metric = value.get("metric")
        if (doc["category"] == "metric") != bool(metric) or (
            metric and not metric["standard"].strip()
        ):
            invalid("请核对类别和每个输出的指标设置。", "outputs", name, "metric", rule="LOG-004")
        if metric:
            standards.add(metric["standard"].strip())
    if group := doc.get("group"):
        required, default = group["mandatory"], group["defaultMetric"]
        choices = group["preferences"]
        if (
            doc["category"] != "metric"
            or required is not None
            and (choices or default is not None)
            or any(key not in outputs for key in [required, default, *choices] if key is not None)
        ):
            invalid(
                "可比组只能引用本口径的输出，强制标准与偏好及默认标准互斥。",
                "group",
                rule="LOG-004",
            )
    if standards and len(standards) != len(outputs):
        return [
            {"rule": "LOG-004", "pointer": "/outputs", "detail": "有多个指标使用同一比较标准。"}
        ]
    return []


def _changed(old: Data, new: Data, path: str = "") -> list[str]:
    """按命名字段定位。分支是有序列表，位置调整时整体比较。"""
    changed = []
    for key in sorted(old.keys() | new.keys()):
        pointer = f"{path}/{key}"
        if isinstance(old.get(key), dict) and isinstance(new.get(key), dict):
            changed.extend(_changed(old[key], new[key], pointer))
        elif (
            key not in old
            or key not in new
            or canonical.encode(old[key]) != canonical.encode(new[key])
        ):
            changed.append(pointer)
    return changed


def _authorize(ctx: RequestContext) -> None:
    access.web_only(ctx)
    if not ctx.is_admin and not any(
        access.can(ctx, access.Operation.EDIT, access.ResourceRef(domain)) for domain in ctx.domains
    ):
        raise DomainError("forbidden")


@dataclass(frozen=True)
class Registration:
    repository: Repository
    describe_view: Callable[[Trace, Data], Awaitable[tuple[str, dict[str, str]]]] | None = None

    async def _view(self, body: Data, graph: ontology.DefinitionGraph) -> None:
        if self.describe_view is None:
            invalid("请先配置视图只读连接。", "view", rule="LOG-006")
        trace = current_trace.get() or Trace(str(uuid7()), trace_id(""))
        try:
            digest, columns = await self.describe_view(trace, body["view"])
        except DomainError as exc:
            invalid(exc.detail or "无法核对视图元数据。", "view", rule="LOG-006")
        try:
            query.check_view_columns(body, graph, columns)
        except DomainError as exc:
            invalid(exc.detail or "无法核对列映射。", "columns", rule="LOG-006")
        if body["view"].get("createSha256", digest) != digest:
            invalid("视图定义已变更，请重新预检。", "view", rule="LOG-006")
        body["view"]["createSha256"] = digest

    async def entries(
        self,
        definitions: ontology.Definitions,
        ctx: RequestContext,
        size: int | None,
        cursor: str | None,
    ) -> Data:
        _authorize(ctx)
        fields = ("package", "version", "entry")
        binding = Cursor(ctx, definitions.keys, {"list": "function-repository"})
        last = await binding.read(cursor) if cursor else []
        try:
            rows = await to_thread(self.repository.list_entries)
        except OSError:
            raise DomainError("dependency_unavailable", "无法浏览函数发布目录。") from None
        return binding.page([r for r in rows if [r[k] for k in fields] > last], size, fields)

    async def source(
        self,
        definitions: ontology.Definitions,
        ctx: RequestContext,
        item: UUID,
        change: UUID | None,
        manifest: str,
        entry: str,
    ) -> Data:
        """先按工作台可见范围定位版本，不允许拿包名、路径或摘要单独读取。"""
        access.web_only(ctx)
        detail = await definitions.detail(ctx, change, str(item))
        doc = detail["document"]
        if (
            not detail.get("model")
            or doc["kind"] != "function"
            or doc["implementation"]["kind"] not in {"python", "expression"}
            or not access.can(ctx, access.Operation.RULE, access.ResourceRef(UUID(doc["domainId"])))
        ):
            raise DomainError("not_found")
        implementation = doc["implementation"]
        if implementation["manifest"] != manifest or implementation["entry"] != entry:
            raise DomainError("state_conflict", "函数版本已变化，请重新打开详情。")
        return await to_thread(self.repository.preview_source, implementation)

    async def preview(
        self,
        definitions: ontology.Definitions,
        ctx: RequestContext,
        change: UUID,
        package: str,
        version: str,
        entry: str,
        stable_id: UUID | None,
    ) -> Data:
        """一次只读事务确定可用定义，后续文件校验不占用数据库连接。"""
        _authorize(ctx)
        async with definitions.view(ctx, change, edit=True) as (conn, meta):
            graph = ontology.review_view(
                await ontology.workspace_graph(conn, ctx, change),
                ontology.model_domains(ctx),
            )
            prior = graph.documents.get(str(stable_id), {})
            if stable_id is not None:
                if prior.get("kind") not in {"function", "query"}:
                    raise DomainError("not_found")
                access.require(
                    ctx, access.Operation.EDIT, access.ResourceRef(UUID(prior["domainId"]))
                )
        selected = await to_thread(self.repository.read, package, version)
        calculation = _bind(selected, entry, graph)
        if "view" in calculation:
            await self._view(calculation, graph)
            proposed: Data = {"kind": "query", **calculation}
        else:
            proposed = {"kind": "function", "category": "rule", **calculation}
        if prior and (
            proposed["kind"] != prior["kind"] or ("basis" in proposed) != ("basis" in prior)
        ):
            invalid("换版时需沿用原定义种类。", "implementation", rule="LOG-001")
        if prior:
            meta.update(current=prior, changed=_changed(_calculation(prior), calculation))
            proposed.update({k: prior[k] for k in _BUSINESS if k in prior})
            for name, output in proposed.get("outputs", {}).items():
                if metric := prior["outputs"].get(name, {}).get("metric"):
                    output["metric"] = metric
        if "basis" in proposed:
            meta["basisLabel"] = graph.basis_label(proposed)
            if prior:
                meta["currentBasisLabel"] = graph.basis_label(prior)
        checks: list[Data] = [{"rule": "LOG-001", "status": "passed"}]
        if sensitive_inputs(proposed, graph):
            checks.append(
                {"rule": "LOG-002", "status": "warning", "detail": "输入包含敏感属性，须另行放行。"}
            )
        else:
            checks.append({"rule": "LOG-002", "status": "passed"})
        if "basis" not in calculation:
            checks.append(
                {"rule": "LOG-006" if "view" in calculation else "LOG-003", "status": "passed"}
            )
        await to_thread(self.repository.retain, selected)
        return {
            **meta,
            "document": proposed,
            "checks": checks,
            "inputsReleased": inputs_released(ctx, proposed, graph),
        }

    async def check_function(
        self, doc: Data, graph: ontology.DefinitionGraph, *, draft: bool
    ) -> list[Data]:
        """阻断时返回字段错误。已发布规则不重绑旧 API 名，引用仍要随其他草稿重查。"""
        try:
            warnings = await self._check(doc, graph, draft)
        except DomainError as exc:
            if exc.code not in {"invalid_input", "not_found"}:
                raise
            field = exc.fields[0] if exc.fields else None
            return [
                {
                    "severity": "blocking",
                    "rule": exc.rule if isinstance(exc, RuleError) else "LOG-002",
                    "pointer": field.pointer if field else "/inputs",
                    "detail": field.reason if field else "请核对引用的定义。",
                }
            ]
        return [dict(item, severity="warning") for item in warnings]

    async def _check(self, doc: Data, graph: ontology.DefinitionGraph, draft: bool) -> list[Data]:
        if draft:
            impl = doc["implementation"]
            package = await to_thread(
                self.repository.read, impl["package"], impl["version"], impl["manifest"]
            )
            expected = _bind(package, impl["entry"], graph)
            if "view" in expected:
                await self._view(expected, graph)
                if expected["view"] != doc.get("view"):
                    invalid("视图定义已变更，请重新预检。", "view", rule="LOG-006")
            if canonical.encode(expected) != canonical.encode(_calculation(doc)):
                invalid(
                    "计算内容与已登记的实现不符，请重新预检。", "implementation", rule="LOG-001"
                )
        elif "basis" in doc:
            Bindings(graph, stored=True).basis(doc)
        elif doc["kind"] == "query":
            resolve_view(doc, graph, stored=True)
            await self._view(doc, graph)
        else:
            check_entry({**doc, "implementation": doc["implementation"]["kind"]})
            Bindings(graph, stored=True).resolve(doc)
        warnings = _metrics(doc) if doc["kind"] == "function" and "basis" not in doc else []
        if sensitive_inputs(doc, graph):
            warnings.append(
                {
                    "rule": "LOG-002",
                    "pointer": "/basis"
                    if "basis" in doc
                    else "/request"
                    if doc["kind"] == "query"
                    else "/inputs",
                    "detail": "输入包含敏感属性，须另行放行。",
                }
            )
        return warnings
