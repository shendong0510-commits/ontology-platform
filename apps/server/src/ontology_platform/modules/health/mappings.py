"""在当前目录校验映射。重开时保留旧引用，改名只在用户确认保存后按字段 ID 更新。"""

from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology


def _timezone(value: str) -> bool:
    try:
        ZoneInfo(value)
    except ValueError, OSError, ZoneInfoNotFoundError:
        return False
    return True


async def mapping_findings(
    catalog: data.Catalog,
    ctx: RequestContext,
    doc: Data,
    *,
    saving: bool = False,
) -> list[Data]:
    source = doc.get("source", {})
    if source.get("kind") != "table":
        return []
    issues = []
    errors = []
    domain = UUID(doc["domainId"])
    columns: dict[str, dict[str | int, Data]] = {}
    timezones: dict[str, str | None] = {}

    def issue(
        path: list[str | int],
        reason: str,
        entry: Data,
        *,
        warning: bool = False,
        incomplete: bool = False,
    ) -> None:
        error = field_error(path, reason)
        if not warning and not incomplete:
            errors.append(error)
        issues.append(
            {
                "stableId": entry["stableId"],
                "pointer": error.pointer,
                "reason": reason,
                "severity": "warning" if warning else "blocking",
            }
        )

    refs: list[tuple[Data, list[str | int]]] = [(source["main"], ["source", "main"])]
    refs.extend(
        (ext["table"], ["source", "extensions", i, "table"])
        for i, ext in enumerate(source["extensions"])
    )
    connection = None
    for ref, path in refs:
        table_id = ref["tableId"]
        try:
            detail = await data.table_info(catalog, ctx, UUID(table_id), domain)
        except DomainError as exc:
            if exc.code != "not_found":
                raise
            issue(path, "来源已停用或不可用，请检查连接或重新选表。", doc)
            continue
        table = detail["table"]
        if (
            table["status"] != "listed"
            or table["identity"] != "confirmed"
            or table.get("tableUuid") != ref.get("tableUuid")
        ):
            issue(path, "来源表已更换、消失或身份待确认，请重新核对。", doc)
            continue
        if connection is not None and connection != table["connectionId"]:
            issue(path, "主表和扩展表须来自同一连接。", doc)
            continue
        connection = table["connectionId"]
        if ref["namespace"] != table["namespace"] or ref["name"] != table["name"]:
            issue(path, "表名与登记身份不符，请重新选表。", doc)
            continue
        if saving:
            ref["schemaId"] = table["schemaId"]
        columns[table_id] = {ontology.column_identity(c): c for c in detail["columns"]}
        timezones[table_id] = detail.get("sourceTimezone") or detail.get("connectionTimezone")

    def check(ref: Data, kind: str | None, path: list[str | int], entry: Data) -> None:
        table_id = ref["tableId"]
        if table_id not in columns:
            return
        column = columns[table_id].get(ontology.column_identity(ref))
        if column is None:
            issue(path, "原列已删除或重建，请重新选择来源列。", entry)
        elif (
            not column["supported"]
            or kind is None
            or ontology.base_type(column) != kind
            or ref["nativeType"] != column["nativeType"]
        ):
            issue(
                path, f"原生类型为 {column['nativeType']}，与映射不符或不支持，请重新选列。", entry
            )
        else:
            if ref["name"] != column["name"]:
                issue(
                    path,
                    f"字段标识未变，列已改名为“{column['name']}”。保存时更新列名。",
                    entry,
                    warning=True,
                )
                if saving:
                    ref["name"] = column["name"]
            zone = ref.get("sourceTimezone")
            if zone is not None and (column["nativeType"] != "timestamp" or not _timezone(zone)):
                issue([*path, "sourceTimezone"], "仅无时区的时间列可设置有效的源端时区。", entry)
            elif column["nativeType"] == "timestamp" and not zone and not timezones[table_id]:
                issue(
                    [*path, "sourceTimezone"],
                    "请为此时间列、表或连接指定源端时区。",
                    entry,
                    incomplete=True,
                )

    for i, ext in enumerate(source["extensions"]):
        check(ext["key"], ext["baseType"], ["source", "extensions", i, "key"], doc)
    for i, prop in enumerate(doc["properties"]):
        if prop.get("source", {}).get("kind") == "column":
            check(prop["source"], prop.get("baseType"), ["properties", i, "source"], prop)
    if saving and errors:
        raise DomainError("invalid_input", fields=errors)
    return issues


def source_check(catalog: data.Catalog) -> ontology.SourceCheck:
    async def validate(ctx: RequestContext, doc: Data, pairs: list[ontology.LinkMatch]) -> None:
        if pairs:
            await link_tables(catalog, ctx, doc, pairs, saving=True)
        else:
            await mapping_findings(catalog, ctx, doc, saving=True)

    return validate


async def link_tables(
    catalog: data.Catalog,
    ctx: RequestContext,
    doc: Data,
    pairs: list[ontology.LinkMatch],
    *,
    saving: bool = False,
) -> dict[str, Data]:
    """核对映射时保存的表身份和字段身份。同一张表的结构只读取一次。"""
    domain = UUID(doc["domainId"])
    tables: dict[str, Data] = {}
    columns: dict[str, dict[str | int, Data]] = {}
    for pair in pairs:
        for ref, col, path in (
            (pair.table, pair.column, ["source", pair.path]),
            (pair.target_table, pair.target, [pair.side]),
        ):
            if not ref or not col:
                continue
            table_id = ref["tableId"]
            if table_id not in tables:
                detail = await data.table_info(catalog, ctx, UUID(table_id), domain)
                tables[table_id] = detail["table"]
                columns[table_id] = {ontology.column_identity(c): c for c in detail["columns"]}
            table = tables[table_id]
            if (
                table["status"] != "listed"
                or table["identity"] != "confirmed"
                or any(ref.get(k) != table.get(k) for k in ("tableUuid", "name", "namespace"))
            ):
                raise DomainError(
                    "invalid_input", fields=[field_error(path, "表的身份已变化，请重新核对来源。")]
                )
            actual = columns[table_id].get(ontology.column_identity(col))
            if (
                not actual
                or actual["nativeType"] != col["nativeType"]
                or ontology.base_type(actual) != pair.base_type
            ):
                raise DomainError(
                    "invalid_input",
                    fields=[field_error(path, "键列已变化，请核对字段和原生类型。")],
                )
            if saving and ref is doc["source"].get("table"):
                ref["schemaId"] = table["schemaId"]
                col["name"] = actual["name"]
    return tables
