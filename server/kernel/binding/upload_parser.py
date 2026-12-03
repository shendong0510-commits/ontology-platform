"""按行列上限读取上传文件并转换成平台标量。"""

import csv
import re
import unicodedata
from collections.abc import Iterable
from datetime import UTC, date, datetime
from decimal import InvalidOperation
from io import BytesIO, StringIO
from pathlib import PurePath
from typing import Any
from zipfile import ZipFile

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_SAFE_INTEGER
from server.kernel.storage.read_limits import MAX_UPLOAD_ROWS
from server.kernel.storage.values import BASES, typed_value

MAX_UPLOAD_BYTES = 1_048_576
MAX_UPLOAD_COLUMNS = 200
MAX_UPLOAD_CELLS = 200_000
MAX_WORKBOOK_EXPANDED = 8 * 1024 * 1024
MAX_FIELD_LENGTH = 32_767
INTEGER = re.compile(r"-?(?:0|[1-9][0-9]*)\Z", re.ASCII)
NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?\Z", re.ASCII)
DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")
INSTANT = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?"
    r"(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z"
)


def _limit(message: str) -> DomainError:
    return DomainError("ASSET_UPLOAD_LIMIT", message, 413)


def _records(lines: Iterable[list[str]], *, sparse: bool) -> tuple[list[str], list[list[str]]]:
    records = iter(lines)
    header = next(records, [])
    if not header:
        raise DomainError("ASSET_FILE_INVALID", "第一行需要填写列名")
    if len(header) > MAX_UPLOAD_COLUMNS:
        raise _limit(f"最多导入 {MAX_UPLOAD_COLUMNS} 列")
    header_bytes = sum(len(name.encode("utf-8")) for name in header)
    logical_bytes = header_bytes
    rows: list[list[str]] = []
    for number, record in enumerate(records, 1):
        if number > MAX_UPLOAD_ROWS or number * len(header) > MAX_UPLOAD_CELLS:
            raise _limit(f"最多导入 {MAX_UPLOAD_ROWS} 行、{MAX_UPLOAD_CELLS} 个数据单元格")
        if not record and not sparse:
            continue  # A blank physical CSV line is not a record with an empty first field.
        if sparse and len(record) < len(header):
            record.extend([""] * (len(header) - len(record)))
        if len(record) != len(header):
            raise DomainError("ASSET_FILE_INVALID", f"第 {number + 1} 条记录的列数与表头不同")
        if any(len(value) > MAX_FIELD_LENGTH for value in record):
            raise _limit(f"单元格最多 {MAX_FIELD_LENGTH} 个字符")
        # XLSX can reuse one shared string in thousands of cells.
        logical_bytes += header_bytes + sum(len(value.encode("utf-8")) for value in record)
        if logical_bytes > MAX_WORKBOOK_EXPANDED:
            raise _limit("按行展开的列名和值合计最多 8 MiB")
        rows.append(record)
    return header, rows


def _csv(content: bytes) -> tuple[list[str], list[list[str]]]:
    try:
        data = content.decode("utf-8-sig")
        if "\0" in data:
            raise DomainError("ASSET_FILE_INVALID", "CSV 含空字节，请另存为 UTF-8 CSV")
        return _records(csv.reader(StringIO(data, newline=""), strict=True), sparse=False)
    except (csv.Error, UnicodeError) as exc:
        raise DomainError("ASSET_FILE_INVALID", "请检查 CSV 引号、字段长度和 UTF-8 编码") from exc


def _excel_text(cell: Any) -> str:
    value = cell.value
    if cell.data_type in {"f", "e"}:
        raise DomainError("ASSET_FILE_INVALID", f"{cell.coordinate} 含公式或错误，请先粘贴为值")
    if value is None:
        return ""
    if isinstance(value, datetime):
        from openpyxl.styles.numbers import is_datetime  # type: ignore[import-untyped]

        if (
            is_datetime(cell.number_format.lower()) == "date"
            and value.time() == datetime.min.time()
        ):
            return value.date().isoformat()
        # Excel has no timezone. Make this convention explicit in preview documentation.
        return value.replace(tzinfo=UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    return str(value)


def _xlsx(content: bytes, sheet: str | None) -> tuple[list[str], list[list[str]], str]:
    try:
        from openpyxl import DEFUSEDXML, load_workbook  # type: ignore[import-untyped]
    except ImportError as exc:
        raise DomainError(
            "XLSX_READER_UNAVAILABLE", "请先同步项目锁定的 Excel 读取依赖", 503
        ) from exc
    if not DEFUSEDXML:
        raise DomainError("XLSX_READER_UNAVAILABLE", "Excel 读取需要启用 defusedxml", 503)
    try:
        with ZipFile(BytesIO(content)) as package:
            members = package.infolist()
            if len(members) > 256 or sum(m.file_size for m in members) > MAX_WORKBOOK_EXPANDED:
                raise _limit("工作簿解压后最多 8 MiB，最多 256 个内部文件")
        workbook = load_workbook(
            BytesIO(content), read_only=True, data_only=False, keep_links=False
        )
        try:
            worksheets = workbook.worksheets
            selected = next((s for s in worksheets if sheet is None or s.title == sheet), None)
            if selected is None:
                raise DomainError("ASSET_SHEET_NOT_FOUND", "找不到指定工作表，请核对工作表名称")
            # Workbook-provided dimensions can be stale. Inspect every physical row.
            selected.reset_dimensions()

            def records() -> Iterable[list[str]]:
                for cells in selected.rows:
                    if len(cells) > MAX_UPLOAD_COLUMNS:
                        raise _limit(f"最多导入 {MAX_UPLOAD_COLUMNS} 列")
                    yield [_excel_text(cell) for cell in cells]

            header, rows = _records(records(), sparse=True)
            return header, rows, selected.title
        finally:
            workbook.close()
    except DomainError:
        raise
    except Exception as exc:
        # Malformed archives/XML can fail in several reader internals.
        raise DomainError(
            "ASSET_FILE_INVALID", "无法读取 XLSX，请检查工作簿是否完整、是否加密"
        ) from exc


def _convert(value: str, base: str) -> Any:
    match base:
        case "string":
            return value
        case "boolean" if value.lower() in {"true", "false"}:
            return value.lower() == "true"
        case "integer" if INTEGER.fullmatch(value) and len(value) <= 17:
            converted = int(value)
            if abs(converted) <= MAX_SAFE_INTEGER:
                return converted
        case "decimal" | "double" if NUMBER.fullmatch(value):
            number = float(value) if base == "double" else value
            typed_value(number, {"base": base, "array": False})
            return number
        case "date" if DATE.fullmatch(value):
            return date.fromisoformat(value).isoformat()
        case "timestamp" if INSTANT.fullmatch(value):
            instant = datetime.fromisoformat(value).astimezone(UTC)
            return instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    raise ValueError("类型不匹配")


def _infer(value: str) -> str:
    if value.lower() in {"true", "false"}:
        return "boolean"
    if INTEGER.fullmatch(value):
        return "integer" if len(value) <= 17 and abs(int(value)) <= MAX_SAFE_INTEGER else "string"
    if NUMBER.fullmatch(value):
        base = "decimal"
    elif DATE.fullmatch(value):
        base = "date"
    elif INSTANT.fullmatch(value):
        base = "timestamp"
    else:
        return "string"
    try:
        _convert(value, base)
    except (ValueError, OverflowError, InvalidOperation):
        return "string"
    return base


def _infer_column(values: list[str]) -> str:
    kinds = {_infer(value) for value in values if value}
    if kinds == {"integer", "decimal"}:
        return "decimal"
    return kinds.pop() if len(kinds) == 1 else "string"


def parse_upload(
    filename: str,
    content: bytes,
    sheet: str | None = None,
    *,
    column_types: dict[str, str] | None = None,
    exclude_columns: list[str] | None = None,
) -> dict[str, Any]:
    if len(content) > MAX_UPLOAD_BYTES:
        raise _limit("文件最多 1 MiB")
    extension = PurePath(filename).suffix.lower()
    if extension == ".csv":
        if sheet is not None:
            raise DomainError("ASSET_FILE_INVALID", "只有 XLSX 可以选择工作表")
        header, data = _csv(content)
    elif extension == ".xlsx":
        header, data, sheet = _xlsx(content, sheet)
    else:
        raise DomainError("ASSET_FORMAT_UNSUPPORTED", "支持 UTF-8 CSV 和 XLSX 工作簿", 415)

    names = [unicodedata.normalize("NFKC", title).strip() for title in header]
    if any(not name or len(name) > 200 or not name.isprintable() for name in names) or len(
        set(names)
    ) != len(names):
        raise DomainError("ASSET_FILE_INVALID", "列名须唯一、可打印，长度为 1 至 200 个字符")
    overrides = column_types or {}
    excluded = set(exclude_columns or ())
    if (
        (overrides.keys() | excluded) - set(names)
        or overrides.keys() & excluded
        or set(overrides.values()) - BASES
        or len(excluded) == len(names)
        or len(excluded) != len(exclude_columns or ())
    ):
        raise DomainError("ASSET_COLUMN_SELECTION_INVALID", "请核对保留列与类型，至少保留一列")
    columns = []
    rows: list[dict[str, Any]] = [{} for _ in data]
    nulls: dict[str, int] = {}
    keys = []
    normalization_changed = False
    for index, name in enumerate(names):
        if name in excluded:
            continue
        values = [row[index] for row in data]
        base = overrides[name] if name in overrides else _infer_column(values)
        dtype = {"base": base, "array": False}
        # Neither CSV nor Excel declares a NOT NULL constraint.
        columns.append({"name": name, "dataType": dtype, "nullable": True})
        nulls[name] = values.count("")
        distinct = set()
        for row_number, value in enumerate(values):
            try:
                parsed = _convert(value, base) if value else None
                if base == "string" and parsed is not None:
                    normalized = unicodedata.normalize("NFC", parsed)
                    normalization_changed |= normalized != parsed
                    parsed = normalized
                rows[row_number][name] = parsed
                if not nulls[name]:
                    distinct.add(typed_value(parsed, dtype))
            except (ValueError, OverflowError, InvalidOperation) as exc:
                raise DomainError(
                    "ASSET_COLUMN_VALUE_INVALID",
                    f"第 {row_number + 2} 条记录的 {name} 列无法转成 {base}",
                    details=[{"row": row_number + 2, "column": name, "base": base}],
                ) from exc
        if values and len(distinct) == len(values):
            keys.append(name)
    return {
        "columns": columns,
        "rows": rows,
        "nullCounts": nulls,
        "candidateKeys": keys,
        "sourceHeaders": {
            name: title for name, title in zip(names, header, strict=True) if name not in excluded
        },
        "sheet": sheet,
        "normalizationChanged": normalization_changed,
    }
