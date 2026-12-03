"""定义辅助建模任务、提供方和结果的验证结构。"""

import ipaddress
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from pydantic import Field, model_validator

from server.kernel.ontology.models import (
    Binding,
    LinkType,
    ObjectType,
    Operation,
    Scope,
    SourceRef,
    StrictModel,
    TypeGroup,
)
from server.kernel.storage.normalization import MAX_SAFE_INTEGER

PROMPT_VERSION = "model-tasks-v1"
MOCK_NOTICE = "固定样例，不评价生成质量"
MAX_OUTPUT_BYTES = 2 * 1024 * 1024


class ProviderParameters(StrictModel):
    temperature: float | None = Field(default=None, ge=0, le=2, allow_inf_nan=False)
    top_p: float | None = Field(default=None, ge=0, le=1, allow_inf_nan=False)
    max_output_tokens: int | None = Field(default=None, ge=1, le=16384)
    seed: int | None = Field(default=None, ge=0, le=MAX_SAFE_INTEGER)


class ProviderConfig(StrictModel):
    id: str = Field(pattern=r"^[a-z][a-z0-9-]{0,63}$")
    kind: Literal["mock", "httpJson"]
    base_url: str | None = Field(default=None, max_length=2000)
    model: str = Field(min_length=1, max_length=150)
    api_key_env: str | None = Field(default=None, pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    local_secret_ref: str | None = Field(
        default=None, pattern=r"^[A-Za-z0-9_-]{1,80}\.json#[A-Za-z0-9_-]{1,80}$"
    )
    timeoutSeconds: int = Field(default=60, ge=1, le=180)
    parameters: ProviderParameters = Field(default_factory=ProviderParameters)
    adapterVersion: Literal["mock-v1", "http-json-v1"]

    @model_validator(mode="after")
    def protocol(self) -> "ProviderConfig":
        if self.kind == "mock":
            if self.base_url or self.api_key_env or self.local_secret_ref:
                raise ValueError("mock 不接受网络地址或密钥引用")
            if self.adapterVersion != "mock-v1":
                raise ValueError("mock 适配器版本无效")
        else:
            if bool(self.api_key_env) == bool(self.local_secret_ref):
                raise ValueError("httpJson 需要且只接受一种密钥引用")
            if not self.base_url or self.adapterVersion != "http-json-v1":
                raise ValueError("httpJson 地址或适配器版本无效")
            url = urlsplit(self.base_url)
            try:
                local = (
                    url.hostname == "localhost"
                    or ipaddress.ip_address(url.hostname or "").is_loopback
                )
            except ValueError:
                local = False
            if (
                url.scheme not in {"http", "https"}
                or not url.hostname
                or url.username is not None
                or url.password is not None
                or url.query
                or url.fragment
                or (url.scheme == "http" and not local)
                or any(c.isspace() or ord(c) < 32 for c in self.base_url)
            ):
                raise ValueError("地址需为无凭据、查询和片段的 HTTPS（回环可用 HTTP）")
            _ = url.port
        return self


class ProviderTestRequest(StrictModel):
    allowNetwork: bool = False


class ProviderRemoveRequest(StrictModel):
    expectedConfigVersion: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


class ModelEmptyRequest(StrictModel):
    pass


class TableInput(StrictModel):
    kind: Literal["table"]
    sourceId: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,79}$")
    assetId: str = Field(pattern=r"^[a-z][a-z0-9_]{0,99}$")
    sampleLimit: int = Field(default=3, ge=0, le=5)


class TextInput(StrictModel):
    kind: Literal["document", "question"]
    sourceId: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,79}$")
    text: str = Field(min_length=1, max_length=64000)


class ModelJobRequest(StrictModel):
    taskType: Literal["draftFromTable", "extractFromDocument", "improveMetadata", "reviewOntology"]
    inputRefs: list[TableInput | TextInput] = Field(max_length=20)
    selectedResourceRids: list[str] = Field(max_length=200)
    providerId: str = Field(default="mock", pattern=r"^[a-z][a-z0-9-]{0,63}$")

    @model_validator(mode="after")
    def explicit_context(self) -> "ModelJobRequest":
        ids = [item.sourceId for item in self.inputRefs]
        if len(ids) != len(set(ids)) or len(self.selectedResourceRids) != len(
            set(self.selectedResourceRids)
        ):
            raise ValueError("来源与选定资源不能重复")
        if self.taskType == "draftFromTable" and not any(
            item.kind == "table" for item in self.inputRefs
        ):
            raise ValueError("请显式选择表")
        if self.taskType == "extractFromDocument" and not any(
            item.kind == "document" for item in self.inputRefs
        ):
            raise ValueError("请显式提供文档")
        if self.taskType in {"improveMetadata", "reviewOntology"} and not self.selectedResourceRids:
            raise ValueError("请显式选择定义子集")
        return self


ResourceValue = Annotated[
    ObjectType | LinkType | TypeGroup | Binding | Scope, Field(discriminator="kind")
]


class ModelOperation(StrictModel):
    opId: str = Field(min_length=1, max_length=100)
    op: Literal["createResource", "replaceResource"]
    resourceKind: str
    targetRid: str | None = None
    expectedResourceVersion: int | None = Field(default=None, ge=1, le=MAX_SAFE_INTEGER)
    rationale: str = Field(min_length=1, max_length=2000)
    sourceRefs: list[SourceRef] = Field(min_length=1, max_length=50)
    value: ResourceValue

    @model_validator(mode="after")
    def kernel_operation(self) -> "ModelOperation":
        if self.op == "createResource" and self.model_fields_set & {
            "targetRid",
            "expectedResourceVersion",
        }:
            raise ValueError("新建不得携带目标或预期版本字段，即使值为 null")
        # One operation shape/enablement validator is shared with manual and MCP drafts.
        Operation.model_validate(self.model_dump(exclude_none=True))
        return self


class ModelObservation(StrictModel):
    severity: Literal["Warning", "Advisory"]
    resourceRid: str | None
    message: str = Field(min_length=1, max_length=4000)
    sourceRefs: list[SourceRef] = Field(min_length=1, max_length=50)


class ModelDraft(StrictModel):
    base_version: int = Field(ge=0, le=MAX_SAFE_INTEGER)
    summary: str = Field(min_length=1, max_length=500)
    operations: list[ModelOperation] = Field(max_length=500)
    observations: list[ModelObservation] = Field(max_length=200)


class ProviderTestReply(StrictModel):
    adapterVersion: Literal["http-json-v1"]
    status: Literal["ok"]


def output_schema() -> dict[str, Any]:
    return ModelDraft.model_json_schema()


def openapi_output_schema() -> dict[str, Any]:
    # Consume MCP intentionally allows a hidden titleProperty to be null. Namespace
    # this strict write contract so OpenAPI never aliases it to that read projection.
    schema = output_schema()
    definitions = schema.pop("$defs")

    def rewrite(value: Any) -> Any:
        if isinstance(value, dict):
            return {key: rewrite(child) for key, child in value.items()}
        if isinstance(value, list):
            return [rewrite(child) for child in value]
        if isinstance(value, str) and value.startswith("#/$defs/"):
            return value.replace("#/$defs/", "#/$defs/ModelOutput", 1)
        return value

    result: dict[str, Any] = rewrite(schema)
    result["$defs"] = {"ModelOutput" + name: rewrite(value) for name, value in definitions.items()}
    return result
