"""Persist completed, content-free traces and bind each receipt to its original chat identity."""

import hashlib
import json
import os
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, Field, field_validator

from server.kernel import DomainError

ATTRIBUTES = frozenset(
    {
        "gen_ai.operation.name",
        "gen_ai.request.model",
        "gen_ai.response.model",
        "gen_ai.usage.input_tokens",
        "gen_ai.usage.output_tokens",
        "gen_ai.usage.cache_read.input_tokens",
        "gen_ai.usage.cache_creation.input_tokens",
        "gen_ai.tool.name",
        "gen_ai.tool.call.id",
        "ontology.callId",
        "ontology.rowCount",
        "ontology.verification.result",
        "ontology.verification.reasonCodes",
        "ontology.requestId",
        "ontology.ontologyVersion",
        "ontology.scopeFingerprint",
    }
)


class TraceSpan(BaseModel):
    traceId: str = Field(pattern=r"^[0-9a-f]{32}$")
    spanId: str = Field(pattern=r"^[0-9a-f]{16}$")
    parentSpanId: str | None = Field(pattern=r"^[0-9a-f]{16}$")
    name: str
    kind: Literal["SERVER", "CLIENT", "INTERNAL"]
    startTimeMs: int
    durationMs: int = Field(ge=0)
    source: Literal["platform", "agent"]
    status: Literal["ok", "error"]
    errorCode: str | None = Field(pattern=r"^[A-Z][A-Z0-9_]{0,63}$")
    attributes: dict[str, str | int | list[str]]

    @field_validator("attributes")
    @classmethod
    def published_attributes(
        cls, values: dict[str, str | int | list[str]]
    ) -> dict[str, str | int | list[str]]:
        return {key: value for key, value in values.items() if key in ATTRIBUTES}


class TraceReplay(BaseModel):
    traceId: str
    receiptId: str
    spans: list[TraceSpan]


def trace_directory() -> Path | None:
    setting = os.getenv("ONTOLOGY_TRACE_DIR")
    if not setting:
        return None
    directory = Path(setting)
    if not directory.is_absolute():
        raise DomainError("TRACE_CONFIG_INVALID", "追踪目录需要使用绝对路径", 503)
    return directory


def ownership(profile: str, owner: str) -> str:
    return hashlib.sha256(f"{profile}\0{owner}".encode()).hexdigest()


def publish(
    directory: Path,
    temporary: Path,
    receipt: str,
    trace: str,
    owner: str,
    spans: list[dict[str, Any]],
) -> None:
    child_file = temporary / "worker.jsonl"
    if child_file.exists():
        with child_file.open(encoding="utf-8") as child:
            for line in child:
                span = TraceSpan.model_validate_json(line)
                if span.traceId == trace and span.source == "agent":
                    spans.append(span.model_dump())
    # Publish ownership and the whole tree atomically, before sending the final SSE reply.
    output = temporary / "complete.jsonl"
    with output.open("w", encoding="utf-8") as stream:
        for row in [{"traceId": trace, "receiptId": receipt, "owner": owner}, *spans]:
            stream.write(json.dumps(row, separators=(",", ":"), ensure_ascii=False) + "\n")
    output.replace(directory / f"{receipt}.jsonl")


def replay(profile: str, owner: str, receipt: str, *, actor: str | None = None) -> TraceReplay:
    directory = trace_directory()
    if not directory:
        raise DomainError("TRACE_UNAVAILABLE", "本地追踪未启用", 404)
    missing = DomainError("TRACE_NOT_FOUND", "找不到本轮追踪", 404)
    try:
        if str(UUID(receipt)) != receipt:
            raise missing
    except ValueError:
        raise missing from None
    try:
        with (directory / f"{receipt}.jsonl").open(encoding="utf-8") as stream:
            header = json.loads(next(stream))
            owners = {ownership(profile, owner)}
            if actor is not None:
                owners.add(ownership(profile, "actor:" + actor))
            if header.get("receiptId") != receipt or header.get("owner") not in owners:
                raise missing
            spans = [TraceSpan.model_validate_json(line) for line in stream]
    except FileNotFoundError:
        raise missing from None
    return TraceReplay(
        traceId=header["traceId"],
        receiptId=receipt,
        spans=sorted(spans, key=lambda span: span.startTimeMs),
    )
