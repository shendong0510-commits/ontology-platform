"""定义 REST 和消费 MCP 共用的聚合请求与结果格式。"""

from typing import Annotated, Any, Literal

from pydantic import Field

from server.api.contracts import ReadContext
from server.kernel.objects.aggregation import (
    MAX_AGGREGATION_FIELDS,
    MAX_AGGREGATION_GROUPS,
    MAX_AGGREGATION_METRICS,
)
from server.kernel.ontology.models import StrictModel

PropertyName = Annotated[str, Field(min_length=1, max_length=100)]
MetricOperator = Literal["count", "countValues", "countDistinct", "sum", "avg", "min", "max"]
AggregateValueType = Literal[
    "string", "boolean", "integer", "double", "decimal", "date", "timestamp"
]


class MetricRequest(StrictModel):
    op: MetricOperator
    property: PropertyName | None = None


class MetricOptions(StrictModel):
    metrics: list[MetricRequest] = Field(min_length=1, max_length=MAX_AGGREGATION_METRICS)
    groupLimit: int = Field(
        default=MAX_AGGREGATION_GROUPS,
        ge=1,
        le=MAX_AGGREGATION_GROUPS,
        description="执行预算。组数超过此值时失败。",
    )


class AggregateOptions(MetricOptions):
    groupBy: list[PropertyName] = Field(default_factory=list, max_length=MAX_AGGREGATION_FIELDS)


class RelatedGroup(StrictModel):
    via: list[PropertyName] = Field(min_length=1, max_length=2)
    property: PropertyName


class EvidenceOptions(StrictModel):
    sample: int = Field(default=0, ge=0, le=20)


class AggregateQuery(MetricOptions):
    groupBy: list[PropertyName | RelatedGroup] = Field(
        default_factory=list, max_length=MAX_AGGREGATION_FIELDS
    )
    evidence: EvidenceOptions | None = None
    filter: dict[str, Any] | None = None


class TimedAggregateQuery(AggregateQuery):
    knownAt: str | None = None


class AggregateInput(StrictModel):
    knownAt: str | None = None
    objectType: PropertyName
    query: AggregateQuery


class AggregateField(StrictModel):
    property: str = Field(min_length=1, max_length=302)
    valueType: AggregateValueType


class AggregateMetric(MetricRequest):
    valueType: AggregateValueType
    precision: int | None = None
    rounding: Literal["halfEven"] | None = None


class SampleSource(StrictModel):
    primaryKey: str | int
    system: str
    recordId: str
    occurredAt: str | None = None
    ingestedAt: str | None = None


class AggregateGroup(StrictModel):
    sample: list[str | int] | None = None
    sampleComplete: bool | None = None
    sampleSources: list[SampleSource] | None = None
    key: list[str | int | float | bool]
    objectCount: int
    values: list[str | int | float | None]


class AggregateResult(StrictModel):
    groupBy: list[AggregateField]
    metrics: list[AggregateMetric]
    groups: list[AggregateGroup]
    matchedCount: int
    excludedNullCount: int
    readContext: ReadContext
