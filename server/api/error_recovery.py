"""将领域拒绝及恢复提示转换为 REST 和 MCP 响应。"""

from typing import Any

from server.kernel.storage.errors import DomainError

from .contracts import ErrorRecovery, RecoveryAction

RECOVERY_ACTIONS: dict[str, RecoveryAction] = {
    "RESOURCE_CONFLICT": "restart_read",
    "REVIEW_REQUIRED": "submit_for_review",
    "BASE_VERSION_STALE": "rebase_changeset",
    "PUBLISH_DIGEST_MISMATCH": "check_changeset",
    "VALIDATION_FAILED": "check_changeset",
    "WARNING_ACK_REQUIRED": "acknowledge_warnings",
    "TOKEN_INVALID": "reauthenticate",
    "OPERATION_FORBIDDEN": "check_access",
    "MCP_ROLE_FORBIDDEN": "check_access",
    "MCP_MODEL_DISABLED": "check_access",
    "RESOURCE_NOT_FOUND": "check_reference",
    "HISTORY_VERSION_UNSUPPORTED": "use_supported_operation",
    "RESTORE_PREVIEW_STALE": "restart_read",
    "RESTORE_NO_CHANGES": "check_reference",
    "OBJECT_NOT_FOUND": "check_reference",
    "OBJECT_NOT_KNOWN_AT": "check_query",
    "FUNCTION_REFERENCE_INVALID": "check_reference",
    "FUNCTION_TYPE_MISMATCH": "check_query",
    "FUNCTION_DIVISION_BY_ZERO": "check_query",
    "FUNCTION_BUDGET_EXCEEDED": "reduce_query",
    "FUNCTION_ROW_LIMIT_EXCEEDED": "reduce_query",
    "FUNCTION_TIMEOUT": "retry_read",
    "TOOL_DEFINITION_STALE": "restart_read",
    "ACTION_PREVIEW_STALE": "restart_read",
    "ACTION_CRITERIA_CHANGED": "restart_read",
    "ACTION_DIGEST_MISMATCH": "restart_read",
    "ACTION_STATE_INVALID": "check_request_status",
    "ACTION_UNDO_NOT_LATEST": "check_request_status",
    "ACTION_UNDO_LATER_EDIT": "check_request_status",
    "ACTION_UNDO_NOT_EXECUTOR": "check_access",
    "IDEMPOTENCY_CONFLICT": "check_request_status",
    "INTERFACE_INVALID": "check_reference",
    "INTERFACE_NO_VISIBLE_IMPLEMENTATIONS": "check_access",
    "OBJECT_TYPE_UNBOUND": "repair_binding",
    "LINK_TYPE_UNBOUND": "repair_binding",
    "BINDING_DISABLED": "repair_binding",
    "BINDING_INVALID": "repair_binding",
    "BINDING_STALE": "recheck_binding",
    "READ_MODEL_UNBUILT": "build_read_model",
    "READ_MODEL_BUILD_FAILED": "build_read_model",
    "READ_MODEL_REFRESH_FAILED": "refresh_read_model",
    "READ_MODEL_REFRESH_INTERRUPTED": "check_request_status",
    "READ_MODEL_SOURCE_CHANGED": "refresh_read_model",
    "READ_MODEL_SOURCE_UNAVAILABLE": "restore_source",
    "READ_MODEL_STALE": "build_read_model",
    "READ_MODEL_NOT_CONFIGURED": "repair_binding",
    "READ_MODEL_BUILD_STALE": "check_request_status",
    "READ_MODEL_REFRESH_STALE": "check_request_status",
    "READ_MODEL_BUSY": "check_request_status",
    "READ_MODEL_BUDGET": "reduce_source",
    "SOURCE_UNAVAILABLE": "restore_source",
    "SOURCE_TABLE_MISSING": "restore_source",
    "ASSET_CATALOG_UNINITIALIZED": "restore_source",
    "CURSOR_STALE": "restart_pagination",
    "CURSOR_INVALID": "restart_pagination",
    "READ_CONTEXT_STALE": "restart_read",
    "EXPORT_LIMIT_EXCEEDED": "reduce_query",
    "SAVED_SET_UNAVAILABLE": "check_reference",
    "QUERY_COMPLEXITY": "reduce_query",
    "QUERY_BUDGET_EXCEEDED": "reduce_source",
    "SOURCE_QUERY_BUDGET": "reduce_source",
    "QUERY_OPERATOR_TYPE": "check_query",
    "QUERY_VALUE_TYPE": "check_query",
    "QUERY_SELECT_FIELDS": "check_query",
    "ASSET_FORMAT_UNSUPPORTED": "use_supported_source",
    "SOURCE_IDENTIFIER_UNSUPPORTED": "use_supported_source",
    "SOURCE_TYPE_UNSUPPORTED": "use_supported_source",
    "SOURCE_VALUE_UNSUPPORTED": "use_supported_source",
    "RESOURCE_KIND_DISABLED": "use_supported_operation",
    "OPERATION_NOT_ENABLED": "use_supported_operation",
}


def error_payload(
    error: DomainError, request_id: str, *, tool_writes: bool | None = None
) -> dict[str, Any]:
    payload = error.as_dict(request_id)
    recovery = recovery_hint(error.code, tool_writes)
    if recovery is not None:
        payload["error"]["recovery"] = recovery.model_dump(exclude_none=True)
    return payload


def recovery_hint(code: str, tool_writes: bool | None) -> ErrorRecovery | None:
    if code == "PROFILE_BUSY":
        return ErrorRecovery(action="retry_request", retryable=True)
    if code == "MCP_TIMEOUT":
        # A reported tool deadline threw inside the outer transaction. At the HTTP
        # boundary a timeout alone does not identify the worker's outcome.
        if tool_writes is None:
            return ErrorRecovery(action="check_request_status", retryable=False, outcome="unknown")
        return ErrorRecovery(
            action="verify_proposal" if tool_writes else "retry_read",
            retryable=not tool_writes,
            outcome="rolled_back",
        )
    action = RECOVERY_ACTIONS.get(code)
    return ErrorRecovery(action=action, retryable=False) if action is not None else None
