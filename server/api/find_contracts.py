"""REST 和消费 MCP 共用的对象候选检索契约。"""

from typing import Annotated, Literal

from pydantic import Field

from server.kernel.ontology.models import StrictModel

from .contracts import ReadContext


class FindRequest(StrictModel):
    primaryKeys: list[str | int] | None = Field(default=None, max_length=200)
    text: str = Field(min_length=1, max_length=200)
    properties: list[Annotated[str, Field(min_length=1, max_length=100)]] | None = None
    limit: int = Field(default=8, ge=1, le=20)
    knownAt: str | None = None


class FindInput(FindRequest):
    objectType: str = Field(min_length=1, max_length=100)


class FindItem(StrictModel):
    primaryKey: str | int
    title: str | int
    matchedProperty: str
    matchedText: str
    match: Literal["exact", "prefix", "contains", "fuzzy"]
    score: float = Field(ge=0, le=1)


class FindResult(StrictModel):
    items: list[FindItem]
    truncated: bool
    exhaustive: bool
    mode: Literal["index", "scan"]
    readContext: ReadContext
