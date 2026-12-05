"""定义函数运行请求和结果的接口格式。"""

from typing import Any, Literal

from pydantic import Field

from server.api.contracts import ReadContext
from server.kernel.ontology.models import FunctionParameter, FunctionReturn, StrictModel
from server.kernel.ontology.value_types import VERSION_PATTERN


class FunctionRunInput(StrictModel):
    implementationVersion: str = Field(pattern=f"^{VERSION_PATTERN}$", max_length=29)
    parameters: dict[str, Any] = Field(max_length=32)


class RunFunctionInput(FunctionRunInput):
    apiName: str = Field(min_length=1, max_length=100)


class FunctionInputs(StrictModel):
    parameters: dict[str, Any]
    properties: dict[str, Any]


class TrustedPackage(StrictModel):
    id: str
    digest: str


class RegisteredImplementation(TrustedPackage):
    codeSha256: str
    signatureVersion: str
    implementationVersion: str
    parameters: list[FunctionParameter]
    returns: FunctionReturn
    inputs: dict[str, dict[str, Any]]


class RejectedImplementation(StrictModel):
    id: str
    implementationVersion: str | None
    reason: str


class TrustedCatalog(StrictModel):
    rejected: list[RejectedImplementation]
    items: list[RegisteredImplementation]
    total: int


class ImplementationSummary(StrictModel):
    apiName: str
    signatureVersion: str
    implementationVersion: str
    digest: str
    trustedImplementation: TrustedPackage | None = None


class RelatedInput(StrictModel):
    objectRef: dict[str, Any]
    matched: bool
    properties: dict[str, Any]


class RelationRead(StrictModel):
    path: list[dict[str, str]]
    metric: dict[str, Any]
    filter: dict[str, Any] | None
    relatedCount: int
    matchedCount: int
    objects: list[RelatedInput]
    result: Any
    sourceState: dict[str, Any]


class RowsRead(StrictModel):
    kind: Literal["rows"]
    input: str
    start: dict[str, str]
    path: list[dict[str, str]]
    objectTypes: list[str]
    backing: dict[str, list[str]] | None = Field(default=None, exclude_if=lambda v: v is None)
    fields: list[str]
    filters: list[dict[str, Any]]
    sort: list[dict[str, str]]
    maxRows: int
    rowCount: int
    primaryKeyDigest: str
    rowsDigest: str
    readVersion: dict[str, Any]


class FunctionSource(StrictModel):
    system: str
    recordId: str
    occurredAt: str | None = None
    ingestedAt: str | None = None


class FunctionRunResult(StrictModel):
    result: Any
    rowSources: list[list[FunctionSource]] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    returns: FunctionReturn
    inputs: FunctionInputs
    relationReads: list[RelationRead | RowsRead]
    implementation: ImplementationSummary
    objectRef: dict[str, Any] | None = Field(default=None, exclude_if=lambda v: v is None)
    sourceState: dict[str, Any]
    readContext: ReadContext
