"""定义消费令牌可见的工具、查询能力和执行上限。"""

from collections.abc import Collection
from typing import Any, Literal

from server.kernel.access.identity import Principal
from server.kernel.functions.function_expression import (
    MAX_DEPTH,
    MAX_NODES,
    MAX_STEPS,
    TIMEOUT_SECONDS,
)
from server.kernel.functions.function_relations import MAX_FUNCTION_RELATED_OBJECTS
from server.kernel.functions.function_rows import MAX_ROWS
from server.kernel.functions.trusted_registry import (
    MAX_IO_BYTES,
    MAX_ROWS_INPUT_BYTES,
    MAX_STRUCT_BYTES,
)
from server.kernel.objects.aggregation import (
    AGGREGATION_OPERATORS,
    AVERAGE_PRECISION,
    MAX_AGGREGATION_DECIMAL_SPAN,
    MAX_AGGREGATION_DISTINCT,
    MAX_AGGREGATION_FIELDS,
    MAX_AGGREGATION_GROUPS,
    MAX_AGGREGATION_METRICS,
)
from server.kernel.objects.query_dsl import FILTER_OPERATORS_BY_TYPE
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.read_limits import (
    CURSOR_TTL_SECONDS,
    DEFAULT_PAGE_SIZE,
    MAX_ASSET_ROWS,
    MAX_FILTER_DEPTH,
    MAX_FILTER_NODES,
    MAX_FUNCTION_READ_TYPES,
    MAX_IN_VALUES,
    MAX_INTERFACE_ROWS,
    MAX_PAGE_SIZE,
    MAX_REGISTERED_SOURCE_ROWS,
    MAX_RELATION_FILTER_DEPTH,
    MAX_RELATION_FILTER_PAIRS,
    MAX_RELATION_FILTER_TYPES,
    MAX_SEARCH_SELECT_FIELDS,
    MAX_SORT_FIELDS,
    MAX_UPLOAD_ROWS,
)

MCP_TOOL_TIMEOUT_SECONDS = 30
MAX_DEDICATED_FUNCTIONS = 16
FUNCTION_TOOL_PREFIX = "fn_"

# A scope key, when present, must contain at least one eligible resource.
CONSUMER_TOOLS: dict[str, tuple[str, str | None]] = {
    "describe_ontology": ("metadata:read", None),
    "get_type": ("metadata:read", "objectTypes"),
    "search_objects": ("instances:read", "objectTypes"),
    "find_objects": ("instances:read", "objectTypes"),
    "aggregate_objects": ("instances:read", "objectTypes"),
    "list_saved_object_sets": ("instances:read", None),
    "get_saved_object_set": ("instances:read", None),
    "get_object": ("instances:read", "objectTypes"),
    "traverse_link": ("instances:read", "linkTypes"),
    "search_interface_objects": ("instances:read", "interfaceTypes"),
    "run_function": ("functions:run", "runnableFunctions"),
    "preview_action": ("actions:preview", "actionTypes"),
}


def consumer_tool_names(operations: Collection[str], scope: dict[str, Any]) -> list[str]:
    names = [
        name
        for name, (operation, scope_key) in CONSUMER_TOOLS.items()
        if operation in operations
        and (scope_key is None or scope.get(scope_key))
        and (name != "search_interface_objects" or scope.get("objectTypes"))
        and (name != "run_function" or "instances:read" in operations)
    ]
    if "run_function" in names:
        functions = scope.get("dedicatedFunctions", {})
        if len(functions) <= MAX_DEDICATED_FUNCTIONS:
            names.remove("run_function")
            names.extend(FUNCTION_TOOL_PREFIX + name for name in functions)
    return names


class PageLimits(StrictModel):
    defaultPageSize: int
    maxPageSize: int
    cursorTtlSeconds: int


class SearchLimits(StrictModel):
    derivedProperties: Literal["readTime"] = "readTime"
    derivedEvidenceField: Literal["derived"] = "derived"
    columnWiseSources: bool = True
    propertySourcesField: Literal["provenance.propertySources"] = "provenance.propertySources"
    sourceObservationsField: Literal["readContext.sourceObservations"] = (
        "readContext.sourceObservations"
    )
    operatorsByType: dict[str, list[str]]
    maxFilterDepth: int
    maxFilterNodes: int
    maxInValues: int
    maxSortFields: int
    maxSelectFields: int
    maxRowsPerVirtualTable: int
    maxRowsBySource: dict[str, int]
    relationFilters: bool = True
    relationQuantifiers: list[str] = ["any", "none"]
    maxRelationDepth: int = MAX_RELATION_FILTER_DEPTH
    maxRelationTypes: int = MAX_RELATION_FILTER_TYPES
    maxRelationPairs: int = MAX_RELATION_FILTER_PAIRS


class AggregateLimits(StrictModel):
    operators: list[str]
    maxGroupFields: int
    maxMetrics: int
    maxGroups: int
    maxEffectiveRows: int
    maxDistinctEntries: int
    maxDecimalSpan: int
    decimalAveragePrecision: int
    decimalAverageRounding: Literal["halfEven"] = "halfEven"
    nullGroupKeys: Literal["excludeAndCount"] = "excludeAndCount"


class InterfaceSearchLimits(PageLimits):
    maxEffectiveRows: int
    maxVirtualSourceRows: int
    relationFilters: Literal[False] = False
    aggregation: Literal[False] = False


class FunctionLimits(StrictModel):
    exactImplementationVersion: Literal[True] = True
    maxObjects: Literal[1] = 1
    maxExpressionNodes: int = MAX_NODES
    maxExpressionDepth: int = MAX_DEPTH
    maxEvaluationSteps: int = MAX_STEPS
    timeoutSeconds: float = TIMEOUT_SECONDS
    implementationStates: list[str] = ["expression", "trusted"]
    relationAggregateOperators: list[str] = list(AGGREGATION_OPERATORS)
    maxRelationDepth: int = MAX_RELATION_FILTER_DEPTH
    maxRelatedObjects: int = MAX_FUNCTION_RELATED_OBJECTS
    maxRelationTypes: int = MAX_FUNCTION_READ_TYPES
    maxScannedRows: int = MAX_REGISTERED_SOURCE_ROWS
    maxRelationPairs: int = MAX_RELATION_FILTER_PAIRS
    maxTrustedIOBytes: int = MAX_IO_BYTES
    maxTrustedRows: int | None = None
    maxTrustedRowsInputBytes: int | None = None
    maxStructRows: int | None = None
    maxStructFields: int | None = None
    maxStructBytes: int | None = None


class ConsumerCapabilities(StrictModel):
    version: Literal[1]
    policy: Literal["typeAndFieldScope"]
    tools: list[str]
    operations: list[str]
    catalog: PageLimits
    search: SearchLimits | None = None
    aggregate: AggregateLimits | None = None
    interfaceSearch: InterfaceSearchLimits | None = None
    functions: FunctionLimits | None = None
    objectPaging: PageLimits | None = None
    savedObjectSets: PageLimits | None = None
    mcpToolTimeoutSeconds: int
    unsupported: list[str]


def capabilities(principal: Principal) -> ConsumerCapabilities:
    tools = consumer_tool_names(principal.operations, principal.scope or {})
    page = PageLimits(
        defaultPageSize=DEFAULT_PAGE_SIZE,
        maxPageSize=MAX_PAGE_SIZE,
        cursorTtlSeconds=CURSOR_TTL_SECONDS,
    )
    search = None
    if "search_objects" in tools:
        search = SearchLimits(
            operatorsByType={
                kind: sorted(operators) for kind, operators in FILTER_OPERATORS_BY_TYPE.items()
            },
            maxFilterDepth=MAX_FILTER_DEPTH,
            maxFilterNodes=MAX_FILTER_NODES,
            maxInValues=MAX_IN_VALUES,
            maxSortFields=MAX_SORT_FIELDS,
            maxSelectFields=MAX_SEARCH_SELECT_FIELDS,
            maxRowsPerVirtualTable=MAX_REGISTERED_SOURCE_ROWS,
            maxRowsBySource={
                "localCatalog": MAX_ASSET_ROWS,
                "registeredDuckdb": MAX_REGISTERED_SOURCE_ROWS,
                "uploadedFile": MAX_UPLOAD_ROWS,
            },
        )
    aggregate = (
        AggregateLimits(
            operators=list(AGGREGATION_OPERATORS),
            maxGroupFields=MAX_AGGREGATION_FIELDS,
            maxMetrics=MAX_AGGREGATION_METRICS,
            maxGroups=MAX_AGGREGATION_GROUPS,
            maxEffectiveRows=MAX_REGISTERED_SOURCE_ROWS,
            maxDistinctEntries=MAX_AGGREGATION_DISTINCT,
            maxDecimalSpan=MAX_AGGREGATION_DECIMAL_SPAN,
            decimalAveragePrecision=AVERAGE_PRECISION,
        )
        if "aggregate_objects" in tools
        else None
    )
    functions = None
    if any(name == "run_function" or name.startswith(FUNCTION_TOOL_PREFIX) for name in tools):
        functions = FunctionLimits()
        if (principal.scope or {}).get("hasStructFunctions"):
            functions.maxStructRows = 200
            functions.maxStructFields = 32
            functions.maxStructBytes = MAX_STRUCT_BYTES
        if (principal.scope or {}).get("hasRowsFunctions"):
            functions.maxTrustedRows = MAX_ROWS
            functions.maxTrustedRowsInputBytes = MAX_ROWS_INPUT_BYTES
    return ConsumerCapabilities(
        version=1,
        policy="typeAndFieldScope",
        tools=tools,
        operations=sorted(
            {
                CONSUMER_TOOLS[name][0] if name in CONSUMER_TOOLS else "functions:run"
                for name in tools
            }
        ),
        catalog=page,
        search=search,
        functions=functions,
        aggregate=aggregate,
        interfaceSearch=(
            InterfaceSearchLimits(
                **page.model_dump(),
                maxEffectiveRows=MAX_INTERFACE_ROWS,
                maxVirtualSourceRows=MAX_INTERFACE_ROWS,
            )
            if "search_interface_objects" in tools
            else None
        ),
        objectPaging=page if search is not None else None,
        savedObjectSets=page if "list_saved_object_sets" in tools else None,
        mcpToolTimeoutSeconds=MCP_TOOL_TIMEOUT_SECONDS,
        unsupported=[
            "resultFileExport",
            "sharedObjectSets",
            "objectSetAlgebra",
            "actionExecution",
            "definitionApproval",
            "definitionMerge",
        ],
    )
