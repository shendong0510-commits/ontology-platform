"""登记消费和建模工具，并将调用交给相同的领域服务。"""

import sqlite3
from dataclasses import dataclass
from typing import Any

from mcp import types
from pydantic import ValidationError

from server.api.aggregation_contracts import AggregateInput, AggregateResult
from server.api.catalog import catalog_resources, lookup_type
from server.api.find_contracts import FindInput, FindResult
from server.api.function_contracts import FunctionRunResult, RunFunctionInput
from server.api.routes_saved_sets import saved_set_page
from server.api.saved_set_contracts import (
    SavedSetDetail,
    SavedSetKey,
    SavedSetPage,
    SavedSetPageInput,
)
from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.ontology.models import LinkType, ObjectType, StrictModel
from server.kernel.storage.profile_store import current_documents
from server.mcp.capabilities import CONSUMER_TOOLS, consumer_tool_names

from .action_tool import scoped_preview
from .contracts import (
    CatalogData,
    ConsumeCatalogData,
    ConsumeDescribeInput,
    DraftToolInput,
    InterfacePage,
    InterfaceSearchInput,
    ModelDescribeInput,
    ModelWork,
    ObjectData,
    ObjectPage,
    ObjectReadInput,
    PreviewActionData,
    PreviewActionInput,
    ProposalInput,
    SearchInput,
    ToolEnvelope,
    TraverseInput,
    TypeInput,
    draft_tool_schema,
    object_metadata_schema,
    resource_schema,
)
from .function_tools import FunctionTool, function_tools


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    input: type[StrictModel]
    output: type[StrictModel]
    operations: frozenset[str]
    writes_work: bool = False

    def input_schema(self) -> dict[str, Any]:
        return (
            draft_tool_schema() if self.input is DraftToolInput else self.input.model_json_schema()
        )

    def contract(self) -> types.Tool:
        output = self.output.model_json_schema()
        # Domain envelopes have optional success/error members; precisely constrain which exist.
        output["oneOf"] = [
            {"required": ["data", "readContext", "warnings"], "not": {"required": ["error"]}},
            {"required": ["error"], "not": {"required": ["data"]}},
        ]
        for field in ("data", "readContext", "warnings", "error"):
            schema = output["properties"][field]
            if "anyOf" in schema:
                schema["anyOf"] = [
                    choice for choice in schema["anyOf"] if choice != {"type": "null"}
                ]
        if self.name == "get_type":
            # 标题属性不在返回字段内时为 null，而完整定义要求必填。
            output["$defs"]["ObjectType"]["properties"]["titleProperty"] = {
                "anyOf": [{"type": "string"}, {"type": "null"}]
            }
            object_metadata_schema(output["$defs"]["ObjectType"], output["$defs"])
        if self.name in {"describe_ontology", "describe_model"}:
            resources = resource_schema()
            output["$defs"].update(resources.pop("$defs"))
            model = ConsumeCatalogData if self.name == "describe_ontology" else CatalogData
            output["$defs"][model.__name__]["properties"]["items"]["items"] = resources
        return types.Tool(
            name=self.name,
            description=self.description,
            input_schema=self.input_schema(),
            output_schema=output,
            annotations=types.ToolAnnotations(
                read_only_hint=not self.writes_work,
                destructive_hint=False,
                idempotent_hint=not self.writes_work,
                open_world_hint=False,
            ),
        )


READ = frozenset({"metadata:read"})
WORK = frozenset({"models:read", "models:propose", "models:validate"})


def consume_tool(
    name: str, description: str, input_model: type[StrictModel], output: type[StrictModel]
) -> ToolSpec:
    return ToolSpec(name, description, input_model, output, frozenset({CONSUMER_TOOLS[name][0]}))


CONSUME = (
    consume_tool(
        "preview_action",
        "计算行动的预期变化，返回表单链接。用 describe_ontology 查行动参数。",
        PreviewActionInput,
        ToolEnvelope[PreviewActionData],
    ),
    consume_tool(
        "run_function",
        "按精确版本运行只读函数。结构化结果按 returns.fields 的顺序列出，各列附中文名和说明。",
        RunFunctionInput,
        ToolEnvelope[FunctionRunResult],
    ),
    consume_tool(
        "describe_ontology",
        "分页发现获准的类型、属性与链接。可按类型和关键词筛选，可附上当前能力与限额。",
        ConsumeDescribeInput,
        ToolEnvelope[ConsumeCatalogData],
    ),
    consume_tool(
        "get_type",
        "读取一个可见对象或链接类型，字段按白名单裁剪，链接端点必须闭合。",
        TypeInput,
        ToolEnvelope[ObjectType | LinkType],
    ),
    consume_tool(
        "find_objects",
        "按名称、别名或编号检索授权对象候选，按匹配程度排序。候选用于定位，业务事实须另行读取。",
        FindInput,
        ToolEnvelope[FindResult],
    ),
    consume_tool(
        "search_objects",
        "查询可见对象页，使用与 REST 相同的筛选、排序和游标。",
        SearchInput,
        ToolEnvelope[ObjectPage],
    ),
    consume_tool(
        "aggregate_objects",
        "对完整筛选集合汇总。分组和指标字段须获准返回，空分组键略过并计数，超组数预算时失败。",
        AggregateInput,
        ToolEnvelope[AggregateResult],
    ),
    consume_tool(
        "get_object",
        "按对象类型与主键读取一个对象；字段按白名单返回。",
        ObjectReadInput,
        ToolEnvelope[ObjectData],
    ),
    consume_tool(
        "list_saved_object_sets",
        "分页查看本人保存的对象集合摘要。",
        SavedSetPageInput,
        ToolEnvelope[SavedSetPage],
    ),
    consume_tool(
        "get_saved_object_set",
        "读取本人保存的查询定义及当前依赖状态。可用时沿原查询入口重新读取当前数据。",
        SavedSetKey,
        ToolEnvelope[SavedSetDetail],
    ),
    consume_tool(
        "traverse_link",
        "沿可见且端点闭合的链接侧读取目标对象页。",
        TraverseInput,
        ToolEnvelope[ObjectPage],
    ),
    consume_tool(
        "search_interface_objects",
        "对获准接口的完整实施集合执行属性筛选、排序与分页，返回具体对象引用。"
        "接口搜索当前不支持关联条件或分组汇总。",
        InterfaceSearchInput,
        ToolEnvelope[InterfacePage],
    ),
)
MODEL = (
    ToolSpec(
        "describe_model",
        "检索当前本体定义目录；建模身份不受消费范围限制。",
        ModelDescribeInput,
        ToolEnvelope[CatalogData],
        READ,
    ),
    ToolSpec(
        "validate_changeset",
        "校验候选。行动可用 context、objectProperty 和 generatedPrimaryKey 声明平台填值。",
        DraftToolInput,
        ToolEnvelope[ModelWork],
        WORK,
        writes_work=False,
    ),
    ToolSpec(
        "create_model_proposal",
        "创建候选、校验并送人工审阅；不能批准、合并或执行。",
        DraftToolInput,
        ToolEnvelope[ModelWork],
        WORK,
        writes_work=True,
    ),
    ToolSpec(
        "get_model_proposal",
        "读取人工审阅提案的草稿、差异、检查问题和真实状态。",
        ProposalInput,
        ToolEnvelope[ModelWork],
        frozenset({"models:read"}),
    ),
)
SPECS = {s.name: s for s in (*CONSUME, *MODEL)}


def available(
    service: OntologyService,
    ctx: AuthContext,
    surface: str,
) -> list[ToolSpec | FunctionTool]:
    def discover(db: sqlite3.Connection) -> list[ToolSpec | FunctionTool]:
        info = service.whoami(ctx)
        operations = set(info["operations"])
        if surface != "consume":
            return [spec for spec in MODEL if spec.operations <= operations]
        scope = info.get("scope") or {}
        names = consumer_tool_names(operations, scope)
        dedicated = (
            function_tools(operations, scope, current_documents(db))
            if any(name not in SPECS for name in names)
            else {}
        )
        return [SPECS[name] if name in SPECS else dedicated[name] for name in names]

    return service.store.request_transaction(discover, read_first=True)


def reject_claims(value: Any) -> None:
    if isinstance(value, dict):
        if value.keys() & {
            "token",
            "reviewerId",
            "actorId",
            "forceMerge",
            "scopeRid",
            "resourceCeilingJson",
        }:
            raise DomainError("SCHEMA_INVALID", "MCP 请求不得携带凭据、身份或范围覆盖字段")
        for child in value.values():
            reject_claims(child)
    elif isinstance(value, list):
        for child in value:
            reject_claims(child)


def parse_arguments(spec: ToolSpec, arguments: dict[str, Any]) -> dict[str, Any]:
    # A governed function parameter is business data. Its name never sets the MCP identity.
    if spec.name == "run_function":
        reject_claims({key: value for key, value in arguments.items() if key != "parameters"})
    else:
        reject_claims(arguments)
    try:
        return spec.input.model_validate(arguments).model_dump(
            exclude_none=True, exclude_unset=spec.name == "describe_ontology"
        )
    except ValidationError as exc:
        raise DomainError(
            "SCHEMA_INVALID",
            "工具字段、类型或必填项无效",
            details=[
                {"path": "/" + "/".join(map(str, e["loc"])), "message": "字段不符合工具约定"}
                for e in exc.errors(include_input=False, include_url=False)
            ],
        ) from exc


def work_result(
    service: OntologyService,
    ctx: AuthContext,
    change_id: str,
    report: dict[str, Any],
    proposal: dict[str, Any] | None,
) -> dict[str, Any]:
    return {
        "changeSet": service.changeset(ctx, change_id),
        "validation": report,
        "proposal": proposal,
        "diff": service.changeset_diff(ctx, change_id),
        "persisted": True,
    }


class PreviewResult(Exception):
    def __init__(self, result: dict[str, Any]) -> None:
        self.result = result


def invoke(
    service: OntologyService, ctx: AuthContext, name: str, args: dict[str, Any]
) -> dict[str, Any]:
    if name in {"describe_ontology", "describe_model"}:
        parameters = {k: str(v) for k, v in args.items() if k != "includeCapabilities" and v}
        if name == "describe_ontology" and "q" in args:
            # An explicit empty search is part of the REST cursor's request parameters.
            parameters["q"] = args["q"]
        return catalog_resources(
            service,
            ctx,
            parameters,
            include_capabilities=bool(args.get("includeCapabilities")),
            include_guidance=name == "describe_ontology" and not parameters.get("cursor"),
        )
    if name == "get_type":
        return lookup_type(service, ctx, args["apiName"], include_links=True)
    if name == "run_function":
        return service.run_function(
            ctx,
            args["apiName"],
            {
                "implementationVersion": args["implementationVersion"],
                "parameters": args["parameters"],
            },
        )
    if name == "preview_action":
        return scoped_preview(service, ctx, args["actionType"], args["parameters"])
    if name == "find_objects":
        return service.find_objects(
            ctx,
            args["objectType"],
            args["text"],
            args.get("properties"),
            args.get("limit", 8),
            known_at=args.get("knownAt"),
            primary_keys=args.get("primaryKeys"),
        )
    if name == "search_objects":
        return service.instances(
            ctx, args["objectType"], args["query"], known_at=args.get("knownAt")
        )
    if name == "aggregate_objects":
        return service.aggregate_instances(
            ctx, args["objectType"], args["query"], known_at=args.get("knownAt")
        )
    if name == "search_interface_objects":
        return service.interface_instances(ctx, args["interfaceType"], args["query"])
    if name == "list_saved_object_sets":
        return saved_set_page(service, ctx, args["pageSize"], args.get("cursor"))
    if name == "get_saved_object_set":
        return service.saved_object_set(ctx, args["id"])
    if name == "get_object":
        return service.instances(
            ctx, args["objectType"], key=str(args["primaryKey"]), known_at=args.get("knownAt")
        )
    if name == "traverse_link":
        ref = args["object"]
        return service.instances(
            ctx,
            ref["objectType"],
            args["page"],
            key=str(ref["primaryKey"]),
            side=args["side"],
            known_at=args.get("knownAt"),
        )
    if name in {"validate_changeset", "create_model_proposal"}:
        if name == "validate_changeset":
            try:
                # Reuse every real check while releasing temporary RID reservations. A
                # caller can validate a draft and then propose precisely the same draft.
                with service.store.transaction():
                    result = invoke(service, ctx, "create_model_proposal", args)
                    result["persisted"] = False
                    result["proposal"] = None
                    result["changeSet"]["state"] = "validated"
                    result["changeSet"]["activeProposal"] = None
                    raise PreviewResult(result)
            except PreviewResult as preview:
                return preview.result
            except DomainError as exc:
                if exc.code == "VALIDATION_FAILED":
                    raise DomainError(
                        exc.code,
                        "候选未通过校验；临时草稿和报告未持久化",
                        exc.status,
                        [{**detail, "persisted": False} for detail in exc.details],
                    ) from exc
                raise
        cs = service.create_changeset(ctx, args["draft"])
        report = service.validate(ctx, cs["id"], cs["revision"])
        if not report["valid"]:
            raise DomainError(
                "VALIDATION_FAILED",
                "候选未通过校验；草稿和完整报告已保留",
                422,
                [
                    {
                        "changeSetId": cs["id"],
                        "validationRun": report["id"],
                        "ledger": report["ledger"],
                        "statusSuggestions": report["statusSuggestions"],
                    }
                ],
            )
        proposal = (
            service.submit(ctx, cs["id"], {"revision": cs["revision"], "digest": report["digest"]})
            if name == "create_model_proposal"
            else None
        )
        return work_result(service, ctx, cs["id"], report, proposal)
    proposal = service.proposal(ctx, args["id"])
    return work_result(
        service,
        ctx,
        proposal["changeSetId"],
        service.validation(ctx, proposal["validationRun"]),
        proposal,
    )
