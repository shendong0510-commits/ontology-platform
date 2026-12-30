"""模块只报告业务错误码，协议入口按公共目录生成失败结果。"""

import json
from collections.abc import Iterable
from pathlib import Path
from typing import Any
from uuid import UUID

from jsonschema import Draft202012Validator  # type: ignore[import-untyped]

from ..generated.models import FieldError, Problem
from .context import RequestContext

CATALOG = json.loads(
    (Path(__file__).parents[1] / "generated/errors.json").read_text(encoding="utf-8")
)["x-errors"]


class DomainError(Exception):
    """detail 只能放可以直接展示的说明，不接受内部异常文本。"""

    def __init__(
        self,
        code: str,
        detail: str | None = None,
        *,
        fields: list[FieldError] | None = None,
        revision: int | None = None,
        retry_after: int = 1,
        step: str | None = None,
        run_id: UUID | None = None,
        limit: str | None = None,
    ):
        super().__init__(code)
        self.code = code
        self.detail = detail
        self.fields = fields
        self.revision = revision
        self.retry_after = retry_after
        self.step = step
        self.run_id = run_id
        self.limit = limit


def problem(context: RequestContext, error: DomainError) -> Problem:
    """同一错误通过 REST 和 MCP 返回相同字段。"""
    entry = CATALOG[error.code]
    return Problem(
        type=f"urn:ontology:error:{error.code}",
        code=error.code,
        title=entry["title"],
        status=entry["status"],
        retryable=entry["retryable"],
        retryAfterMs=error.retry_after * 1000
        if error.code in {"rate_limited", "data_not_ready"}
        else None,
        detail=error.detail or entry["title"],
        requestId=UUID(context.trace.request_id),
        fieldErrors=error.fields,
        step=error.step,
        runId=error.run_id,
        limit=error.limit,
    )


def field_error(path: Iterable[object], reason: str) -> FieldError:
    """根节点用空指针，字段中的斜线和波浪号按 JSON Pointer 转义。"""
    pointer = "".join("/" + str(p).replace("~", "~0").replace("/", "~1") for p in path)
    return FieldError(pointer=pointer, reason=reason)


def validate_input(schema: dict[str, Any], value: object) -> None:
    """按原始 Schema 校验，缺少必填项时指向缺失的字段，不回显输入值。"""
    validator = Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)
    fields = []
    for error in validator.iter_errors(value):
        if error.validator == "required":
            for name in error.validator_value:
                if name not in error.instance:
                    fields.append(field_error([*error.absolute_path, name], "请填写此项。"))
        else:
            fields.append(field_error(error.absolute_path, "请检查类型、取值和格式。"))
    if fields:
        raise DomainError("invalid_input", fields=fields)
