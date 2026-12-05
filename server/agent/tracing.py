"""OpenTelemetry spans shared by the request, its worker and authenticated MCP callbacks."""

import asyncio
import os
import re
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan, SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.sampling import ALWAYS_ON
from opentelemetry.trace import Span, SpanKind, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

from server.kernel import DomainError

from .trace_store import ATTRIBUTES, ownership, publish, trace_directory

SCHEMA_URL = "https://opentelemetry.io/schemas/1.40.0"
PROPAGATOR = TraceContextTextMapPropagator()


@dataclass
class Turn:
    receipt: str
    profile: str
    trace_id: str
    temporary: Path | None
    spans: list[dict[str, Any]] = field(default_factory=list)
    owner: str | None = None
    consumer: str | None = field(default=None, repr=False)
    version: int = 0
    fingerprint: str = ""


_current: ContextVar[Turn | None] = ContextVar("ontology_trace", default=None)
_active: dict[str, Turn] = {}


class LocalSpans(SpanProcessor):
    def on_end(self, span: ReadableSpan) -> None:
        turn = _current.get()
        if not turn or not turn.temporary or not span.context:
            return
        attrs = span.attributes or {}
        start, end = span.start_time or 0, span.end_time or 0
        turn.spans.append(
            {
                "traceId": format(span.context.trace_id, "032x"),
                "spanId": format(span.context.span_id, "016x"),
                "parentSpanId": format(span.parent.span_id, "016x") if span.parent else None,
                "name": span.name,
                "kind": span.kind.name,
                "source": "platform",
                "startTimeMs": start // 1_000_000,
                "durationMs": round((end - start) / 1_000_000),
                "status": "error" if span.status.status_code == StatusCode.ERROR else "ok",
                "errorCode": attrs.get("error.type"),
                "attributes": {k: v for k, v in attrs.items() if k in ATTRIBUTES},
            }
        )


@lru_cache(maxsize=4)
def tracer(endpoint: str | None) -> trace.Tracer:
    provider = TracerProvider(
        resource=Resource({"service.name": "ontology-platform"}), sampler=ALWAYS_ON
    )
    provider.add_span_processor(LocalSpans())
    if endpoint:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

        provider.add_span_processor(
            BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint.rstrip("/") + "/v1/traces"))
        )
    return provider.get_tracer("ontology-platform", schema_url=SCHEMA_URL)


def failure(span: Span, code: str) -> None:
    span.set_attribute("error.type", code)
    span.set_status(StatusCode.ERROR)


@contextmanager
def operation(name: str, kind: SpanKind, parent: Context | None = None) -> Iterator[Span]:
    with tracer(os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT")).start_as_current_span(
        name, context=parent, kind=kind, record_exception=False, set_status_on_exception=False
    ) as span:
        try:
            yield span
        except BaseException as exc:
            code = (
                exc.code
                if isinstance(exc, DomainError)
                else (
                    "AGENT_CANCELLED"
                    if isinstance(exc, asyncio.CancelledError)
                    else "INTERNAL_ERROR"
                )
            )
            failure(span, code)
            raise


@contextmanager
def chat_trace(
    profile: str, receipt: str, stream: bool, headers: Mapping[str, str]
) -> Iterator[None]:
    directory = trace_directory()
    if not directory and not os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
        yield
        return
    if directory:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    staging = TemporaryDirectory(dir=directory, prefix=".turn-") if directory else None
    turn = Turn(receipt, profile, "", Path(staging.name) if staging else None)
    marker = _current.set(turn)
    try:
        name = "POST /agent/chat/stream" if stream else "POST /agent/chat"
        # Accept W3C context, never baggage or arbitrary inbound attributes.
        parent = PROPAGATOR.extract({"traceparent": headers.get("traceparent", "")})
        with operation(name, SpanKind.SERVER, parent) as root:
            turn.trace_id = format(root.get_span_context().trace_id, "032x")
            root.set_attribute("ontology.requestId", receipt)
            try:
                yield
            finally:
                _active.pop(receipt, None)
    finally:
        _current.reset(marker)
        try:
            if directory and turn.temporary and turn.owner:
                publish(directory, turn.temporary, receipt, turn.trace_id, turn.owner, turn.spans)
        finally:
            if staging:
                staging.cleanup()


@contextmanager
def worker_span(
    profile: str, owner: str, consumer: str, version: int, fingerprint: str
) -> Iterator[None]:
    turn = _current.get()
    if not turn:
        yield
        return
    turn.owner = ownership(profile, owner)
    turn.consumer = consumer
    turn.version = version
    turn.fingerprint = fingerprint
    _active[turn.receipt] = turn
    trace.get_current_span().set_attribute("ontology.ontologyVersion", version)
    with operation("invoke_agent ontology-agent", SpanKind.INTERNAL) as span:
        span.set_attribute("gen_ai.operation.name", "invoke_agent")
        span.set_attribute("ontology.requestId", turn.receipt)
        span.set_attribute("ontology.ontologyVersion", version)
        span.set_attribute("ontology.scopeFingerprint", fingerprint)
        yield


def worker_environment() -> dict[str, str]:
    turn = _current.get()
    if not turn:
        return {}
    headers: dict[str, str] = {}
    PROPAGATOR.inject(headers)
    return {
        "TRACEPARENT": headers["traceparent"],
        "ONTOLOGY_TRACE_RECEIPT_ID": turn.receipt,
        **(
            {"ONTOLOGY_TRACE_AGENT_FILE": str(turn.temporary / "worker.jsonl")}
            if turn.temporary
            else {}
        ),
    }


@contextmanager
def mcp_span(
    name: str, headers: Mapping[str, str], profile: str, consumer: str | None, request_id: str
) -> Iterator[Span | None]:
    turn = _active.get(headers.get("x-ontology-receipt-id", ""))
    if not turn and not os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
        yield None
        return
    parent = PROPAGATOR.extract({"traceparent": headers.get("traceparent", "")})
    incoming = trace.get_current_span(parent).get_span_context()
    # Trace IDs are correlation data, not authorization to append to another receipt.
    if turn and (
        turn.profile != profile
        or turn.consumer != consumer
        or turn.trace_id != format(incoming.trace_id, "032x")
    ):
        turn = None
    if not turn and not os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
        yield None
        return
    marker = _current.set(turn)
    try:
        tool = name if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,127}", name) else "unknown_tool"
        with operation("execute_tool " + tool, SpanKind.SERVER, parent) as span:
            span.set_attribute("gen_ai.operation.name", "execute_tool")
            span.set_attribute("gen_ai.tool.name", tool)
            span.set_attribute("ontology.requestId", request_id)
            if turn:
                span.set_attribute("ontology.ontologyVersion", turn.version)
                span.set_attribute("ontology.scopeFingerprint", turn.fingerprint)
            call = headers.get("x-ontology-call-id", "")
            if re.fullmatch(r"c[1-9]\d{0,6}", call):
                span.set_attribute("ontology.callId", call)
            yield span
    finally:
        _current.reset(marker)


def mcp_result(span: Span, value: dict[str, Any]) -> None:
    data = value.get("data") or {}
    if not isinstance(data, dict):
        data = {}
    ctx = data.get("readContext") or value.get("readContext") or {}
    for key in ("ontologyVersion", "scopeFingerprint"):
        if isinstance(ctx.get(key), (str, int)):
            span.set_attribute("ontology." + key, ctx[key])
    if error := value.get("error"):
        failure(span, error["code"])
        span.set_attribute("ontology.rowCount", 0)
        return
    rows = next(
        (data[k] for k in ("items", "rows", "groups", "result") if isinstance(data.get(k), list)),
        None,
    )
    span.set_attribute("ontology.rowCount", len(rows) if rows is not None else 1)
