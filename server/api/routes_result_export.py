"""以文件形式返回对象查询、聚合或集合的结果。"""

import csv
import io
import json
import re
from typing import Any, Literal

from fastapi import APIRouter, Request
from pydantic import Field, model_validator
from starlette.responses import JSONResponse

from server.api.aggregation_contracts import PropertyName
from server.api.saved_set_contracts import SavedSetId
from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.objects.result_export import ExportSelection
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.normalization import normalize
from server.kernel.storage.read_limits import (
    MAX_EXPORT_BYTES,
    MAX_EXPORT_DERIVED_PAGES,
    MAX_EXPORT_ROWS,
    MAX_PAGE_SIZE,
    MAX_SEARCH_SELECT_FIELDS,
)

from .contracts import SearchRequest
from .routing import register
from .support import body, call


class ExportRequest(StrictModel):
    mode: Literal["currentPage", "full"]
    format: Literal["csv", "json"]
    fields: list[PropertyName] = Field(min_length=1, max_length=MAX_SEARCH_SELECT_FIELDS)
    query: SearchRequest | None = None
    savedSetId: SavedSetId | None = None
    cursor: str | None = Field(default=None, min_length=1, max_length=1024)
    expectedDependencyFingerprint: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")

    @model_validator(mode="after")
    def query_source(self) -> "ExportRequest":
        if (self.query is None) == (self.savedSetId is None):
            raise ValueError("choose exactly one query source")
        if self.cursor and self.savedSetId is None:
            raise ValueError("use query.cursor for an inline query")
        if self.mode == "full" and (self.cursor or (self.query and self.query.cursor is not None)):
            raise ValueError("a full export starts at the first row")
        return self


def json_text(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def csv_cell(value: Any) -> str:
    if isinstance(value, str):
        # Decimal properties travel as strings; a signed numeric literal is safe to keep verbatim.
        if re.fullmatch(r"[+-][0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?", value):
            return value
        if value.lstrip().startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n")):
            return "'" + value
        return value
    return "" if value is None else json_text(value)


def file_content(fmt: str, metadata: dict[str, Any], rows: list[dict[str, Any]]) -> str:
    output = io.StringIO(newline="")
    size = 0

    def append(part: str) -> None:
        nonlocal size
        size += len(part.encode("utf-8"))
        if size > MAX_EXPORT_BYTES:
            raise DomainError(
                "EXPORT_LIMIT_EXCEEDED",
                "文件超过字节限额，请减少字段或缩小查询",
                413,
                [{"unit": "bytes", "limit": MAX_EXPORT_BYTES}],
            )
        output.write(part)

    if fmt == "json":
        append('{"metadata":' + json_text(metadata) + ',"rows":[')
        for index, row in enumerate(rows):
            append(("," if index else "") + json_text(row))
        append("]}")
    else:
        line = io.StringIO(newline="")
        writer = csv.writer(line)

        def csv_line(cells: list[str]) -> None:
            line.seek(0)
            line.truncate()
            writer.writerow(cells)
            append(line.getvalue())

        append("\ufeff")
        csv_line(["#metadata", json_text(metadata)])
        csv_line(metadata["fields"])
        for row in rows:
            csv_line([csv_cell(row[field]) for field in metadata["fields"]])
    return output.getvalue()


def export_result(
    service: OntologyService, ctx: AuthContext, name: str, spec: dict[str, Any]
) -> dict[str, Any]:
    principal = service.authorize(ctx, "instances:read")
    if set_id := spec.get("savedSetId"):
        saved = service.saved_object_set(ctx, set_id)
        if saved["status"] == "unavailable":
            raise DomainError(
                "SAVED_SET_UNAVAILABLE", "集合的当前定义或访问范围不可用", 409, [saved["reason"]]
            )
        if saved["objectType"] != name:
            raise DomainError("RESOURCE_NOT_FOUND", "此对象类型中不存在该集合", 404)
        query = dict(saved["query"])
        if cursor := spec.get("cursor"):
            query["cursor"] = cursor
    else:
        query = spec["query"]
    selection = ExportSelection(
        spec["mode"], spec["fields"], spec.get("expectedDependencyFingerprint")
    )
    page = service.instances(ctx, name, query, export=selection)
    read_context = page["readContext"]
    metadata = {
        "objectType": name,
        "mode": selection.mode,
        "format": spec["format"],
        "fields": selection.fields,
        "query": {key: value for key, value in query.items() if key != "cursor"},
        **({"savedSetId": set_id} if set_id else {}),
        "identity": {"role": principal.role, "actorId": principal.actor_id},
        "readContext": read_context,
        "rowOffset": page["offset"],
        "rowCount": len(page["items"]),
        "matchedCount": page["total"],
        "limits": {
            "currentPageRows": MAX_PAGE_SIZE,
            "fullRows": MAX_EXPORT_ROWS,
            "bytes": MAX_EXPORT_BYTES,
            "derivedPages": MAX_EXPORT_DERIVED_PAGES,
        },
    }
    fmt = spec["format"]
    # Apply the same transport normalization as the search envelope before escaping file cells.
    content = file_content(
        fmt,
        normalize(metadata, metadata_aliases=False),
        normalize(page["items"], metadata_aliases=False, preserve_text=True),
    )
    return {
        "filename": f"{name}-{selection.mode}.{fmt}",
        "mediaType": ("text/csv" if fmt == "csv" else "application/json") + "; charset=utf-8",
        "content": content,
        "readContext": read_context,
    }


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/objects/{type}/export",
        "object_result_export",
        "instances:read",
        model=ExportRequest,
        read_only=True,
    )
    async def export(request: Request, profileId: str, type: str) -> JSONResponse:
        """下载当前页或完整有界结果，文件包含查询、范围及各来源时点"""
        spec = body(request, ExportRequest)
        return await call(
            request, profileId, "instances:read", lambda s, c: export_result(s, c, type, spec)
        )
