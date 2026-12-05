"""根据令牌授权将选定的函数版本公开为消费工具。"""

import re
import sqlite3
from collections.abc import Collection
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from mcp import types

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.access.identity import Principal
from server.kernel.functions.derived_properties import exact_implementation
from server.kernel.functions.function_definitions import implementation_summary
from server.kernel.functions.function_expression import Document, checked, shape
from server.kernel.objects.object_reader import ObjectReader
from server.kernel.ontology.value_labels import code_text
from server.kernel.storage.clock import timestamp
from server.kernel.storage.normalization import comparison_key, fingerprint, normalize_identifier
from server.kernel.storage.read_journal import find_cursor
from server.kernel.storage.token_records import token_hash
from server.mcp.capabilities import FUNCTION_TOOL_PREFIX, consumer_tool_names

OPERATIONS = frozenset({"functions:run", "instances:read"})
DEFAULT_PAGE_SIZE = 25
MAX_PAGE_SIZE = 100
_CONTROL_FIELDS = {"columns", "where", "pageSize", "cursor"}
_TIMESTAMP = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)"
)


def _nullable(schema: Document) -> Document:
    return {"anyOf": [schema, {"type": "null"}]}


def _type_schema(dtype: Document, *, input_ref: bool = False) -> Document:
    base = dtype["base"]
    schema: Document
    if base == "objectRef":
        if input_ref:
            schema = {
                "type": "string",
                "minLength": 1,
                "description": dtype["objectType"] + " 主键",
            }
        else:
            schema = {
                "type": "object",
                "properties": {
                    "objectType": {"const": dtype["objectType"]},
                    "primaryKey": {"type": ["string", "integer"]},
                    "title": {"type": ["string", "integer", "number", "boolean"]},
                },
                "required": ["objectType", "primaryKey"],
                "additionalProperties": False,
            }
    elif base == "decimal":
        schema = {"type": "string", "format": "decimal"}
    elif base in {"date", "timestamp"}:
        schema = {"type": "string", "format": "date" if base == "date" else "date-time"}
    else:
        schema = {"type": "number" if base == "double" else base}
    return {"type": "array", "items": schema} if dtype["array"] else schema


def _object_schema(properties: Document, required: list[str]) -> Document:
    return {
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": False,
    }


def _field_schema(field: Document, *, parameter: bool = False) -> Document:
    schema = _type_schema(field["dataType"], input_ref=parameter)
    if not field["required"]:
        schema = _nullable(schema)
    if field.get("valueLabels"):
        schema["x-valueLabels"] = field["valueLabels"]
    if field.get("displayName"):
        schema["title"] = field["displayName"]
    if field.get("description"):
        schema["description"] = "。".join(
            part for part in (schema.get("description"), field["description"]) if part
        )
    return schema


def _value(raw: Any, dtype: Document, *, nullable: bool = False) -> Any:
    if raw is None and nullable:
        return None
    if dtype["array"] and isinstance(raw, list):
        return [_value(item, {**dtype, "array": False}) for item in raw]
    if dtype["base"] == "timestamp" and not dtype["array"]:
        if not isinstance(raw, str) or _TIMESTAMP.fullmatch(raw) is None:
            raise ValueError("时间必须带 UTC 或偏移")
        instant = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return instant.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if dtype["base"] == "objectRef":
        if not isinstance(raw, str) or not raw:
            raise ValueError("对象参数必须为主键字符串")
        return normalize_identifier(raw)
    checked(raw, shape(dtype), nullable)
    return raw


def _match_value(value: Any, dtype: Document) -> Any:
    if value is None:
        return None
    if dtype["base"] == "objectRef":
        return normalize_identifier(str(value["primaryKey"] if isinstance(value, dict) else value))
    return comparison_key(checked(value, shape(dtype), nullable=True))


@dataclass(frozen=True)
class FunctionTool:
    definition: Document
    release: Document

    @property
    def name(self) -> str:
        name: str = self.definition["apiName"]
        return FUNCTION_TOOL_PREFIX + name

    @property
    def returns(self) -> Document:
        returns: Document = self.release["returns"]
        return returns

    @property
    def grouped_parameters(self) -> bool:
        return self.returns["array"] and any(
            param["apiName"] in _CONTROL_FIELDS for param in self.release["parameters"]
        )

    @property
    def fields(self) -> dict[str, Document]:
        if self.returns["base"] == "struct":
            return {field["apiName"]: field for field in self.returns["fields"]}
        if self.returns["array"]:
            return {"value": {"dataType": {**self.returns, "array": False}, "required": True}}
        return {}

    def contract(self) -> types.Tool:
        params = self.release["parameters"]
        inputs = {p["apiName"]: _field_schema(p, parameter=True) for p in params}
        required = [p["apiName"] for p in params if p["required"]]
        if self.grouped_parameters:
            inputs = {"parameters": _object_schema(inputs, required)}
            required = ["parameters"] if required else []
        fields = self.fields
        row = _object_schema(
            {name: _field_schema(field) for name, field in fields.items()},
            list(fields),
        )
        output: Document = {
            "readContext": {"type": "object"},
            "implementation": {
                "type": "object",
                "properties": {
                    key: {"type": "string"}
                    for key in ("apiName", "signatureVersion", "implementationVersion", "digest")
                },
                "required": ["apiName", "signatureVersion", "implementationVersion", "digest"],
            },
        }
        if self.returns["array"]:
            inputs.update(
                {
                    "columns": {
                        "type": "array",
                        "items": {"enum": list(fields)},
                        "uniqueItems": True,
                        "minItems": 1,
                    },
                    "where": {
                        "type": "object",
                        "propertyNames": {"enum": list(fields)},
                        "description": "按结果列匹配一个或多个值",
                    },
                    "pageSize": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_PAGE_SIZE,
                        "default": DEFAULT_PAGE_SIZE,
                    },
                    "cursor": {"type": "string", "minLength": 1},
                }
            )
            row.pop("required")
            output.update(
                rows={"type": "array", "items": row},
                total={"type": "integer"},
                counts={
                    "type": "object",
                    "additionalProperties": {
                        "type": "object",
                        "additionalProperties": {"type": "integer"},
                    },
                },
                nextCursor={"type": ["string", "null"]},
            )
        else:
            output["result"] = row if fields else _type_schema(self.returns)
        source_type = fields.get("sourceRecords", {}).get("dataType", {})
        if source_type.get("base") == "string" and source_type["array"]:
            source = _object_schema(
                {k: {"type": "string"} for k in ("system", "recordId", "occurredAt", "ingestedAt")},
                ["system", "recordId"],
            )
            output["rowSources"] = {"type": "array", "items": {"type": "array", "items": source}}
        return types.Tool(
            name=self.name,
            title=self.definition["displayName"],
            description=self.definition["description"] or self.definition["displayName"],
            input_schema={
                **_object_schema(inputs, required),
                **(
                    {"x-exampleQuestions": questions}
                    if (questions := self.definition.get("exampleQuestions"))
                    else {}
                ),
            },
            output_schema=_object_schema(
                {
                    "data": _object_schema(output, list(output)),
                    "readContext": {"type": "object"},
                    "warnings": {"type": "array"},
                    "error": {"type": "object"},
                    "requestId": {"type": "string"},
                },
                ["requestId"],
            ),
            annotations=types.ToolAnnotations(
                read_only_hint=True,
                destructive_hint=False,
                idempotent_hint=True,
                open_world_hint=False,
            ),
        )

    def parameters(self, arguments: Document, documents: dict[str, Document]) -> Document:
        params = {p["apiName"]: p for p in self.release["parameters"]}
        known = {"parameters"} if self.grouped_parameters else params.keys()
        if self.returns["array"]:
            known = known | _CONTROL_FIELDS
        unknown = arguments.keys() - known
        if self.grouped_parameters:
            arguments = arguments.get("parameters", {})
            if not isinstance(arguments, dict):
                raise DomainError("SCHEMA_INVALID", "parameters 必须是对象")
            unknown.update(arguments.keys() - params.keys())
        missing = {name for name, p in params.items() if p["required"] and name not in arguments}
        if unknown or missing:
            raise DomainError(
                "SCHEMA_INVALID",
                "函数参数或结果选项不符合工具定义",
                details=[
                    {"path": "/" + key, "message": "未知参数或缺少必填参数"}
                    for key in sorted(unknown | missing)
                ],
            )
        result = {}
        objects = {doc["apiName"]: doc for doc in documents.values() if doc["kind"] == "objectType"}
        for name, param in params.items():
            if name not in arguments:
                continue
            dtype = param["dataType"]
            try:
                value = _value(arguments[name], dtype, nullable=not param["required"])
                if dtype["base"] == "objectRef" and value is not None:
                    obj = objects[dtype["objectType"]]
                    pk = next(p for p in obj["properties"] if p["apiName"] == obj["primaryKey"])
                    if pk["dataType"]["base"] == "integer":
                        if len(value) > 17 or not re.fullmatch(r"0|-?[1-9][0-9]*", value):
                            raise ValueError("整数主键格式错误")
                        value = checked(int(value), shape(pk["dataType"]))
                    value = {"objectType": dtype["objectType"], "primaryKey": value}
            except (DomainError, ValueError, OverflowError) as exc:
                raise DomainError(
                    "SCHEMA_INVALID",
                    "参数类型不符合工具定义",
                    details=[{"path": "/" + name}],
                ) from exc
            result[name] = value
        return result


def function_tools(
    operations: Collection[str],
    scope: Document,
    documents: dict[str, Document],
) -> dict[str, FunctionTool]:
    names = set(consumer_tool_names(operations, scope))
    pins = scope.get("dedicatedFunctions", {})
    result = {}
    for doc in documents.values():
        name = doc["apiName"]
        if doc["kind"] == "functionSignature" and FUNCTION_TOOL_PREFIX + name in names:
            tool = FunctionTool(doc, exact_implementation(doc, pins[name]))
            result[tool.name] = tool
    return result


class FunctionToolPage:
    def __init__(self, tool: FunctionTool, arguments: Document, size: int) -> None:
        self.size = size
        self.fields = tool.fields
        columns = arguments.get("columns", list(self.fields))
        where = arguments.get("where", {})
        if (
            not isinstance(columns, list)
            or not columns
            or any(not isinstance(column, str) or column not in self.fields for column in columns)
            or len(set(columns)) != len(columns)
        ):
            raise DomainError("SCHEMA_INVALID", "columns 必须是互不重复的结果列")
        if not isinstance(where, dict) or where.keys() - self.fields.keys():
            raise DomainError("SCHEMA_INVALID", "where 只能筛选声明的结果列")
        self.columns = columns
        self.filters = {}
        for name, selection in where.items():
            field = self.fields[name]
            dtype = field["dataType"]
            alternatives = selection if isinstance(selection, list) else [selection]
            # An array cell can be matched as a whole, or by a list of candidate arrays.
            if (
                dtype["array"]
                and isinstance(selection, list)
                and not any(item is None or isinstance(item, list) for item in selection)
            ):
                alternatives = [selection]
            try:
                if not alternatives:
                    raise ValueError("筛选条件至少要有一个值")
                self.filters[name] = tuple(
                    _match_value(_value(raw, dtype, nullable=not field["required"]), dtype)
                    for raw in alternatives
                )
            except (DomainError, ValueError, OverflowError) as exc:
                raise DomainError(
                    "SCHEMA_INVALID",
                    "where 的值与列类型不符",
                    details=[{"path": "/where/" + name}],
                ) from exc

    def selected_indices(self, rows: list[Document]) -> list[int]:
        return [
            i
            for i, row in enumerate(rows)
            if all(
                _match_value(row[name], self.fields[name]["dataType"]) in choices
                for name, choices in self.filters.items()
            )
        ]

    def counts(self, rows: list[Document]) -> Document:
        counts: Document = {}
        for name, field in self.fields.items():
            labels = field.get("valueLabels")
            if not labels:
                continue
            declared = {comparison_key(code): code for code in labels}
            tally = dict.fromkeys(labels, 0)
            for row in rows:
                value = row[name]
                codes = set()
                for item in value if isinstance(value, list) else [value]:
                    if isinstance(item, dict):
                        item = item["primaryKey"]
                    if item is not None:
                        key = comparison_key(code_text(item))
                        codes.add(declared.get(key, key))
                for code in sorted(codes):
                    tally[code] = tally.get(code, 0) + 1
            counts[name] = tally
        return counts


def _decorate_row(
    reader: ObjectReader,
    row: Document,
    fields: dict[str, Document],
    titles: dict[tuple[str, str | int], Any],
) -> Document:
    result = dict(row)
    for name, value in row.items():
        if value is None or fields[name]["dataType"]["base"] != "objectRef":
            continue
        target, key = value["objectType"], value["primaryKey"]
        if (target, key) not in titles:
            view = reader.view(target)
            title_field = view.definition["titleProperty"]
            title = None
            if title_field in reader.selected_fields(view.definition, None):
                record = reader.row_for_key(view, key)
                title = record.get(title_field) if record else None
            titles[target, key] = title
        if titles[target, key] not in (None, ""):
            result[name] = {**value, "title": titles[target, key]}
    return result


def run_function_tool(
    service: OntologyService,
    ctx: AuthContext,
    db: sqlite3.Connection,
    principal: Principal,
    tool: FunctionTool,
    arguments: Document,
    documents: dict[str, Document],
) -> Document:
    name = tool.definition["apiName"]
    version = tool.release["implementationVersion"]
    version_hash = implementation_summary(name, tool.release)["digest"]
    cursor_scope = f"functionTool:{name}:"
    scope = cursor_scope + version_hash
    options = {k: v for k, v in arguments.items() if k != "cursor"}
    size = options.setdefault("pageSize", DEFAULT_PAGE_SIZE) if tool.returns["array"] else 0
    if tool.returns["array"] and (type(size) is not int or not 1 <= size <= MAX_PAGE_SIZE):
        raise DomainError("SCHEMA_INVALID", f"pageSize 必须在 1–{MAX_PAGE_SIZE} 之间")
    digest = fingerprint(options, metadata_aliases=False, preserve_text=True)
    cursor = arguments.get("cursor")
    cursor_row = None
    cursor_is_control = tool.returns["array"] or all(
        param["apiName"] != "cursor" for param in tool.release["parameters"]
    )
    if "cursor" in arguments and cursor_is_control:
        if not isinstance(cursor, str) or not cursor:
            raise DomainError("CURSOR_INVALID", "游标无效")
        cursor_row = find_cursor(db, token_hash(cursor))
        if (
            cursor_row is None
            or cursor_row["token_id"] != principal.token_id
            or not cursor_row["scope"].startswith(cursor_scope)
            or cursor_row["expires_at"] <= timestamp(service.clock)
        ):
            raise DomainError("CURSOR_INVALID", "游标无效、已过期或与身份/函数不符")
        if cursor_row["scope"] != scope:
            raise DomainError("CURSOR_STALE", "函数版本已变化，请重新读取第一页", 409)
        if cursor_row["filter_hash"] != digest:
            raise DomainError("CURSOR_INVALID", "游标与输入或结果选项不符")
    offset = cursor_row["offset"] if cursor_row else 0
    params = tool.parameters(arguments, documents)
    page = FunctionToolPage(tool, arguments, size) if tool.returns["array"] else None

    def before_evaluate(reader: ObjectReader) -> None:
        if cursor_row and cursor_row["snapshot_hash"] != reader.context["dependencyFingerprint"]:
            raise DomainError("CURSOR_STALE", "范围或数据已变化，请重新读取第一页", 409)

    def project(reader: ObjectReader, value: Document) -> Document:
        result = value["result"]
        projected = {key: value[key] for key in ("readContext", "implementation")}
        titles: dict[tuple[str, str | int], Any] = {}
        if page is None:
            projected["result"] = (
                _decorate_row(reader, result, tool.fields, titles) if tool.fields else result
            )
            if "rowSources" in value:
                projected["rowSources"] = value["rowSources"]
        else:
            rows = (
                result if tool.returns["base"] == "struct" else [{"value": item} for item in result]
            )
            filtered = page.selected_indices(rows)
            indices = filtered[offset : offset + page.size]
            projected.update(
                rows=[
                    _decorate_row(
                        reader,
                        {key: rows[i][key] for key in page.columns},
                        page.fields,
                        titles,
                    )
                    for i in indices
                ],
                total=len(filtered),
                counts=page.counts(rows),
                nextCursor=reader.next_cursor(scope, digest, offset + page.size, len(filtered)),
            )
            if "rowSources" in value:
                projected["rowSources"] = [value["rowSources"][i] for i in indices]
        return projected

    return service.run_function(
        ctx,
        name,
        {"implementationVersion": version, "parameters": params},
        before_evaluate=before_evaluate,
        project=project,
    )
