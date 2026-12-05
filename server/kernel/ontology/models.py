"""定义本体资源、编辑命令和版本化契约的验证结构。"""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_SAFE_INTEGER, transport_document

from .value_labels import VALUE_LABELS_SCHEMA, ValueLabels

RID_NAMESPACE = "ri.ontology"
DEFAULT_OWNER = "local-owner"
TOP_LEVEL_KINDS = frozenset(
    {
        "objectType",
        "linkType",
        "actionType",
        "interfaceType",
        "sharedPropertyType",
        "valueType",
        "typeGroup",
        "functionSignature",
        "binding",
        "scope",
    }
)
ENABLED_KINDS = frozenset(
    {
        "objectType",
        "linkType",
        "typeGroup",
        "binding",
        "scope",
        "sharedPropertyType",
        "valueType",
        "interfaceType",
        "actionType",
        "functionSignature",
    }
)
SUPPORTED_OPERATIONS = frozenset(
    {
        "createResource",
        "replaceResource",
        "deleteResource",
        "createProperty",
        "replaceProperty",
        "deleteProperty",
        "setGroupMembers",
    }
)


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Resource(StrictModel):
    kind: str
    rid: str = Field(min_length=1, max_length=150)
    apiName: str = Field(min_length=1, max_length=100)
    displayName: str = Field(min_length=1, max_length=120)
    description: str = Field(max_length=4000)
    aliases: list[str] = Field(max_length=20)
    status: Literal["experimental", "active", "deprecated"]
    owner: str = Field(min_length=1, max_length=100)
    protected: bool
    version: int = Field(ge=1, le=MAX_SAFE_INTEGER)


class DataType(StrictModel):
    base: str
    array: bool


class FunctionDataType(DataType):
    objectType: str | None = Field(
        default=None, min_length=1, max_length=100, exclude_if=lambda value: value is None
    )


class ScalarResultType(DataType):
    base: Literal["string", "boolean", "integer", "double", "decimal", "date", "timestamp"]


class ResultReference(StrictModel):
    base: Literal["objectRef"]
    array: Literal[False]
    objectType: str = Field(min_length=1, max_length=100)


class ResultField(StrictModel):
    apiName: str = Field(pattern=r"^[a-z][A-Za-z0-9]{0,99}$")
    displayName: str = Field(min_length=1, max_length=200)
    description: str = Field(min_length=1, max_length=4000)
    required: bool
    dataType: ScalarResultType | ResultReference
    valueLabels: ValueLabels | None = Field(default=None, exclude_if=lambda value: value is None)


class StructReturn(StrictModel):
    base: Literal["struct"]
    array: bool
    fields: list[ResultField] = Field(min_length=1, max_length=32)


type FunctionReturn = StructReturn | ScalarResultType


class FunctionParameter(StrictModel):
    displayName: str | None = Field(default=None, max_length=200, exclude_if=lambda v: v is None)
    description: str | None = Field(default=None, max_length=4000, exclude_if=lambda v: v is None)
    apiName: str = Field(min_length=1, max_length=100)
    dataType: FunctionDataType
    required: bool
    valueLabels: ValueLabels | None = Field(default=None, exclude_if=lambda value: value is None)


class TrustedImplementationRef(StrictModel):
    id: str = Field(min_length=1, max_length=100)
    digest: str = Field(pattern="^[0-9a-f]{64}$")
    inputs: dict[str, dict[str, Any]] | None = Field(
        default=None, max_length=32, exclude_if=lambda value: value is None
    )


class FunctionRelease(StrictModel):
    signatureVersion: str = Field(min_length=1, max_length=29)
    parameters: list[FunctionParameter] = Field(max_length=32)
    returns: FunctionReturn
    implementationState: Literal["registeredOnly", "expression", "trusted"]
    implementationVersion: str | None = Field(
        default=None, min_length=1, max_length=29, exclude_if=lambda value: value is None
    )
    expression: dict[str, Any] | None = Field(default=None, exclude_if=lambda value: value is None)
    trustedImplementation: TrustedImplementationRef | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class FunctionSignature(Resource, FunctionRelease):
    exampleQuestions: list[Annotated[str, Field(min_length=1, max_length=300)]] = Field(
        default_factory=list, max_length=5, exclude_if=lambda value: not value
    )
    kind: Literal["functionSignature"]
    releases: list[FunctionRelease] = Field(
        default_factory=list, max_length=100, exclude_if=lambda value: not value
    )


class ActionType(Resource):
    kind: Literal["actionType"]
    parameters: list[dict[str, Any]] = Field(
        min_length=1,
        max_length=100,
        json_schema_extra={
            "items": {
                "type": "object",
                "properties": {
                    "valueLabels": VALUE_LABELS_SCHEMA,
                    "validation": {
                        "type": "object",
                        "properties": {
                            "maxScale": {"type": "integer", "minimum": 0, "maximum": 18},
                        },
                    },
                },
            }
        },
    )
    rules: list[dict[str, Any]] = Field(
        min_length=1,
        max_length=100,
        description=(
            "set 可取 parameter、literal、context（actorId 或 submittedAt）或 objectProperty"
            "（parameter、property）。createObject 可声明 generatedPrimaryKey.prefix。"
            "可选端点为空时跳过 addLink 或 setForeignKey。"
        ),
    )
    submissionCriteria: dict[str, Any]
    toolDescription: str = Field(default="", max_length=4000)
    parameterOrder: list[str] = Field(default_factory=list, max_length=100)


class ExactReference(StrictModel):
    apiName: str = Field(min_length=1, max_length=100)
    version: str = Field(min_length=1, max_length=29)


class ValueRelease(StrictModel):
    valueVersion: str = Field(min_length=1, max_length=29)
    baseType: str = Field(min_length=1, max_length=30)
    constraints: dict[str, Any] = Field(
        json_schema_extra={
            "properties": {
                "maxScale": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 18,
                    "description": "仅用于 decimal，尾随零不计入小数位数",
                }
            }
        }
    )


class ValueType(Resource, ValueRelease):
    kind: Literal["valueType"]
    valueLabels: ValueLabels | None = Field(default=None, exclude_if=lambda value: value is None)
    releases: list[ValueRelease] = Field(
        default_factory=list, max_length=100, exclude_if=lambda value: not value
    )


class CurrentObjectInput(StrictModel):
    object: Literal[True]


class PropertyInput(StrictModel):
    property: str = Field(min_length=1, max_length=100)


class LiteralInput(StrictModel):
    literal: Any


class DerivedProperty(StrictModel):
    function: str = Field(min_length=1, max_length=100)
    implementationVersion: str = Field(min_length=1, max_length=29)
    inputs: dict[str, CurrentObjectInput | PropertyInput | LiteralInput] = Field(max_length=32)


class Property(Resource):
    kind: Literal["property"]
    searchable: bool = Field(default=False, exclude_if=lambda value: not value)
    semanticRole: (
        Literal[
            "sourceSystem",
            "sourceRecordId",
            "occurredAt",
            "knowledgeTime",
            "plannedAt",
            "name",
            "identifier",
        ]
        | None
    ) = Field(default=None, exclude_if=lambda value: value is None)
    dataType: DataType
    required: bool
    visibility: Literal["normal", "prominent", "hidden"]
    sharedPropertyType: str | None
    valueType: ExactReference | None
    derived: DerivedProperty | None = Field(default=None, exclude_if=lambda value: value is None)


class SharedPropertyType(Resource):
    kind: Literal["sharedPropertyType"]
    dataType: DataType
    visibility: Literal["normal", "prominent", "hidden"]
    valueType: ExactReference | None = None


class InterfaceProperty(StrictModel):
    apiName: str = Field(min_length=1, max_length=100)
    displayName: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=4000)
    dataType: DataType
    required: bool
    visibility: Literal["normal", "prominent", "hidden"] = "normal"
    sharedPropertyType: str | None = Field(default=None, min_length=1, max_length=100)
    valueType: ExactReference | None = None


class InterfaceLinkConstraint(StrictModel):
    apiName: str = Field(min_length=1, max_length=100)
    displayName: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=4000)
    targetKind: Literal["objectType", "interfaceType"]
    target: str = Field(min_length=1, max_length=100)
    cardinality: Literal["ONE", "MANY"]
    required: bool


class InterfaceType(Resource):
    kind: Literal["interfaceType"]
    properties: list[InterfaceProperty] = Field(max_length=200)
    extends: list[Annotated[str, Field(min_length=1, max_length=100)]] = Field(max_length=200)
    linkConstraints: list[InterfaceLinkConstraint] = Field(max_length=200)
    actionConstraints: list[dict[str, Any]] = Field(max_length=200)


class Capability(StrictModel):
    supported: bool
    note: str = Field(max_length=4000)

    @model_validator(mode="after")
    def disabled_only(self) -> "Capability":
        if self.supported:
            raise ValueError("预留能力尚未实现，supported 必须为 false")
        return self


class Implementation(StrictModel):
    interfaceType: str
    propertyMapping: dict[str, str]
    linkMapping: dict[str, str] | None = None
    actionMapping: dict[str, str] | None = None


class ObjectType(Resource):
    kind: Literal["objectType"]
    primaryKey: str
    titleProperty: str
    properties: list[Property] = Field(min_length=1)
    implements: list[Implementation]
    capabilities: dict[str, Capability]
    icon: (
        Literal[
            "cube",
            "person",
            "people",
            "book",
            "document",
            "office",
            "tag",
            "cog",
            "truck",
            "shop",
            "box",
            "map-marker",
            "route",
            "calendar",
            "time",
            "clipboard",
            "barcode",
            "timeline-events",
            "inbox",
            "endorsed",
            "predictive-analysis",
            "wrench",
            "issue",
            "flag",
        ]
        | None
    ) = Field(default=None, exclude_if=lambda value: value is None)
    color: str | None = Field(
        default=None, pattern=r"^#[0-9a-fA-F]{6}$", exclude_if=lambda value: value is None
    )
    editsEnabled: bool = Field(default=False, exclude_if=lambda enabled: not enabled)
    editOnly: bool = Field(default=False, exclude_if=lambda enabled: not enabled)

    @model_validator(mode="after")
    def known_capabilities(self) -> "ObjectType":
        if self.capabilities.keys() - {"struct", "timeSeries", "media", "geography", "derived"}:
            raise ValueError("未知 capabilities 键")
        return self


class LinkSide(StrictModel):
    apiName: str = Field(min_length=1, max_length=100)
    displayName: str = Field(min_length=1, max_length=120)
    cardinality: Literal["ONE", "MANY"]


class ObjectBacking(StrictModel):
    objectType: str
    sourceLink: str
    targetLink: str


class LinkType(Resource):
    kind: Literal["linkType"]
    objectBacking: ObjectBacking | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    source: str
    target: str
    sourceToTarget: LinkSide
    targetToSource: LinkSide
    editsEnabled: bool = Field(default=False, exclude_if=lambda enabled: not enabled)


class TypeGroup(Resource):
    kind: Literal["typeGroup"]
    members: list[str]
    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")
    displayOrder: int = Field(ge=-MAX_SAFE_INTEGER, le=MAX_SAFE_INTEGER)


class ColumnSource(StrictModel):
    property: str
    column: str


class KeyedDatasource(StrictModel):
    assetId: str = Field(min_length=1)
    expectedSchemaVersion: int = Field(ge=1, le=MAX_SAFE_INTEGER)
    keyColumn: str = Field(min_length=1)
    propertyMappings: dict[str, str]


class AdditionalColumnSource(KeyedDatasource):
    propertyMappings: dict[str, str] = Field(min_length=1)
    priority: int = Field(ge=1, le=MAX_SAFE_INTEGER)
    missingRow: Literal["skip", "error"]
    nullValue: Literal["keep", "fallback"]


class ForeignKey(StrictModel):
    end: Literal["source", "target"] | None = Field(default=None, exclude_if=lambda v: v is None)
    objectType: str
    property: str


class Binding(Resource):
    kind: Literal["binding"]
    bindingKind: Literal["object", "link"]
    target: str
    readMode: Literal["virtual", "materialized"]
    enabled: bool
    assetId: str | None = None
    expectedSchemaVersion: int | None = Field(default=None, ge=1, le=MAX_SAFE_INTEGER)
    propertyMappings: dict[str, str] | None = None
    sourceMode: Literal["sharedPrimaryKey"] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    columnSources: list[AdditionalColumnSource | KeyedDatasource] = Field(
        default_factory=list, exclude_if=lambda sources: not sources
    )
    primaryKey: ColumnSource | None = None
    title: ColumnSource | None = None
    mode: Literal["foreignKey", "associationTable"] | None = None
    foreignKey: ForeignKey | None = None
    sourceColumn: str | None = None
    targetColumn: str | None = None

    @model_validator(mode="after")
    def mapping_shape(self) -> "Binding":
        if (self.columnSources or self.sourceMode) and self.bindingKind != "object":
            raise ValueError("只有对象挂接可以按列合成多个来源")
        for source in self.columnSources:
            if self.sourceMode == "sharedPrimaryKey" and isinstance(source, AdditionalColumnSource):
                raise ValueError("共享主键模式按属性指定唯一来源，请移除优先级和回退策略")
            if self.sourceMode is None and not isinstance(source, AdditionalColumnSource):
                raise ValueError("同级数据源请指定 sourceMode=sharedPrimaryKey")
        fields = {
            "assetId",
            "expectedSchemaVersion",
            "propertyMappings",
            "primaryKey",
            "title",
            "mode",
            "foreignKey",
            "sourceColumn",
            "targetColumn",
        }
        expected = (
            {"assetId", "expectedSchemaVersion", "propertyMappings", "primaryKey", "title"}
            if self.bindingKind == "object"
            else {"mode", "foreignKey"}
            if self.mode == "foreignKey"
            else {"mode", "assetId", "expectedSchemaVersion", "sourceColumn", "targetColumn"}
        )
        # Null defaults permit a single public resource schema without accepting mixed modes.
        if any(getattr(self, key) is None for key in expected) or any(
            getattr(self, key) is not None for key in fields - expected
        ):
            raise ValueError("挂接字段缺失或不适用于此模式")
        return self


class Scope(Resource):
    kind: Literal["scope"]
    objectTypes: list[str]
    linkTypes: list[str]
    actionTypes: list[str]
    interfaceTypes: list[str]
    functionSignatures: list[str]
    functionVersions: dict[str, str] = Field(default_factory=dict, exclude_if=lambda v: not v)
    properties: dict[str, list[str]]
    operations: list[str]
    versionPolicy: Literal["explicit"]


class Position(StrictModel):
    x: float = Field(allow_inf_nan=False, ge=-1_000_000, le=1_000_000)
    y: float = Field(allow_inf_nan=False, ge=-1_000_000, le=1_000_000)


GraphPort = Literal["l", "r", "t", "b"]


class EdgePorts(StrictModel):
    source: GraphPort | None = None
    target: GraphPort | None = None


class LayoutInput(StrictModel):
    layoutVersion: int = Field(ge=0, le=MAX_SAFE_INTEGER)
    viewKind: Literal["typeGraph", "instanceGraph"]
    positions: dict[Annotated[str, Field(min_length=1, max_length=150)], Position] = Field(
        max_length=1000
    )
    edgePorts: dict[Annotated[str, Field(min_length=1, max_length=150)], EdgePorts] = Field(
        default_factory=dict,
        max_length=1000,
        description="按链接 RID 更新手动选择的端口。省略的链接保留原设置，空端口对恢复自动选边。",
    )
    changeSetId: str | None = Field(default=None, min_length=1, max_length=150)


RESOURCE_MODELS: dict[str, type[Resource]] = {
    "functionSignature": FunctionSignature,
    "actionType": ActionType,
    "objectType": ObjectType,
    "property": Property,
    "linkType": LinkType,
    "typeGroup": TypeGroup,
    "binding": Binding,
    "scope": Scope,
    "sharedPropertyType": SharedPropertyType,
    "valueType": ValueType,
    "interfaceType": InterfaceType,
}


def interface_properties(document: dict[str, Any]) -> list[dict[str, Any]]:
    return document.get("properties", []) if document.get("kind") == "interfaceType" else []


def object_properties(document: dict[str, Any]) -> list[dict[str, Any]]:
    """Scope.properties is a whitelist, not embedded ontology properties."""
    return document.get("properties", []) if document.get("kind") == "objectType" else []


class SourceRef(StrictModel):
    sourceId: str = Field(min_length=1, max_length=150)
    locator: str = Field(min_length=1, max_length=500)


class Operation(StrictModel):
    opId: str = Field(min_length=1, max_length=100)
    op: str
    rationale: str = Field(min_length=1, max_length=2000)
    sourceRefs: list[SourceRef] = Field(min_length=1, max_length=50)
    resourceKind: str | None = None
    targetRid: str | None = None
    expectedResourceVersion: int | None = Field(default=None, ge=1, le=MAX_SAFE_INTEGER)
    objectTypeRid: str | None = None
    value: dict[str, Any] | None = None
    members: list[str] | None = None

    @model_validator(mode="after")
    def shape(self) -> "Operation":
        common = {"opId", "op", "rationale", "sourceRefs"}
        fields = {
            "createResource": {"resourceKind", "value"},
            "replaceResource": {"resourceKind", "value", "targetRid", "expectedResourceVersion"},
            "deleteResource": {"resourceKind", "targetRid", "expectedResourceVersion"},
            "createProperty": {"objectTypeRid", "value", "expectedResourceVersion"},
            "replaceProperty": {"objectTypeRid", "value", "targetRid", "expectedResourceVersion"},
            "deleteProperty": {"objectTypeRid", "targetRid", "expectedResourceVersion"},
            "setGroupMembers": {"targetRid", "members", "expectedResourceVersion"},
        }
        if self.op not in SUPPORTED_OPERATIONS:
            raise DomainError("OPERATION_NOT_ENABLED", "暂不支持该操作")
        expected = common | fields[self.op]
        if self.model_fields_set != expected or any(getattr(self, key) is None for key in expected):
            raise ValueError("操作字段缺失或不适用于此操作")
        if self.resourceKind is not None and self.resourceKind not in ENABLED_KINDS:
            raise DomainError("RESOURCE_KIND_DISABLED", "暂不支持该资源种类")
        if self.value is not None:
            kind = "property" if "Property" in self.op else self.resourceKind
            if self.value.get("kind") != kind:
                raise DomainError("RID_IMMUTABLE", "操作种类与资源 kind 必须一致")
        return self


class DraftInput(StrictModel):
    base_version: int = Field(ge=0, le=MAX_SAFE_INTEGER)
    summary: str = Field(min_length=1, max_length=500)
    operations: list[Operation] = Field(max_length=500)
    observations: list[dict[str, Any]] = Field(default_factory=list, max_length=200)


IGNORED_IDENTITY_FIELDS = {"actorId", "reviewerId", "source"}


def body_fields(value: dict[str, Any], allowed: set[str]) -> dict[str, Any]:
    data = transport_document(value)
    for key in IGNORED_IDENTITY_FIELDS:
        data.pop(key, None)
    if data.keys() - allowed:
        raise DomainError("SCHEMA_INVALID", "请求包含未知字段")
    return data


def parse_draft(value: dict[str, Any]) -> dict[str, Any]:
    data = body_fields(value, {"base_version", "summary", "operations", "observations"})
    if isinstance(data.get("operations"), list) and len(data["operations"]) > 500:
        raise DomainError("CAPACITY_LIMIT", "单份改动单最多 500 个操作")
    try:
        draft = DraftInput.model_validate(data)
    except ValidationError as exc:
        raise DomainError(
            "SCHEMA_INVALID",
            "改动单结构无效",
            details=[
                {"path": "/" + "/".join(map(str, e["loc"])), "message": e["msg"]}
                for e in exc.errors(include_input=False, include_url=False)
            ],
        ) from exc
    return draft.model_dump(exclude_none=True)
