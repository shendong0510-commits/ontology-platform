"""链接只保存两端稳定编号和连接依据。校验时在同一张单内重取对象、属性和路径。"""

from dataclasses import dataclass
from typing import Never
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..access import api as access
from .mappings import base_type, column_identity
from .table_specs import occupied_tables
from .view import LINKS, end_taken, models, query_args


@dataclass(frozen=True)
class LinkMatch:
    """一个外键到一个主键。无物理列表示待补来源或经行动供数。"""

    side: str
    path: str
    column: Data | None
    table: Data | None
    target: Data | None
    target_table: Data | None
    base_type: str


def invalid(path: list[str], reason: str) -> Never:
    raise DomainError("invalid_input", fields=[field_error(path, reason)])


def source_table(obj: Data, column: Data | None) -> Data | None:
    """按列归属区分主表和扩展表，行动属性不映射到主表。"""
    if not column or column["kind"] != "column":
        return None
    source = obj["source"]
    tables: list[Data] = [source["main"], *(e["table"] for e in source["extensions"])]
    return next(t for t in tables if t["tableId"] == column["tableId"])


def key_property(obj: Data, prop: str | None, path: list[str]) -> Data:
    """属性编号必须属于该端对象，不能接受客户端声称的类型或列名。"""
    entry: Data | None = next((p for p in obj["properties"] if p["stableId"] == prop), None)
    if not entry or entry.get("baseType") not in {"integer", "string"}:
        invalid(
            path,
            "请先为对应对象选择文本或整数主键。"
            if not prop
            else "请选择对应对象的文本或整数属性。",
        )
    return entry


async def link_references(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, doc: Data
) -> dict[str, Data]:
    """包括重放在内，读不到任一端、选定的中间对象或路径时整条按不存在处理。"""
    source = doc["source"]
    ids = {doc["from"], doc["to"]}
    if source["kind"] == "via":
        ids.update(source[k] for k in ("objectType", "fromLink", "toLink"))
    refs = await models(conn, ctx, change, ids)
    if key := doc.get("attribution"):
        rule = await conn.scalar(
            text(LINKS + " SELECT body FROM attributions WHERE stable_id=:id AND model"),
            {**query_args(ctx, None, change), "id": UUID(key)},
        )
        if not rule:
            raise DomainError("not_found")
        refs[key] = rule
    if any(refs[doc[side]]["kind"] != "objectType" for side in ("from", "to")):
        raise DomainError("not_found")
    return refs


async def check_names(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, doc: Data, refs: dict[str, Data]
) -> None:
    """端名与起点的属性共用命名空间。修改时排除自身，冲突消息不回显占用者。"""
    ends = doc["ends"]
    if doc["from"] == doc["to"]:
        for key in ("name", "apiName"):
            name = ends["from"].get(key, "").strip().casefold()
            if name and name == ends["to"].get(key, "").strip().casefold():
                invalid(["ends", "to", key], "自己关联自己时，两端请使用不同名称。")
    for side, end in ends.items():
        name = end.get("apiName", "").lower()
        if not name:
            continue
        if any(name == p.get("apiName", "").lower() for p in refs[doc[side]]["properties"]):
            invalid(["ends", side, "apiName"], "端名与起点对象的属性重名，请换一个 API 名。")
        if await end_taken(conn, ctx, change, doc[side], name, UUID(doc["stableId"])):
            invalid(["ends", side, "apiName"], "该端名已被占用，请换一个 API 名。")


def check_weight(prop: Data) -> None:
    if (
        prop.get("baseType") not in {"integer", "decimal"}
        or not prop.get("aggregatable")
        or "fromProperty" in prop.get("unit", {})
        or prop.get("source", {}).get("nativeType", "").lower() in {"float", "double"}
    ):
        invalid(["attribution"], "请使用已开启统计、单位固定的精确数值属性分摊。")


def attribution_weight(doc: Data, refs: dict[str, Data]) -> str | None:
    """只解析链接在本版引用的分摊规则。均摊无权重列，按量分摊必须来自该中间类型。"""
    rule = refs.get(doc.get("attribution", ""), {})
    impl = rule.get("implementation", {})
    if (
        doc.get("cardinality") != "manyToMany"
        or rule.get("kind") != "function"
        or impl.get("kind") != "attribution"
        or not impl.get("version")
    ):
        invalid(["attribution"], "多对多链接需要已登记的分摊规则。")
    basis = rule.get("basis")
    if basis == "even":
        return None
    source = doc["source"]
    if source["kind"] == "via" and isinstance(basis, dict):
        for prop in refs.get(source["objectType"], {}).get("properties", []):
            if prop["stableId"] == basis.get("property"):
                check_weight(prop)
                return str(prop["stableId"])
    invalid(["attribution"], "请使用当前中间对象的权重属性，关联表只支持均摊。")


def matches(doc: Data, refs: dict[str, Data]) -> list[LinkMatch]:
    """外键始终写在 to 端。关联表、中间对象分别沿两条映射找目标主键。"""
    source = doc["source"]
    kind = source["kind"]
    if (kind == "fk") == (doc["cardinality"] == "manyToMany"):
        invalid(["cardinality"], "外键支持一对一或一对多。关联表和中间对象用于多对多。")
    if kind == "joinTable" and column_identity(source["fromColumn"]) == column_identity(
        source["toColumn"]
    ):
        invalid(["source", "toColumn"], "两端应选择关联表的不同列。")
    if kind == "via":
        if source["fromLink"] == source["toLink"]:
            invalid(["source", "toLink"], "请选择中间对象到另一端的不同链接。")
        if refs[source["objectType"]]["kind"] != "objectType":
            raise DomainError("not_found")

    if "attribution" in doc:
        attribution_weight(doc, refs)
    pairs = []
    for side in ("from",) if kind == "fk" else ("from", "to"):
        target = refs[doc[side]]
        pk = key_property(target, target.get("primaryKey"), [side])
        if kind == "joinTable":
            field = side + "Column"
            table, column = source["table"], source[field]
            if table["tableId"] != column["tableId"] or "sourceTimezone" in column:
                invalid(["source", field], "请选择当前关联表的键列。")
            actual = base_type({**column, "supported": True})
        else:
            if kind == "via":
                field = side + "Link"
                leg = refs[source[field]]
                if (
                    leg["kind"] != "linkType"
                    or leg["source"]["kind"] != "fk"
                    or leg["from"] != doc[side]
                    or leg["to"] != source["objectType"]
                    or leg["stableId"] == doc.get("stableId")
                ):
                    invalid(["source", field], "请选择由这一端的主键连到中间对象外键的链接。")
                owner, prop = refs[source["objectType"]], leg["source"]["property"]
            else:
                field = "property"
                owner, prop = refs[doc["to"]], source[field]
            fk = key_property(owner, prop, ["source", field])
            actual = fk["baseType"]
            column = fk.get("source")
            table = source_table(owner, column)
        if actual is None or actual != pk["baseType"]:
            labels = {"string": "文本", "integer": "整数"}
            invalid(
                ["source", field],
                f"所选键为{labels.get(actual or '', '不支持的类型')}，"
                f"对端主键为{labels[pk['baseType']]}，请改选同类型的键。",
            )
        primary = pk.get("source")
        pairs.append(
            LinkMatch(side, field, column, table, primary, source_table(target, primary), actual)
        )
    return pairs


async def link_findings(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, doc: Data
) -> list[Data]:
    """同单对象可能在链接保存后改了类型或移除了外键。重开时仍保留原选择。"""
    refs = await link_references(conn, ctx, change, doc)
    try:
        matches(doc, refs)
        await check_names(conn, ctx, change, doc, refs)
    except DomainError as error:
        if error.code != "invalid_input" or not error.fields:
            raise
        return [
            {"stableId": doc["stableId"], "severity": "blocking", **field.model_dump()}
            for field in error.fields
        ]
    return []


async def resolve_link(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, doc: Data
) -> list[LinkMatch]:
    """保存与只读抽样共用。按单内项的归属域核编辑权，另外核对两端模型读取权。"""
    access.require(ctx, access.Operation.EDIT, access.ResourceRef(UUID(doc["domainId"])))
    refs = await link_references(conn, ctx, change, doc)
    source = doc["source"]
    current = UUID(doc["stableId"]) if doc.get("stableId") else None
    if current and "ends" not in doc:
        prior = (await models(conn, ctx, change, {str(current)}))[str(current)]
        if prior["kind"] != "linkType" or prior["domainId"] != doc["domainId"]:
            raise DomainError("not_found")
    pairs = matches(doc, refs)
    if source["kind"] == "joinTable":
        if await occupied_tables(conn, change, current, [UUID(source["table"]["tableId"])]):
            invalid(["source", "table"], "表已被使用，请选择未占用的关联表。")
    elif source["kind"] == "fk":
        exists = await conn.scalar(
            text(
                LINKS
                + """
                SELECT EXISTS (SELECT FROM links
                    WHERE stable_id IS DISTINCT FROM CAST(:item AS uuid)
                      AND body#>>'{source,property}'=:prop)
            """
            ),
            {**query_args(ctx, None, change), "item": current, "prop": source["property"]},
        )
        if exists:
            invalid(["source", "property"], "外键已用于其他链接，请改选属性。")
    if "ends" in doc:
        await check_names(conn, ctx, change, doc, refs)
    return pairs
