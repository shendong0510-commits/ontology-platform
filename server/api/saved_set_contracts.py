"""定义私有对象集合及其可重复执行查询的接口格式。"""

from typing import Annotated, Any, Literal

from pydantic import Field

from server.api.aggregation_contracts import AggregateOptions, PropertyName
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.read_limits import (
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    MAX_SEARCH_SELECT_FIELDS,
    MAX_SORT_FIELDS,
)

SavedSetName = Annotated[str, Field(min_length=1, max_length=120)]
SavedSetId = Annotated[str, Field(min_length=1, max_length=100)]


class SavedSortField(StrictModel):
    property: PropertyName
    direction: Literal["asc", "desc"]


class SavedSearchQuery(StrictModel):
    filter: dict[str, Any] | None = None
    sort: list[SavedSortField] = Field(default_factory=list, max_length=MAX_SORT_FIELDS)
    select: list[PropertyName] | None = Field(default=None, max_length=MAX_SEARCH_SELECT_FIELDS)
    pageSize: int = Field(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE)


class SavedSetDisplay(StrictModel):
    hiddenColumns: bool = False
    perspective: Literal["objects", "summary"] = "objects"
    aggregate: AggregateOptions | None = None


class SaveObjectSet(StrictModel):
    name: SavedSetName
    objectType: PropertyName
    query: SavedSearchQuery
    display: SavedSetDisplay = Field(default_factory=SavedSetDisplay)


class SavedSetKey(StrictModel):
    id: SavedSetId


class SavedSetPageInput(StrictModel):
    pageSize: int = Field(default=DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE)
    cursor: str | None = Field(default=None, max_length=1024)


class SavedSetCreated(SavedSetKey):
    name: str
    createdAt: str
    savedOntologyVersion: int


class SavedSetSummary(SavedSetCreated):
    objectType: str | None = None


class SavedSetPage(StrictModel):
    items: list[SavedSetSummary]
    total: int
    pageSize: int
    nextCursor: str | None


class SavedSetReason(StrictModel):
    code: str
    message: str


class SavedSetDetail(SavedSetSummary):
    status: Literal["ready", "changed", "unavailable"]
    currentOntologyVersion: int
    changes: list[Literal["objects", "links", "bindings", "scope"]]
    query: SavedSearchQuery | None = None
    display: SavedSetDisplay | None = None
    reason: SavedSetReason | None = None


class SavedSetDeleted(SavedSetKey):
    deleted: Literal[True]
