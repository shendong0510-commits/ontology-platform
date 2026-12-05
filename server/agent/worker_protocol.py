"""Wire format shared by the HTTP service and the per-turn Node worker."""

from typing import Any, Literal

from pydantic import Field, TypeAdapter

from server.kernel.ontology.models import StrictModel

from .contracts import ChatContent
from .reasoning import ReasoningEffort


class WorkerRequest(StrictModel):
    protocol: Literal[1, 2] = 1
    question: str
    asOf: str
    timeZone: str
    memory: dict[str, Any] | None
    conversationText: str | None = None
    reasoningEffort: ReasoningEffort | None = None


class WorkerResult(StrictModel):
    reply: ChatContent
    version: int
    modelId: str
    scopeFingerprint: str = Field(min_length=1)
    memory: dict[str, Any] | None
    reasoningEffort: ReasoningEffort | None = None
    responseModel: str | None = None
    reads: list[dict[str, Any]] = Field(default_factory=list)


class WorkerFailure(StrictModel):
    error: Literal[
        "TIME_ZONE_INVALID",
        "AGENT_MODEL_FAILED",
        "AGENT_UNAVAILABLE",
        "AGENT_BAD_RESPONSE",
        "AGENT_KNOWLEDGE_TIME_VIOLATION",
    ]


class ProgressStep(StrictModel):
    label: str = Field(min_length=1, max_length=500)
    summary: str = Field(max_length=500)
    failed: bool


class WorkerProgress(StrictModel):
    type: Literal["progress"]
    step: ProgressStep


class WorkerResultLine(WorkerResult):
    type: Literal["result"]


class WorkerFailureLine(WorkerFailure):
    type: Literal["failure"]


WORKER_LINE = TypeAdapter(WorkerProgress | WorkerResultLine | WorkerFailureLine)
WORKER_OUTPUT = TypeAdapter(WorkerResult | WorkerFailure)


def protocol_schema() -> dict[str, Any]:
    # Each direction has its own entry point. Keep shared definitions at the document root
    # so independent JSON Schema implementations resolve the same references.
    schema = TypeAdapter(
        WorkerRequest
        | WorkerResult
        | WorkerFailure
        | WorkerProgress
        | WorkerResultLine
        | WorkerFailureLine
    ).json_schema()
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Ontology Agent worker protocol",
        "$defs": schema["$defs"],
        "oneOf": schema["anyOf"],
    }
