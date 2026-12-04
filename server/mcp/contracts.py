"""定义 MCP 消息参数和结果，沿用平台结构化查询契约。"""

from typing import Annotated, Any, Literal

from pydantic import Field

from server.api.contracts import ErrorDetail, ReadContext
from server.kernel.ontology.models import (
    RESOURCE_MODELS,
    DraftInput,
    InterfaceLinkConstraint,
    InterfaceProperty,
    InterfaceType,
    Operation,
    StrictModel,
)
from server.kernel.ontology.value_labels import VALUE_LABELS_SCHEMA
from server.kernel.storage.normalization import MAX_SAFE_INTEGER
from server.kernel.storage.read_limits import (
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    MAX_SEARCH_SELECT_FIELDS,
    MAX_SORT_FIELDS,
)
from server.mcp.capabilities import ConsumerCapabilities

Name = Annotated[str, Field(min_length=1, max_length=100)]
Key = Annotated[str, Field(min_length=1, max_length=1000)]
PrimaryKey = Key | Annotated[int, Field(ge=-MAX_SAFE_INTEGER, le=MAX_SAFE_INTEGER)]
Kind = Literal[
    "objectType",
    "linkType",
    "property",
    "typeGroup",
    "binding",
    "scope",
    "interfaceType",
    "functionSignature",
    "actionType",
]


class DescribeInput(StrictModel):
    q: str = Field(default="", max_length=500)
    kind: Kind | None = None


class ConsumeDescribeInput(DescribeInput):
    rankForQuestion: bool = Field(
        default=False, description="用 q 中的问题按可见属性、别名和关系检索对象类型"
    )
    pageSize: int = Field(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE)
    cursor: str | None = Field(
        default=None, min_length=1, max_length=1024, description="沿用前页返回的 nextCursor"
    )
    includeCapabilities: bool = Field(
        default=False, description="附上当前消费令牌可用的工具、算子与限额"
    )


class ModelDescribeInput(StrictModel):
    q: str = Field(default="", max_length=500)
    kind: Kind | Literal["sharedPropertyType", "valueType"] | None = None


class PreviewActionInput(StrictModel):
    actionType: Name
    parameters: dict[str, Any]


class PreviewActionData(StrictModel):
    actionType: str
    displayName: str
    parameters: dict[str, Any]
    expectedEdits: list[dict[str, Any]]
    warnings: list[str]
    submitHref: str
    unprefilledParameters: list[str]


class TypeInput(StrictModel):
    apiName: Name


class QueryInput(StrictModel):
    # Filter syntax and typed literals are interpreted only by the domain query compiler.
    filter: dict[str, Any] | None = None
    sort: list[dict[str, Any]] = Field(default_factory=list, max_length=MAX_SORT_FIELDS)
    select: list[Name] | None = Field(default=None, max_length=MAX_SEARCH_SELECT_FIELDS)
    pageSize: int = Field(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE)
    cursor: str | None = Field(default=None, min_length=1, max_length=1024)


class SearchInput(StrictModel):
    knownAt: str | None = None
    objectType: Name
    query: QueryInput = Field(default_factory=QueryInput)


class InterfaceSearchInput(StrictModel):
    interfaceType: Name
    query: QueryInput = Field(default_factory=QueryInput)


class ObjectInput(StrictModel):
    objectType: Name
    primaryKey: PrimaryKey


class ObjectReadInput(ObjectInput):
    knownAt: str | None = None


class LinkPage(StrictModel):
    select: list[Name] | None = Field(default=None, max_length=MAX_SEARCH_SELECT_FIELDS)
    pageSize: int = Field(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE)
    cursor: str | None = Field(default=None, min_length=1, max_length=1024)


class TraverseInput(StrictModel):
    knownAt: str | None = None
    object: ObjectInput
    side: Name
    page: LinkPage = Field(default_factory=LinkPage)


class DraftToolInput(StrictModel):
    draft: DraftInput


class ProposalInput(StrictModel):
    id: str = Field(min_length=1, max_length=100)


class CatalogData(StrictModel):
    items: list[dict[str, Any]]
    total: int
    pageSize: int
    nextCursor: str | None


class ScopeGuidance(StrictModel):
    text: str = Field(min_length=1, max_length=4000)
    scope: Name
    scopeVersion: int = Field(ge=1)


class ConsumeCatalogData(CatalogData):
    guidance: ScopeGuidance | None = None
    capabilities: ConsumerCapabilities | None = None


class ObjectLink(StrictModel):
    linkTypeRid: str
    linkType: str
    apiName: str
    target: str


class ObjectReference(StrictModel):
    objectType: str
    primaryKey: str | int
    href: str = Field(description="当前平台对象详情的同源相对地址，无授权信息")


class PropertySource(StrictModel):
    kind: Literal["source", "edit", "derived", "unmapped", "noSourceValue"]
    sourceRef: str | None = Field(default=None, exclude_if=lambda value: value is None)


class ConsumerProvenance(StrictModel):
    propertySources: dict[str, PropertySource]


class ObjectResultFields(StrictModel):
    objectTypeRid: str
    objectType: str
    primaryKey: str | int
    backingObjectRefs: list[ObjectReference] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="沿中间对象链接遍历时，对应的中间对象引用",
    )
    objectRef: ObjectReference | None = None
    generation: int | None = None
    title: Any
    properties: dict[str, Any]
    derived: dict[str, dict[str, Any]] | None = Field(default=None, exclude_if=lambda v: v is None)
    links: list[ObjectLink]
    sourceState: dict[str, Any]
    readContext: ReadContext | None = None


class ObjectData(ObjectResultFields):
    provenance: ConsumerProvenance | None = Field(default=None, exclude_if=lambda v: v is None)


class ObjectPage(StrictModel):
    items: list[ObjectData]
    total: int
    nextCursor: str | None
    pageSize: int
    bound: bool
    sourceState: dict[str, Any]
    readContext: ReadContext


class InterfaceMappedLink(ObjectLink):
    side: Literal["sourceToTarget", "targetToSource"]


class InterfaceImplementationMetadata(StrictModel):
    rid: str
    apiName: str
    displayName: str
    version: int
    propertyMapping: dict[str, str] | None = None
    linkMapping: dict[str, InterfaceMappedLink] | None = None


class InterfaceMetadata(StrictModel):
    definition: InterfaceType
    properties: list[InterfaceProperty]
    linkConstraints: list[InterfaceLinkConstraint]
    implementations: list[InterfaceImplementationMetadata]


class InterfaceObject(StrictModel):
    objectTypeRid: str
    objectType: str
    primaryKey: str | int
    objectRef: ObjectReference
    generation: int | None = None
    title: Any
    properties: dict[str, Any]
    provenance: ConsumerProvenance | None = Field(default=None, exclude_if=lambda v: v is None)
    derived: dict[str, dict[str, Any]] | None = Field(default=None, exclude_if=lambda v: v is None)
    sourceState: dict[str, Any]


class InterfacePage(StrictModel):
    interfaceType: str
    interfaceVersion: int
    items: list[InterfaceObject]
    total: int
    nextCursor: str | None
    pageSize: int
    readContext: ReadContext


class ChangeSetData(DraftInput):
    historyRestore: list[dict[str, Any]] | None = None
    id: str
    actorId: str
    source: str
    sourceChain: list[str]
    revision: int
    state: str
    validationRun: str | None
    candidateHash: str | None
    diffHash: str | None
    digest: str | None
    activeProposal: str | None
    createdAt: str
    updatedAt: str
    mergedVersion: int | None = None


class ValidationData(StrictModel):
    id: str
    changeSetId: str
    revision: int
    base_version: int
    ruleSetVersion: str
    candidateHash: str
    diffHash: str
    dependencyHash: str
    digest: str
    createdAt: str
    ledger: list[dict[str, Any]]
    candidate: list[dict[str, Any]]
    diff: list[dict[str, Any]]
    bindingChecks: list[dict[str, Any]]
    valid: bool
    impactScope: dict[str, Any] = Field(default_factory=dict)
    statusSuggestions: list[dict[str, Any]] = Field(default_factory=list)
    unaffectedDataHealth: dict[str, Any] = Field(default_factory=dict)


class ProposalData(StrictModel):
    id: str
    changeSetId: str
    revision: int
    digest: str
    validationRun: str
    status: str
    createdAt: str
    reviews: list[dict[str, Any]] = Field(default_factory=list)
    mergedVersion: int | None = None


class ModelDiff(StrictModel):
    changeSetId: str
    revision: int
    base_version: int
    diff: list[dict[str, Any]]
    operations: list[Operation]
    candidateHash: str
    diffHash: str
    affectedResourceRids: list[str]
    stale: bool


class ModelWork(StrictModel):
    changeSet: ChangeSetData
    validation: ValidationData
    proposal: ProposalData | None
    diff: ModelDiff
    persisted: bool


class ToolEnvelope[T](StrictModel):
    data: T | None = None
    readContext: ReadContext | None = None
    warnings: list[Any] | None = None
    error: ErrorDetail | None = None
    requestId: str


def object_metadata_schema(schema: dict[str, Any], definitions: dict[str, Any]) -> None:
    prop = definitions.pop("Property")
    prop["properties"]["valueLabels"] = VALUE_LABELS_SCHEMA
    definitions["MetadataProperty"] = prop
    schema["properties"]["properties"]["items"] = {"$ref": "#/$defs/MetadataProperty"}


def resource_schema(*, machine_input: bool = False) -> dict[str, Any]:
    definitions: dict[str, Any] = {}
    choices = []
    for kind, model in RESOURCE_MODELS.items():
        if machine_input and kind in {"scope", "property"}:
            continue
        schema = model.model_json_schema()
        definitions.update(schema.pop("$defs", {}))
        if not machine_input and kind == "objectType":
            schema["properties"]["titleProperty"] = {"type": ["string", "null"]}
            object_metadata_schema(schema, definitions)
        if not machine_input and kind == "property":
            schema["properties"]["objectTypeRid"] = {"type": "string"}
            schema["properties"]["valueLabels"] = VALUE_LABELS_SCHEMA
        choices.append(schema)
    return {"anyOf": choices, "$defs": definitions}


def draft_tool_schema() -> dict[str, Any]:
    schema = DraftToolInput.model_json_schema()
    resource = resource_schema(machine_input=True)
    schema["$defs"].update(resource.pop("$defs"))
    operation = schema["$defs"].pop("Operation")
    operation["properties"]["op"]["enum"] = ["createResource", "replaceResource"]
    operation["properties"]["resourceKind"] = {
        "enum": [
            "objectType",
            "linkType",
            "typeGroup",
            "binding",
            "sharedPropertyType",
            "valueType",
            "interfaceType",
            "functionSignature",
            "actionType",
        ]
    }
    operation["properties"]["value"] = resource
    for field in ("members", "objectTypeRid"):
        operation["properties"].pop(field)
    operation["properties"]["targetRid"] = {"type": "string", "minLength": 1, "maxLength": 150}
    operation["properties"]["expectedResourceVersion"] = {
        "type": "integer",
        "minimum": 1,
        "maximum": MAX_SAFE_INTEGER,
    }
    operation["oneOf"] = [
        {
            "properties": {"op": {"const": "createResource"}},
            "required": ["resourceKind", "value"],
            "not": {
                "anyOf": [{"required": ["targetRid"]}, {"required": ["expectedResourceVersion"]}]
            },
        },
        {
            "properties": {"op": {"const": "replaceResource"}},
            "required": ["resourceKind", "value", "targetRid", "expectedResourceVersion"],
        },
    ]
    schema["$defs"]["McpOperation"] = operation
    schema["$defs"]["DraftInput"]["properties"]["operations"]["items"] = {
        "$ref": "#/$defs/McpOperation"
    }
    schema["$defs"]["McpDraftInput"] = schema["$defs"].pop("DraftInput")
    schema["properties"]["draft"] = {"$ref": "#/$defs/McpDraftInput"}
    return schema
