"""定义 HTTP 请求、响应及分页的共用结构。"""

from typing import Any, Literal

from pydantic import Field, model_validator

from server.kernel.ontology.models import DraftInput, LayoutInput, StrictModel
from server.kernel.storage.normalization import MAX_SAFE_INTEGER
from server.kernel.storage.read_limits import (
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    MAX_SEARCH_SELECT_FIELDS,
)


class RequestModel(StrictModel):
    @model_validator(mode="before")
    @classmethod
    def ignore_claimed_identity(cls, value: Any) -> Any:
        if isinstance(value, dict):
            return {k: v for k, v in value.items() if k not in {"actorId", "reviewerId", "source"}}
        return value


class DraftRequest(RequestModel, DraftInput):
    pass


class EditRequest(DraftRequest):
    revision: int = Field(ge=1, le=MAX_SAFE_INTEGER)


class BaseRequest(RequestModel):
    base_version: int = Field(ge=0, le=MAX_SAFE_INTEGER)


class ValidateRequest(BaseRequest):
    revision: int = Field(ge=1, le=MAX_SAFE_INTEGER)


class SubmitRequest(ValidateRequest):
    digest: str


class ReviewRequest(BaseRequest):
    digest: str
    decision: str
    comment: str = Field(default="", max_length=2000)
    acknowledgedWarnings: list[str] = Field(default_factory=list)


class MergeRequest(BaseRequest):
    digest: str


class PublicationCheckRequest(RequestModel):
    revision: int | None = Field(default=None, ge=1, le=MAX_SAFE_INTEGER)


class PublishRequest(RequestModel):
    revision: int = Field(ge=1, le=MAX_SAFE_INTEGER)
    digest: str
    acknowledgedWarnings: list[str]
    comment: str = Field(max_length=2000)


class PublishPolicyRequest(RequestModel):
    publishPolicy: Literal["direct", "reviewed"]


class BatchDeleteRequest(RequestModel):
    ids: list[str] = Field(min_length=1, max_length=100)


class ProfileRequest(RequestModel):
    profileId: str


class RotateRequest(RequestModel):
    ttlSeconds: int = Field(default=28800, ge=1, le=30 * 86400)


class TokenRequest(RotateRequest):
    role: str
    operations: list[str] = Field(max_length=64)
    scopeRid: str | None = None


class EmptyRequest(RequestModel):
    pass


class SearchRequest(RequestModel):
    filter: Any = None
    sort: Any = Field(default_factory=list)
    select: list[str] | None = Field(default=None, max_length=MAX_SEARCH_SELECT_FIELDS)
    pageSize: int = Field(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE)
    cursor: str | None = Field(default=None, max_length=1024)


class TimedSearchRequest(SearchRequest):
    knownAt: str | None = None


class LayoutRequest(RequestModel, LayoutInput):
    pass


class ImportRequest(RequestModel):
    # Missing baseline is diagnosed by the importer with IMPORT_BASE_REQUIRED.
    base_version: int | None = Field(default=None, ge=0, le=MAX_SAFE_INTEGER)
    yaml: str
    sourceManifest: dict[str, Any] | None = None


class ReadConsistency(StrictModel):
    scope: Literal["request"]
    dependencyCheck: Literal["verified"]
    upstream: Literal["unknown"]
    replayable: Literal[False]


class PublishedReadContext(StrictModel):
    version: str
    builtAt: str
    sourceObservedAt: str
    asOf: str | None
    refreshing: Literal[True] | None = None
    refreshStartedAt: str | None = None


class IndexCounts(StrictModel):
    added: int
    modified: int
    deleted: int


class ReadModelStatus(StrictModel):
    method: Literal["full", "incremental"] | None = None
    durationMs: int | None = None
    changes: IndexCounts | None = None
    target: str
    state: Literal[
        "unbuilt", "ready", "failed", "stale", "refreshing", "unavailable", "interrupted"
    ]
    readable: bool
    version: str | None = None
    builtAt: str | None = None
    sourceObservedAt: str | None = None
    asOf: str | None = None
    rowCount: int | None = None
    code: str | None = None
    message: str | None = None
    failedAt: str | None = None
    failureCode: str | None = None
    lastSuccess: PublishedReadContext | None = None
    refreshStartedAt: str | None = None
    attemptKind: Literal["build", "refresh"] | None = None


class CandidateReadContext(StrictModel):
    changeSetId: str
    revision: int
    candidateHash: str
    runtimeMode: Literal["transient"]


class SourceObservation(StrictModel):
    sourceRef: str
    asOf: str | None
    sourceUpdatedAt: str | None
    observedAt: str
    assetId: str | None = Field(default=None, exclude_if=lambda value: value is None)


class ReadContext(StrictModel):
    knownAt: str | None = Field(default=None, exclude_if=lambda value: value is None)
    knownAtUnapplied: list[str] | None = Field(default=None, exclude_if=lambda value: not value)
    profileId: str
    ontologyVersion: int
    bindingVersions: dict[str, int] | None = None
    scopeFingerprint: str | None = None
    dependencyFingerprint: str | None = None
    assets: list[dict[str, Any]] | None = None
    readModels: list[PublishedReadContext] | None = None
    candidatePreview: CandidateReadContext | None = None
    asOf: str | None = None
    asOfBasis: (
        Literal["catalog", "source_declared", "unknown", "not_applicable", "per_source"] | None
    ) = None
    sourceObservations: list[SourceObservation] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    observedAt: str | None = None
    notice: str | None = None
    consistency: ReadConsistency | None = None


class ApiEnvelope(StrictModel):
    data: Any
    readContext: ReadContext
    warnings: list[Any]
    requestId: str


RecoveryAction = Literal[
    "retry_request",
    "submit_for_review",
    "rebase_changeset",
    "check_changeset",
    "acknowledge_warnings",
    "reauthenticate",
    "check_access",
    "check_reference",
    "repair_binding",
    "recheck_binding",
    "restore_source",
    "build_read_model",
    "refresh_read_model",
    "restart_pagination",
    "restart_read",
    "reduce_query",
    "reduce_source",
    "check_query",
    "use_supported_source",
    "use_supported_operation",
    "retry_read",
    "verify_proposal",
    "check_request_status",
]


class ErrorRecovery(StrictModel):
    action: RecoveryAction
    retryable: bool
    outcome: Literal["rolled_back", "unknown"] | None = None


class ErrorDetail(StrictModel):
    code: str
    message: str
    details: list[dict[str, Any]]
    recovery: ErrorRecovery | None = None


class ApiError(StrictModel):
    error: ErrorDetail
    requestId: str
