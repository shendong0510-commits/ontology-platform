"""为 REST 和 MCP 生成可离线检查的接口契约。"""

from copy import deepcopy
from typing import Any

from mcp import types
from pydantic import create_model

from server.api.aggregation_contracts import AggregateResult
from server.api.find_contracts import FindResult
from server.api.function_contracts import FunctionRunResult, TrustedCatalog
from server.api.saved_set_contracts import (
    SavedSetCreated,
    SavedSetDeleted,
    SavedSetDetail,
    SavedSetPage,
)
from server.assist.contracts import openapi_output_schema
from server.kernel.governance.candidate_preview import OPERATIONS as CANDIDATE_READ_OPERATIONS
from server.kernel.ontology.models import Binding, ObjectType, Scope
from server.kernel.storage.normalization import MAX_SAFE_INTEGER
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from server.mcp.capabilities import MCP_TOOL_TIMEOUT_SECONDS, ConsumerCapabilities
from server.mcp.contracts import (
    ChangeSetData,
    InterfaceMetadata,
    InterfacePage,
    ObjectPage,
    ObjectResultFields,
    ProposalData,
    ValidationData,
    object_metadata_schema,
    resource_schema,
)
from server.mcp.tools import CONSUME, MODEL

from .contracts import ApiEnvelope, ApiError, ReadContext, ReadModelStatus

STRING = {"type": "string"}
INTEGER = {"type": "integer"}
BOOL = {"type": "boolean"}
JSON_OBJECT = {"type": "object", "additionalProperties": True}
JSON_ARRAY = {"type": "array", "items": JSON_OBJECT}
MODEL_OPERATIONS = frozenset(
    {
        "job",
        "job_cancel",
        "job_create",
        "job_proposal",
        "jobs",
        "provider",
        "provider_configure",
        "provider_test",
        "providers",
    }
)


class RestObjectData(ObjectResultFields):
    # Asset readers can also see physical identifiers and columns.
    provenance: dict[str, Any] | None = None


RestObjectPage = create_model(
    "RestObjectPage", __base__=ObjectPage, items=(list[RestObjectData], ...)
)


WORK_DELETIONS = {
    "changeset_delete": ("CHANGESET_DELETE_FORBIDDEN", ("work:delete",)),
    "source_delete": ("SOURCE_IN_USE", ("work:delete", "assets:read", "models:propose")),
    "model_job_delete": ("MODEL_JOB_ACTIVE", ("work:delete", "jobs:manage")),
    "action_request_delete": ("ACTION_ALREADY_EXECUTED", ("work:delete", "actions:read")),
}


def object_schema(**fields: Any) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": fields,
        "required": list(fields),
        "additionalProperties": True,
    }


def page_schema(item: dict[str, Any] | None = None) -> dict[str, Any]:
    return object_schema(
        items={"type": "array", "items": item or JSON_OBJECT},
        total=INTEGER,
        pageSize=INTEGER,
        nextCursor={"type": ["string", "null"]},
    )


def response_data() -> dict[str, dict[str, Any]]:
    cs = ChangeSetData.model_json_schema()
    proposal = ProposalData.model_json_schema()
    validation = ValidationData.model_json_schema()
    obj = ObjectType.model_json_schema()
    obj["properties"]["titleProperty"] = {"type": ["string", "null"]}
    object_metadata_schema(obj, obj["$defs"])
    binding = Binding.model_json_schema()
    binding["properties"]["health"] = JSON_OBJECT
    token = object_schema(
        tokenId=STRING,
        token=STRING,
        actorId=STRING,
        role=STRING,
        operations={"type": "array", "items": STRING},
        expiresAt=STRING,
    )
    asset = object_schema(
        assetId=STRING,
        displayName=STRING,
        description=STRING,
        tableComment={"type": ["string", "null"]},
        columns={
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "comment": {"type": ["string", "null"]},
                },
            },
        },
        schemaVersion=INTEGER,
        dataVersion={"type": ["integer", "null"]},
    )
    asset_summary = object_schema(
        assetId=STRING,
        displayName=STRING,
        description=STRING,
        schemaVersion=INTEGER,
        dataVersion={"type": ["integer", "null"]},
        updatedAt={"type": ["string", "null"]},
        schemaHash=STRING,
        dataHash={"type": ["string", "null"]},
        rowCount={"type": ["integer", "null"]},
    )
    layout = object_schema(
        identity=STRING,
        layoutVersion=INTEGER,
        viewKind=STRING,
        positions={
            "type": "object",
            "additionalProperties": object_schema(x={"type": "number"}, y={"type": "number"}),
        },
    )
    port = {"type": "string", "enum": ["l", "r", "t", "b"]}
    layout["properties"]["edgePorts"] = {
        "type": "object",
        "additionalProperties": {
            "type": "object",
            "properties": {"source": port, "target": port},
            "additionalProperties": False,
        },
    }
    diagnostics = object_schema(
        types=JSON_ARRAY, bindings=JSON_ARRAY, alerts=JSON_ARRAY, ontologyVersion=INTEGER
    )
    result = {
        name: cs
        for name in (
            "changeset",
            "changeset_create",
            "changeset_edit",
            "changeset_withdraw",
            "changeset_close",
        )
    }
    result.update({name: proposal for name in ("proposal", "changeset_submit")})
    result.update({name: validation for name in ("validation", "changeset_validate")})
    result["history_restore_preview"] = object_schema(
        base_version=INTEGER,
        previewHash=STRING,
        selections=JSON_ARRAY,
        diff=JSON_ARRAY,
        issues=JSON_ARRAY,
        noOp=BOOL,
        valid=BOOL,
        impactScope=JSON_OBJECT,
    )
    for name in ("history_restore", "history_restore_batch"):
        result[name] = object_schema(changeSet=cs, previewHash=STRING)
    policy = {"enum": ["direct", "reviewed"]}
    for name in ("profile_settings", "profile_settings_update"):
        result[name] = object_schema(publishPolicy=policy)
    result["changeset_check"] = object_schema(
        revision=INTEGER,
        base_version=INTEGER,
        headVersion=INTEGER,
        digest=STRING,
        valid=BOOL,
        diff=JSON_ARRAY,
        impact=JSON_OBJECT,
        errors=JSON_ARRAY,
        warnings=JSON_ARRAY,
        advisories=JSON_ARRAY,
        publishPolicy=policy,
    )
    result["changeset_publish"] = object_schema(
        ontologyVersion=INTEGER,
        parentVersion=INTEGER,
        changeSetId=STRING,
        digest=STRING,
        publication=object_schema(
            policy=policy,
            publisherId=STRING,
            comment=STRING,
            acknowledgedWarnings={"type": "array", "items": STRING},
        ),
    )
    for name in ("changeset_delete", "model_job_delete", "action_request_delete"):
        result[name] = object_schema(id=STRING, deleted=BOOL)
    result["source_delete"] = object_schema(sourceId=STRING, deleted=BOOL)
    result["changeset_batch_delete"] = object_schema(items=JSON_ARRAY)
    result["changeset_rebase_plan"] = object_schema(
        changeSetId=STRING,
        revision=INTEGER,
        baseVersion=INTEGER,
        currentVersion=INTEGER,
        requiresWithdrawal=BOOL,
        conflictCount=INTEGER,
        planHash=STRING,
        resources={
            "type": "array",
            "items": object_schema(
                resourceRid=STRING,
                kind=STRING,
                apiName=STRING,
                displayName=STRING,
                decision={"enum": ["current", "candidate", "identical", "conflict"]},
                base={"type": ["object", "null"]},
                current={"type": ["object", "null"]},
                candidate={"type": ["object", "null"]},
            ),
        },
    )
    result["changeset_rebase"] = object_schema(
        changeSet=cs,
        validation=validation,
        rebase=object_schema(
            fromVersion=INTEGER, toVersion=INTEGER, previousRevision=INTEGER, resolvedCount=INTEGER
        ),
    )
    result.update({name: layout for name in ("layout_read", "layout_write")})
    source = object_schema(
        sourceId=STRING,
        displayName=STRING,
        adapter=STRING,
        connectionRef=STRING,
        credentialRef={"type": "null"},
        fileName=STRING,
        createdAt=STRING,
        createdBy=STRING,
        observedAt=STRING,
        tableCount=INTEGER,
        capabilities=JSON_OBJECT,
    )
    result["sources"] = object_schema(items={"type": "array", "items": source}, total=INTEGER)
    result.update({name: source for name in ("source_register", "source_refresh")})
    result["asset_semantics"] = asset
    from .routes_sync import IndexSettings, IndexStatusPage

    result["index_settings"] = result["index_configure"] = IndexSettings.model_json_schema()
    result["index_status"] = IndexStatusPage.model_json_schema()
    exported = object_schema(
        id=STRING,
        fileName=STRING,
        exportedAt=STRING,
        rowCount=INTEGER,
        bytes=INTEGER,
        tables={
            "type": "array",
            "items": object_schema(
                objectType=STRING, indexVersion={"type": ["string", "null"]}, rowCount=INTEGER
            ),
        },
    )
    result["index_export_create"] = exported
    result["index_exports"] = object_schema(
        items={"type": "array", "items": exported}, total=INTEGER
    )
    result["index_export_delete"] = object_schema(id=STRING, deleted=BOOL)
    result["function_run"] = FunctionRunResult.model_json_schema()
    result["trusted_implementations"] = TrustedCatalog.model_json_schema()
    action = object_schema(
        actionType=STRING,
        actionRid=STRING,
        definitionVersion=INTEGER,
        parameters=JSON_OBJECT,
        objects=JSON_ARRAY,
        changes=JSON_ARRAY,
        criteria=JSON_ARRAY,
        submittable=BOOL,
        digest=STRING,
    )
    snapshot = object_schema(
        displayName=STRING,
        description=STRING,
        parameters={"type": "object", "additionalProperties": STRING},
        objectTypes={
            "type": "object",
            "additionalProperties": object_schema(
                displayName=STRING, properties={"type": "object", "additionalProperties": STRING}
            ),
        },
        criteria={
            "type": "array",
            "items": object_schema(index=INTEGER, description=STRING, failureMessage=STRING),
        },
    )
    preview = object_schema(
        **action["properties"],
        previewId=STRING,
        status=STRING,
        proposedBy=STRING,
        previewedAt=STRING,
    )
    proposal_data = object_schema(**preview["properties"], id=STRING, submittedAt=STRING)
    action_log = object_schema(
        id=STRING,
        requestId=STRING,
        kind=STRING,
        actorId=STRING,
        createdAt=STRING,
        digest=STRING,
        batchId=INTEGER,
        changes=JSON_ARRAY,
    )
    undo_eligibility = object_schema(
        allowed=BOOL,
        code={"type": ["string", "null"]},
        reason={"type": ["string", "null"]},
    )
    executed = object_schema(
        **proposal_data["properties"], execution=action_log, undoEligibility=undo_eligibility
    )
    undone = object_schema(**executed["properties"], undo=action_log)
    for detail in (action, preview, proposal_data, executed, undone):
        detail["properties"]["definitionSnapshot"] = snapshot
        detail["properties"]["submissionContext"] = object_schema(
            actorId=STRING, submittedAt=STRING
        )
        detail["properties"]["propertyInputs"] = JSON_ARRAY
        detail["properties"]["skippedRules"] = {
            "type": "array",
            "items": object_schema(
                index=INTEGER,
                kind=STRING,
                parameters={"type": "array", "items": STRING},
                reason=STRING,
            ),
        }
    action_item = object_schema(
        id=STRING, actionType=STRING, status=STRING, actionDisplayName={"type": ["string", "null"]}
    )
    result.update(
        action_validate=action,
        action_preview=preview,
        action_propose=proposal_data,
        action_proposal=proposal_data,
        action_review=proposal_data,
        action_proposals=page_schema(action_item),
        action_execute=executed,
        action_undo=undone,
        action_logs=object_schema(items={"type": "array", "items": action_log}),
    )
    for operation in ("read_model_status", "read_model_build", "read_model_refresh"):
        result[operation] = ReadModelStatus.model_json_schema()
    for name in (
        "profiles",
        "assets",
        "changesets",
        "proposals",
        "history",
        "rules",
        "bindings",
        "scopes",
        "scope_tokens",
        "object_links",
        "metadata_resources",
    ):
        result[name] = page_schema(
            {
                "changesets": cs,
                "proposals": proposal,
                "assets": asset_summary,
                "bindings": binding,
                "scopes": Scope.model_json_schema(),
                "metadata_resources": resource_schema(),
                "scope_tokens": object_schema(
                    tokenId=STRING,
                    scopeRid=STRING,
                    createdBy={"type": ["string", "null"]},
                    creation=STRING,
                    createdAt={"type": ["string", "null"]},
                    expiresAt=STRING,
                    revokedAt={"type": ["string", "null"]},
                    status=STRING,
                ),
            }.get(name)
        )
    result["metadata_resources"]["properties"]["capabilities"] = (
        ConsumerCapabilities.model_json_schema()
    )
    result.update(
        {
            "bootstrap_exchange": object_schema(operator=token, reviewer=token),
            "profile_create": object_schema(profileId=STRING, bootstrapToken=STRING),
            "token_issue": token,
            "token_rotate": token,
            "token_revoke": object_schema(tokenId=STRING, revoked=BOOL),
            "whoami": object_schema(
                tokenId=STRING,
                actorId=STRING,
                role=STRING,
                source=STRING,
                operations={"type": "array", "items": STRING},
                profileId=STRING,
            ),
            "object_type": obj,
            "metadata_resource": resource_schema(),
            "metadata_graph": object_schema(nodes=JSON_ARRAY, edges=JSON_ARRAY, groups=JSON_ARRAY),
            "metadata_impact": object_schema(
                rootRid=STRING,
                nodes=JSON_ARRAY,
                edges=JSON_ARRAY,
                paths=JSON_ARRAY,
                domains=JSON_ARRAY,
                dataGates=object_schema(
                    completeCandidateChecks={"type": "array", "items": STRING},
                    metadata=object_schema(bindingRids={"type": "array", "items": STRING}),
                    structural=object_schema(bindingRids={"type": "array", "items": STRING}),
                ),
            ),
            "object": RestObjectData.model_json_schema(),
            "object_search": RestObjectPage.model_json_schema(),
            "object_find": FindResult.model_json_schema(),
            "object_result_export": object_schema(
                filename=STRING,
                mediaType=STRING,
                content=STRING,
                readContext=ReadContext.model_json_schema(),
            ),
            "interface_search": InterfacePage.model_json_schema(),
            "interface_metadata": InterfaceMetadata.model_json_schema(),
            "object_aggregate": AggregateResult.model_json_schema(),
            "saved_object_set_create": SavedSetCreated.model_json_schema(),
            "saved_object_sets": SavedSetPage.model_json_schema(),
            "saved_object_set": SavedSetDetail.model_json_schema(),
            "saved_object_set_delete": SavedSetDeleted.model_json_schema(),
            "object_traverse": RestObjectPage.model_json_schema(),
            "object_neighbors": object_schema(
                nodes={"type": "array", "items": RestObjectData.model_json_schema()},
                edges=JSON_ARRAY,
                truncated=BOOL,
                readContext=ReadContext.model_json_schema(),
            ),
            "asset": asset,
            "asset_preview": {
                **asset,
                "required": ["assetId", "items", "total"],
                "properties": {
                    **asset["properties"],
                    "items": JSON_ARRAY,
                    "total": INTEGER,
                    "truncated": BOOL,
                },
            },
            "binding": binding,
            "binding_check": object_schema(
                bindingRid=STRING, state=STRING, dependencies=JSON_OBJECT
            ),
            "checks": diagnostics,
            "diagnostics": diagnostics,
            "drift_acknowledge": object_schema(id=STRING, acknowledgedAt=STRING),
            "changeset_diff": object_schema(
                changeSetId=STRING,
                revision=INTEGER,
                base_version=INTEGER,
                diff=JSON_ARRAY,
                affectedResourceRids={"type": "array", "items": STRING},
            ),
            "proposal_review": object_schema(
                id=STRING, proposalId=STRING, reviewerId=STRING, decision=STRING
            ),
            "proposal_merge": object_schema(ontologyVersion=INTEGER),
            "cleanup_suggestions": page_schema(
                object_schema(
                    rid=STRING,
                    reasons=JSON_ARRAY,
                    suggestedAction=STRING,
                    impact=JSON_OBJECT,
                )
            ),
            "cleanup_stage": cs,
            "asset_import_preview": object_schema(
                previewId=STRING,
                assetId=STRING,
                columns=JSON_ARRAY,
                previousColumns=JSON_ARRAY,
                items=JSON_ARRAY,
                rowCount=INTEGER,
                nullCounts=JSON_OBJECT,
                candidateKeys={"type": "array", "items": STRING},
                expiresAt=STRING,
            ),
            "asset_import_confirm": object_schema(
                assetId=STRING,
                schemaVersion=INTEGER,
                dataVersion=INTEGER,
                schemaChanged=BOOL,
                observedAt=STRING,
                uploadedAt=STRING,
            ),
            "asset_import_discard": object_schema(previewId=STRING, discarded=BOOL),
            "uploaded_asset_delete": object_schema(assetId=STRING, deleted=BOOL),
            "export_yaml": object_schema(yaml=STRING, manifest=JSON_OBJECT),
            "import_yaml": object_schema(noOp=BOOL, changeSet={"anyOf": [cs, {"type": "null"}]}),
        }
    )
    result["candidate_preview"] = object_schema(
        changeSetId=STRING,
        revision=INTEGER,
        summary=STRING,
        resources=JSON_ARRAY,
        validation=validation,
        readContext=ReadContext.model_json_schema(),
    )
    for candidate, formal in (
        ("candidate_search", "object_search"),
        ("candidate_object", "object"),
        ("candidate_traverse", "object_traverse"),
        ("candidate_neighbors", "object_neighbors"),
        ("candidate_aggregate", "object_aggregate"),
    ):
        result[candidate] = result[formal]
    return result


QUERY_FIELDS: dict[str, tuple[str, ...]] = {
    "index_status": ("state", "pageSize", "cursor"),
    "action_proposals": ("pageSize", "cursor"),
    "candidate_preview": ("revision",),
    "saved_object_sets": ("pageSize", "cursor"),
    "jobs": ("state", "pageSize", "cursor"),
    "providers": ("pageSize", "cursor"),
    "profiles": ("pageSize", "cursor"),
    "changesets": ("state", "pageSize", "cursor"),
    "proposals": ("status", "pageSize", "cursor"),
    "metadata_resources": (
        "kind",
        "q",
        "status",
        "group",
        "pageSize",
        "cursor",
        "includeCapabilities",
    ),
    "metadata_resource": ("version",),
    "object_links": ("pageSize", "cursor"),
    "metadata_graph": ("group", "q", "centerRid", "depth"),
    "assets": ("q", "pageSize", "cursor"),
    "bindings": ("pageSize", "cursor"),
    "scopes": ("pageSize", "cursor"),
    "scope_tokens": ("pageSize", "cursor"),
    "agent_conversations": ("pageSize", "cursor"),
    "rules": ("pageSize", "cursor"),
    "object": ("select", "knownAt"),
    "object_traverse": ("select", "pageSize", "cursor", "knownAt"),
    "object_neighbors": ("depth", "nodeLimit"),
    "export_yaml": ("version", "changeSet"),
    "cleanup_suggestions": ("reason", "includeRetained", "pageSize", "cursor"),
    "history": ("rid", "version", "pageSize", "cursor"),
}


def enrich_openapi(result: dict[str, Any]) -> None:
    from server.agent.contracts import (
        ChatReply,
        ConversationDetail,
        ConversationPage,
        ExampleQuestion,
    )
    from server.agent.trace_store import TraceReplay

    data_contracts = response_data()
    data_contracts["agent_chat"] = ChatReply.model_json_schema()
    data_contracts["agent_conversations"] = ConversationPage.model_json_schema()
    data_contracts["agent_conversation"] = ConversationDetail.model_json_schema()
    data_contracts["agent_conversation_delete"] = object_schema(conversationId=STRING, deleted=BOOL)
    data_contracts["agent_examples"] = {
        "type": "array",
        "items": ExampleQuestion.model_json_schema(),
    }
    result["paths"]["/api/docs"] = {
        "get": {
            "operationId": "api_docs",
            "summary": "本机离线接口说明与完整 schema",
            "responses": {
                "200": {
                    "description": "离线 HTML 文档",
                    "content": {"text/html": {"schema": STRING}},
                }
            },
        }
    }
    result["paths"]["/api/openapi.json"] = {
        "get": {
            "operationId": "openapi",
            "summary": "本机 OpenAPI 3.1 契约",
            "responses": {
                "200": {
                    "description": "完整 OpenAPI 文档",
                    "content": {"application/json": {"schema": JSON_OBJECT}},
                }
            },
        }
    }
    for path, methods in result["paths"].items():
        for method, operation in methods.items():
            if method not in {"get", "post", "put", "delete", "patch"}:
                continue
            identifier = operation["operationId"]
            if identifier.startswith("asset_import_") or identifier == "uploaded_asset_delete":
                operation["x-required-operations"] = ["assets:read", "models:propose"]
                operation["description"] = "需要具备来源登记权限的人工 operator。"
            if identifier == "cleanup_stage":
                operation["x-required-operations"] = ["models:propose", "models:read"]
            if identifier == "changeset_rebase":
                operation["x-required-operations"] = ["models:propose", "models:validate"]
            if identifier == "function_run":
                operation["x-required-operations"] = ["functions:run", "instances:read"]
            if identifier in {
                "action_validate",
                "action_preview",
                "action_propose",
                "action_execute",
                "action_undo",
            }:
                operation["x-required-operations"] = [operation["x-permission"], "instances:read"]
            operation.setdefault("x-permission", "公开")
            operation.setdefault("parameters", [])
            if identifier in {"action_execute", "action_undo"}:
                operation["parameters"].append(
                    {
                        "name": "Idempotency-Key",
                        "in": "header",
                        "required": True,
                        "schema": {"type": "string", "minLength": 1, "maxLength": 200},
                        "description": "每次人工决定生成一个键。响应中断先回查请求详情。",
                    }
                )
            if identifier in {"job_create", "job", "job_proposal"}:
                operation["x-model-output-schema"] = openapi_output_schema()
                operation["x-model-limits"] = {
                    "outputBytes": 2097152,
                    "operations": 500,
                    "observations": 200,
                    "activePerProfile": 8,
                    "documentLines": 2000,
                    "tableSamples": 5,
                }
            if path == "/api/v1/profiles" or path.startswith("/mcp/"):
                operation["parameters"].append(
                    {"name": "X-Profile-Id", "in": "header", "required": True, "schema": STRING}
                )
            for name in QUERY_FIELDS.get(identifier, ()):
                schema: dict[str, Any] = dict(STRING)
                if name in {"includeCapabilities", "includeRetained"}:
                    schema = {**BOOL, "default": False}
                if name == "revision":
                    schema = {"type": "integer", "minimum": 1, "maximum": MAX_SAFE_INTEGER}
                if name in {"pageSize", "version", "depth", "nodeLimit"}:
                    schema = {"type": "integer", "minimum": 0 if name == "version" else 1}
                    if name == "pageSize":
                        schema.update(maximum=MAX_PAGE_SIZE, default=DEFAULT_PAGE_SIZE)
                    if name == "nodeLimit":
                        schema["maximum"] = 200
                    if name == "depth":
                        schema["maximum"] = 5 if identifier == "metadata_graph" else 2
                operation["parameters"].append(
                    {"name": name, "in": "query", "required": name == "revision", "schema": schema}
                )
            operation["x-error-codes"] = {
                "503": ["PROFILE_BUSY"],
                "400": ["SCHEMA_INVALID", "JSON-RPC -32700/-32600/-32602"],
                "401": ["TOKEN_INVALID"],
                "403": [
                    "OPERATION_FORBIDDEN",
                    "MCP_ROLE_FORBIDDEN",
                    "MCP_MODEL_DISABLED",
                    "MCP_ORIGIN_INVALID",
                ],
                "404": ["RESOURCE_NOT_FOUND", "OBJECT_NOT_FOUND", "ROUTE_NOT_FOUND"],
                "409": [
                    "CHANGESET_STALE",
                    "APPROVAL_STALE",
                    "CURSOR_STALE",
                    "LAYOUT_CONFLICT",
                    "BINDING_STALE",
                    "READ_CONTEXT_STALE",
                    "RESOURCE_CONFLICT",
                ],
                "413": ["BODY_TOO_LARGE"],
                "415": ["CONTENT_TYPE_UNSUPPORTED", "CONTENT_ENCODING_UNSUPPORTED"],
                "422": [
                    "SCHEMA_INVALID",
                    "VALIDATION_FAILED",
                    "QUERY_SELECT_FIELDS",
                    "CURSOR_INVALID",
                    "RESOURCE_KIND_DISABLED",
                    "OPERATION_NOT_ENABLED",
                ],
            }
            if identifier in WORK_DELETIONS:
                refusal, permissions = WORK_DELETIONS[identifier]
                operation["x-required-operations"] = list(permissions)
                operation["x-error-codes"]["409"].append(refusal)
            if identifier in WORK_DELETIONS or identifier in {
                "changeset_batch_delete",
                "changeset_publish",
                "index_export_create",
                "index_export_delete",
            }:
                operation["x-error-codes"]["422"].append("IDEMPOTENCY_KEY_REQUIRED")
                operation["x-error-codes"]["409"].append("IDEMPOTENCY_CONFLICT")
            if identifier == "changeset_publish":
                operation["x-required-operations"] = ["models:publish", "models:validate"]
                operation["x-error-codes"]["409"].extend(
                    [
                        "REVIEW_REQUIRED",
                        "BASE_VERSION_STALE",
                        "PUBLISH_DIGEST_MISMATCH",
                        "STATE_TRANSITION_INVALID",
                        "WARNING_ACK_REQUIRED",
                    ]
                )
            if identifier == "export_yaml":
                operation["description"] = "导出 changeSet 指定的候选还需 models:read。"
                operation["x-error-codes"]["409"].append("CANDIDATE_CLOSED")
                operation["x-error-codes"]["422"].append("CANDIDATE_EXPORT_INVALID")
            if identifier in {"asset_import_preview", "asset_import_confirm"}:
                errors = operation["x-error-codes"]
                errors["413"].append("ASSET_UPLOAD_LIMIT")
                errors["422"].extend(["ASSET_FILE_INVALID", "ASSET_SHEET_NOT_FOUND"])
                errors["409"].append("ASSET_ID_CONFLICT")
                errors["503"] = ["XLSX_READER_UNAVAILABLE"]
                operation["responses"]["503"] = {
                    "description": "本机工作簿读取器不可用",
                    "content": {"application/json": {"schema": ApiError.model_json_schema()}},
                }
            if identifier == "asset_import_preview":
                operation["x-error-codes"]["409"].append("ASSET_PREVIEW_LIMIT")
                operation["x-error-codes"]["415"].append("ASSET_FORMAT_UNSUPPORTED")
            if identifier in {"asset_import_confirm", "asset_import_discard"}:
                operation["x-error-codes"]["404"].append("ASSET_PREVIEW_NOT_FOUND")
            if identifier == "asset_import_confirm":
                operation["x-error-codes"]["409"].extend(
                    [
                        "ASSET_PREVIEW_STALE",
                        "ASSET_PREVIEW_EXPIRED",
                    ]
                )
                operation["x-error-codes"]["422"].extend(
                    [
                        "ASSET_COLUMN_SELECTION_INVALID",
                        "ASSET_COLUMN_VALUE_INVALID",
                    ]
                )
            if identifier == "uploaded_asset_delete":
                operation["x-error-codes"]["409"].append("ASSET_IN_USE")
            if identifier == "cleanup_stage":
                operation["x-error-codes"]["409"].append("CLEANUP_SELECTION_INVALID")
            if identifier == "import_yaml":
                operation["x-error-codes"]["409"].append("IMPORT_PREVIEW_REQUIRED")
            if identifier in {"import_yaml_preview", "import_yaml"}:
                operation["x-error-codes"]["409"].append("IMPORT_CANDIDATE_MISMATCH")
            if identifier in {
                "function_run",
                "action_preview",
                "action_validate",
                "action_execute",
                "action_undo",
                "object",
                "object_search",
                "object_find",
                "object_result_export",
                "object_aggregate",
                "object_traverse",
                "object_neighbors",
                "interface_search",
            }:
                operation["x-error-codes"]["409"].extend(
                    [
                        "OBJECT_TYPE_UNBOUND",
                        "BINDING_DISABLED",
                        "BINDING_INVALID",
                        "READ_MODEL_UNBUILT",
                        "READ_MODEL_BUILD_FAILED",
                        "READ_MODEL_STALE",
                        "READ_MODEL_REFRESH_FAILED",
                        "READ_MODEL_REFRESH_INTERRUPTED",
                        "READ_MODEL_SOURCE_CHANGED",
                        "READ_MODEL_SOURCE_UNAVAILABLE",
                        "ASSET_CATALOG_UNINITIALIZED",
                        "ASSET_FORMAT_UNSUPPORTED",
                        "SOURCE_UNAVAILABLE",
                        "SOURCE_TABLE_MISSING",
                        "SOURCE_QUERY_BUDGET",
                        "SOURCE_IDENTIFIER_UNSUPPORTED",
                        "SOURCE_TYPE_UNSUPPORTED",
                        "SOURCE_VALUE_UNSUPPORTED",
                    ]
                )
                operation["x-error-codes"]["422"].extend(
                    ["QUERY_COMPLEXITY", "QUERY_OPERATOR_TYPE", "QUERY_VALUE_TYPE"]
                )
            if identifier == "object_result_export":
                operation["x-error-codes"]["413"].append("EXPORT_LIMIT_EXCEEDED")
                operation["x-error-codes"]["409"].append("SAVED_SET_UNAVAILABLE")
            if identifier in {
                "object_traverse",
                "object_search",
                "object_aggregate",
                "object_result_export",
            }:
                operation["x-error-codes"]["409"].append("LINK_TYPE_UNBOUND")
            if identifier in {
                "object_search",
                "object_aggregate",
                "interface_search",
                "object_result_export",
            }:
                operation["x-error-codes"]["422"].append("QUERY_BUDGET_EXCEEDED")
            if identifier == "saved_object_set_create":
                operation["x-error-codes"]["422"].extend(
                    [
                        "QUERY_COMPLEXITY",
                        "QUERY_OPERATOR_TYPE",
                        "QUERY_VALUE_TYPE",
                        "QUERY_SELECT_FIELDS",
                    ]
                )
            if identifier == "saved_object_sets":
                operation["x-error-codes"]["409"].append("CURSOR_STALE")
                operation["x-error-codes"]["422"].append("CURSOR_INVALID")
            if identifier in {"interface_metadata", "interface_search"}:
                operation["x-error-codes"]["409"].append("INTERFACE_INVALID")
            if identifier.startswith("candidate_"):
                operation["x-required-operations"] = list(CANDIDATE_READ_OPERATIONS)
                operation["x-error-codes"]["409"].extend(
                    [
                        "CANDIDATE_CLOSED",
                        "CANDIDATE_BASE_STALE",
                    ]
                )
                if identifier != "candidate_preview":
                    operation["x-error-codes"]["409"].extend(
                        [
                            "CANDIDATE_INVALID",
                            "OBJECT_TYPE_UNBOUND",
                            "BINDING_INVALID",
                            "BINDING_DISABLED",
                        ]
                    )
            if identifier == "interface_search":
                operation["x-error-codes"]["409"].append("INTERFACE_NO_VISIBLE_IMPLEMENTATIONS")
                operation["description"] = (
                    "按接口属性筛选、排序和分页，返回获准的具体对象引用。"
                    "当前不支持接口关联筛选和接口汇总。"
                )
            if identifier.startswith("history_restore"):
                operation["x-error-codes"]["422"].append("HISTORY_VERSION_UNSUPPORTED")
                if identifier != "history_restore_preview":
                    operation["x-error-codes"]["409"].extend(
                        [
                            "RESTORE_PREVIEW_STALE",
                            "RESTORE_NO_CHANGES",
                        ]
                    )
                    operation["x-error-codes"]["422"].append("VALIDATION_FAILED")
            if identifier in {"changeset_rebase", "changeset_rebase_plan"}:
                operation["x-error-codes"]["409"].extend(
                    ["REBASE_PLAN_STALE", "REBASE_RESOLUTION_REQUIRED", "STATE_TRANSITION_INVALID"]
                )
                operation["x-error-codes"]["422"].extend(
                    ["REBASE_INVALID_DRAFT", "REBASE_EVIDENCE_LIMIT"]
                )
            if identifier == "read_model_status":
                operation["x-error-codes"]["409"].append("READ_MODEL_NOT_CONFIGURED")
            if identifier == "agent_receipt_trace":
                schema = TraceReplay.model_json_schema(ref_template="#/components/schemas/{model}")
                result.setdefault("components", {}).setdefault("schemas", {}).update(
                    schema.pop("$defs", {})
                )
                operation["responses"]["200"] = {
                    "description": "本轮提问人的追踪，spans 按开始时间排列",
                    "content": {"application/json": {"schema": schema}},
                }
                operation["x-error-codes"]["404"].extend(["TRACE_NOT_FOUND", "TRACE_UNAVAILABLE"])
                operation["x-error-codes"]["503"].append("TRACE_CONFIG_INVALID")
            if identifier == "agent_chat_stream":
                operation["responses"]["200"] = {
                    "description": (
                        "通过会话、权限与模型检查后发送查询进度。"
                        "最终 error 事件含普通接口对应的 HTTP status。"
                    ),
                    "content": {"text/event-stream": {"schema": {"type": "string"}}},
                }
            if identifier in {
                "agent_chat",
                "agent_chat_stream",
                "agent_conversation",
                "agent_conversation_delete",
            }:
                operation["x-error-codes"]["404"].append("AGENT_CONVERSATION_GONE")
            if identifier == "agent_conversation_delete":
                operation["x-error-codes"]["409"].append("AGENT_BUSY")
            if identifier in {"agent_chat", "agent_chat_stream"}:
                operation["x-required-operations"] = ["metadata:read", "instances:read"]
                codes = operation["x-error-codes"]
                codes["403"].append("AGENT_SCOPE_REQUIRED")
                codes["409"].extend(
                    [
                        "AGENT_BUSY",
                        "AGENT_CONVERSATION_CHANGED",
                        "AGENT_MODEL_UNAVAILABLE",
                        "AGENT_CONTEXT_CHANGED",
                        "AGENT_CANCELLED",
                    ]
                )
                codes["503"].extend(
                    ["AGENT_BUSY", "AGENT_UNAVAILABLE", "AGENT_MODEL_NOT_CONFIGURED"]
                )
                codes["422"].append("AGENT_REASONING_UNSUPPORTED")
                for status, code, description in [
                    ("502", "AGENT_BAD_RESPONSE", "Agent 返回的结果无法通过校验"),
                    ("504", "AGENT_TIMEOUT", "本轮问答超过时限"),
                ]:
                    codes[status] = [code, "AGENT_MODEL_FAILED"] if status == "502" else [code]
                    operation["responses"][status] = {
                        "description": description,
                        "content": {"application/json": {"schema": ApiError.model_json_schema()}},
                    }
            if identifier == "function_run":
                operation["x-error-codes"]["404"].append("FUNCTION_REFERENCE_INVALID")
                operation["x-error-codes"]["409"].extend(
                    [
                        "FUNCTION_REFERENCE_INVALID",
                        "FUNCTION_IMPLEMENTATION_UNAVAILABLE",
                        "FUNCTION_IMPLEMENTATION_CHANGED",
                    ]
                )
                operation["x-error-codes"]["422"].extend(
                    [
                        "FUNCTION_TYPE_MISMATCH",
                        "FUNCTION_BUDGET_EXCEEDED",
                        "FUNCTION_DIVISION_BY_ZERO",
                        "FUNCTION_RELATION_CYCLE",
                        "FUNCTION_EMPTY_SET",
                        "FUNCTION_EXECUTION_FAILED",
                        "QUERY_BUDGET_EXCEEDED",
                        "QUERY_VALUE_TYPE",
                        "FUNCTION_ROW_LIMIT_EXCEEDED",
                        "FUNCTION_RESULT_FIELDS",
                    ]
                )
                operation["x-error-codes"]["408"] = ["FUNCTION_TIMEOUT"]
                operation["responses"]["408"] = {
                    "description": "对象读取或函数计算超过时限",
                    "content": {"application/json": {"schema": ApiError.model_json_schema()}},
                }
            if identifier.startswith("action_"):
                operation["x-error-codes"]["404"].extend(
                    ["ACTION_TYPE_NOT_FOUND", "ACTION_REQUEST_NOT_FOUND"]
                )
                operation["x-error-codes"]["409"].extend(
                    ["ACTION_PREVIEW_STALE", "ACTION_DIGEST_MISMATCH", "ACTION_STATE_INVALID"]
                )
                operation["x-error-codes"]["422"].extend(
                    ["ACTION_PARAMETER_INVALID", "ACTION_CONDITIONS_FAILED", "ACTION_VALUE_INVALID"]
                )
            if identifier == "action_propose":
                operation["x-error-codes"]["409"].append("ACTION_CRITERIA_CHANGED")
            if identifier in {"action_execute", "action_undo"}:
                operation["x-error-codes"]["422"].append("IDEMPOTENCY_KEY_REQUIRED")
                operation["x-error-codes"]["409"].extend(
                    ["IDEMPOTENCY_CONFLICT", "OBJECT_EDIT_STALE"]
                )
            if identifier == "action_undo":
                operation["x-error-codes"]["403"].append("ACTION_UNDO_NOT_EXECUTOR")
                operation["x-error-codes"]["409"].extend(
                    [
                        "ACTION_UNDO_NOT_LATEST",
                        "ACTION_UNDO_LATER_EDIT",
                        "ACTION_UNDO_TARGET_CHANGED",
                    ]
                )
            if identifier.startswith("index_export"):
                operation["x-required-operations"] = ["assets:read", "instances:read"]
                operation["x-error-codes"]["409"].extend(
                    [
                        "EXPORT_NOT_INDEXED",
                        "EXPORT_IN_USE",
                        "EXPORT_FILE_CONFLICT",
                        "EXPORT_WRITE_FAILED",
                        "EXPORT_PATH_INVALID",
                        "EXPORT_COLUMN_CONFLICT",
                    ]
                )
                operation["x-error-codes"].setdefault("413", []).append("EXPORT_LIMIT")
                operation["x-error-codes"]["404"].append("EXPORT_NOT_FOUND")
            if identifier == "read_model_build":
                operation["x-error-codes"]["409"].extend(
                    [
                        "READ_MODEL_NOT_CONFIGURED",
                        "READ_MODEL_BUILD_FAILED",
                        "READ_MODEL_BUILD_STALE",
                        "READ_MODEL_BUDGET",
                        "READ_MODEL_BUSY",
                        "READ_MODEL_REFRESH_INTERRUPTED",
                    ]
                )
                operation["description"] = (
                    "须为本机人工操作者且同时拥有 assets:read。"
                    "登记来源的全部物化挂接及关联端点一次发布，最多 128 份。已就绪时返回当前版本。"
                )
            if identifier == "read_model_refresh":
                operation["x-required-operations"] = ["models:validate", "assets:read"]
                operation["x-error-codes"]["409"].extend(
                    [
                        "READ_MODEL_NOT_CONFIGURED",
                        "READ_MODEL_UNBUILT",
                        "READ_MODEL_BUSY",
                        "READ_MODEL_BUDGET",
                        "READ_MODEL_REFRESH_STALE",
                        "READ_MODEL_REFRESH_FAILED",
                        "READ_MODEL_REFRESH_INTERRUPTED",
                        "READ_MODEL_SOURCE_CHANGED",
                        "READ_MODEL_SOURCE_UNAVAILABLE",
                    ]
                )
                operation["description"] = (
                    "须为本机人工操作者且同时拥有 assets:read。"
                    "同一登记来源整批准备并原子切换。失败保留上次发布版，错误见同步状态。"
                )
            if identifier in MODEL_OPERATIONS:
                operation["x-error-codes"].update(
                    {
                        "429": ["MODEL_JOB_BUSY"],
                        "502": [
                            "MODEL_PROVIDER_UNAVAILABLE",
                            "MODEL_PROVIDER_PROTOCOL",
                            "MODEL_OUTPUT_LIMIT",
                        ],
                        "504": ["MODEL_PROVIDER_TIMEOUT"],
                    }
                )
                for code in ("429", "502", "504"):
                    operation["responses"][code] = {
                        "description": "模型任务或提供方受控失败；不回显原始提供方正文",
                        "content": {"application/json": {"schema": ApiError.model_json_schema()}},
                    }
            if path.startswith("/mcp/"):
                mcp_documentation(operation, path, method)
                continue
            if identifier not in data_contracts:
                continue
            data = deepcopy(data_contracts[identifier])
            envelope = ApiEnvelope.model_json_schema()
            envelope["properties"]["data"] = data
            for code, response in operation["responses"].items():
                if code.startswith("2"):
                    response["description"] = "成功；提交事务后响应，身份来自 Bearer"
                    response["content"] = {"application/json": {"schema": envelope}}


def mcp_documentation(operation: dict[str, Any], path: str, method: str) -> None:
    specs = CONSUME if path.endswith("consume") else MODEL
    operation["x-mcp-tools"] = [s.contract().model_dump(mode="json", by_alias=True) for s in specs]
    operation["x-mcp-limits"] = {
        "bodyBytes": 2097152,
        "bodyReadSeconds": 10,
        "toolSeconds": MCP_TOOL_TIMEOUT_SECONDS,
        "concurrentPerSurface": 16,
        "sessionsPerSurface": 64,
        "sessionIdleSeconds": 300,
    }
    operation["description"] = (
        "Streamable HTTP；Bearer 与 X-Profile-Id 必填。消费仅 consumer，建模仅 modelerMcp。"
        "建模默认关闭，只能本机所有者命令开启。initialize 实测协商 2025-11-25；"
        "SDK 最新协议常量 2026-07-28。工具错误返回 isError=true；协议错误保留 JSON-RPC。"
        "GET 不提供独立推送流（405）；POST 交换 JSON-RPC；DELETE 终止会话。"
    )
    operation["parameters"].extend(
        [
            {
                "name": "Mcp-Session-Id",
                "in": "header",
                "required": False,
                "schema": STRING,
                "description": "握手 initialize 返回，后续请求必带；会话绑定令牌与档案",
            },
            {
                "name": "Mcp-Protocol-Version",
                "in": "header",
                "required": False,
                "schema": STRING,
                "description": "后续请求使用实际协商版本",
            },
        ]
    )
    if method == "post":
        operation["requestBody"] = {
            "required": True,
            "content": {
                "application/json": {
                    "schema": {
                        "anyOf": [
                            model.model_json_schema()
                            for model in (
                                types.JSONRPCRequest,
                                types.JSONRPCNotification,
                                types.JSONRPCResponse,
                                types.JSONRPCError,
                            )
                        ]
                    },
                    "examples": {
                        "initialize": {
                            "summary": "已由真实客户端测试的握手结构",
                            "value": {
                                "jsonrpc": "2.0",
                                "id": 1,
                                "method": "initialize",
                                "params": {
                                    "protocolVersion": "2025-11-25",
                                    "capabilities": {},
                                    "clientInfo": {"name": "raw-negative-probe", "version": "1"},
                                },
                            },
                        }
                    },
                }
            },
        }
    operation["responses"] = {
        "200": {
            "description": "JSON-RPC result 或 error；工具数据见 x-mcp-tools.outputSchema",
            "content": {
                "application/json": {
                    "schema": {
                        "anyOf": [
                            types.JSONRPCResponse.model_json_schema(),
                            types.JSONRPCError.model_json_schema(),
                            {"type": "null"},
                        ]
                    }
                }
            },
        },
        "202": {"description": "通知已接收，无正文"},
    }
    for code in (400, 401, 403, 404, 405, 406, 408, 413, 415, 421, 422, 429, 500, 503):
        operation["responses"][str(code)] = {
            "description": "HTTP 边界或协议拒绝；不泄露凭据",
            "content": {
                "application/json": {
                    "schema": {
                        "anyOf": [
                            ApiError.model_json_schema(),
                            types.JSONRPCError.model_json_schema(),
                        ]
                    }
                },
                "text/plain": {"schema": STRING},
            },
        }
    operation["x-error-codes"].update(
        {
            "408": ["MCP_TIMEOUT"],
            "421": ["MCP_HOST_INVALID"],
            "429": ["MCP_BUSY"],
            "503": ["MCP session limit"],
        }
    )
    if method == "get":
        operation["responses"].pop("200")
        operation["responses"].pop("202")
        operation["responses"]["405"] = {
            "description": "不提供独立推送流；无正文",
            "headers": {"Allow": {"schema": STRING, "description": "POST, DELETE"}},
        }
    elif method == "delete":
        operation["responses"]["200"] = {"description": "会话已终止；无正文"}
        operation["responses"].pop("202")
    else:
        operation["responses"]["200"]["headers"] = {
            "Mcp-Session-Id": {"schema": STRING, "description": "握手会话标识；后续请求需携带"}
        }
