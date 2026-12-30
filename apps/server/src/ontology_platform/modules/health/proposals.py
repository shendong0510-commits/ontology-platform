"""建模从数据目录取结构和样本计数。已发布列的标题样例只经授权查询取得。"""

from uuid import UUID

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor
from ..access import api as access
from ..data import api as data
from ..ontology import api as ontology
from ..query import api as query


def _selected(draft: Data, field: str) -> Data | None:
    props = draft.get("properties", [])
    index = draft.get("propertyRefs", {}).get(field)
    if index is not None and 0 <= index < len(props):
        return dict(props[index])
    return next((p for p in props if p.get("stableId") and p["stableId"] == draft.get(field)), None)


async def preview_title(reader: query.ObjectReader, ctx: RequestContext, draft: Data) -> Data:
    """只有绑定同一已发布列时才给值。草稿的敏感标记和厂范围只能收紧权限。"""
    access.web_only(ctx)
    domain = UUID(draft["domainId"])
    access.require(ctx, access.Operation.EDIT, access.ResourceRef(domain))
    title = _selected(draft, "title")
    empty: Data = {"titles": []}
    if not title or "stableId" not in draft or title.get("source", {}).get("kind") != "column":
        return empty
    read = await reader.open_read(ctx, {})
    published = read.graph.documents.get(draft["stableId"])
    if not published or published["kind"] != "objectType" or published["domainId"] != str(domain):
        return empty
    visible = query.view(ctx, read, published["apiName"])
    prop = visible.by_id.get(title.get("stableId", ""))
    if not prop or prop["source"] != title["source"] or prop["apiName"] not in visible.visible:
        return empty
    if not ctx.is_admin:
        if title.get("sensitive"):
            return empty
        if draft.get("dataScope") == "plant":
            plant = _selected(draft, "plantPropertyId")
            if (
                not plant
                or visible.doc["dataScope"] != "plant"
                or not visible.plant
                or plant.get("stableId") != visible.plant["stableId"]
                or plant.get("source") != visible.plant["source"]
            ):
                return empty
    result = await reader.query(
        ctx,
        {
            "ontology": reader.ontology_id,
            "dataSnapshot": str(read.id),
            "objectSet": {"objectType": visible.name},
            "select": [prop["apiName"]],
            "pageSize": 5,
        },
        source="sample",
    )
    values = [row["properties"][prop["apiName"]] for row in result["items"]]
    return {
        "titles": [str(v) for v in values if v is not None],
        "receipt": result["receipt"],
        "release": read.release,
        "dataSnapshot": str(read.id),
    }


async def _detail(
    catalog: data.Catalog,
    ctx: RequestContext,
    domain: UUID,
    table: UUID,
    revision: int,
    *,
    unused: bool = False,
) -> Data:
    access.require(ctx, access.Operation.EDIT, access.ResourceRef(domain))
    detail = await data.table_info(catalog, ctx, table, domain)
    current = detail["table"]
    if (
        current["revision"] != revision
        or current["status"] != "listed"
        or current["identity"] != "confirmed"
    ):
        raise DomainError("state_conflict", "来源已变化或身份待确认，请重新选择表。")
    if unused and current["inUse"]:
        uses = await catalog.mappings(ctx, domain, table)
        names = "、".join(item["name"] for item in uses["items"])
        reason = f"该表已由“{names}”使用。" if names else "该表已被其他分组使用。"
        raise DomainError("state_conflict", reason + "请选择未使用的表。")
    return detail


async def propose_from_table(
    catalog: data.Catalog,
    ctx: RequestContext,
    domain: UUID,
    table: UUID,
    revision: int,
) -> Data:
    detail = await _detail(catalog, ctx, domain, table, revision, unused=True)
    profile = None
    if detail["table"].get("snapshotId") is not None:
        # table_profile 自行固定主分支、核对结构和版本。这里不再查询一次快照。
        profile = await data.table_profile(catalog, ctx, table, revision, domain)
    return ontology.propose_object_type(domain, detail, profile)


def _key(detail: Data, ref: Data) -> str:
    """请求只用于选列。用于查询的标识必须与服务端结构相符。"""
    for col in detail["columns"]:
        if ontology.column_binding(detail["table"]["id"], col) == ref:
            kind = ontology.base_type(col)
            if kind in ("string", "integer"):
                return kind
            break
    raise DomainError("invalid_input", "请选择当前表中可用的文本或整数键。")


async def extension_candidates(
    catalog: data.Catalog,
    ctx: RequestContext,
    keys: CursorKeys,
    domain: UUID,
    main: Data,
    revision: int,
    q: str | None,
    size: int | None,
    cursor: str | None,
) -> Data:
    """按目录页筛选可用结构。匹配统计只在选择扩展键后发起。"""
    table = UUID(main["tableId"])
    current = await _detail(catalog, ctx, domain, table, revision)
    kind = _key(current, main)
    binding = Cursor(
        ctx,
        keys,
        {
            "list": "modeling.extensions",
            "domain": str(domain),
            "main": main,
            "revision": revision,
            "q": q,
        },
    )
    after = (await binding.read(cursor))[0] if cursor else None
    page = await data.list_compatible_tables(
        catalog,
        ctx,
        keys,
        domain=domain,
        connection=UUID(current["table"]["connectionId"]),
        exclude_table=table,
        native_types=("string",) if kind == "string" else ("int", "long"),
        q=q,
        cursor=after,
        page_size_hint=size or 10,
    )
    result: Data = {"items": page["items"]}
    if "next" in page:
        result["next"] = binding.issue([page["next"]])
    return result


async def preview_match(
    catalog: data.Catalog,
    ctx: RequestContext,
    domain: UUID,
    main: Data,
    revision: int,
    extension: Data,
    extension_revision: int,
) -> Data:
    table, ext = UUID(main["tableId"]), UUID(extension["tableId"])
    left = await _detail(catalog, ctx, domain, table, revision)
    right = await _detail(catalog, ctx, domain, ext, extension_revision)
    if table == ext or left["table"]["connectionId"] != right["table"]["connectionId"]:
        raise DomainError("invalid_input", "请从同一连接下选择另一张表。")
    if _key(left, main) != _key(right, extension):
        raise DomainError("invalid_input", "扩展键与主键须为相同的平台类型。")
    target = left["table"].get("snapshotId")
    source = right["table"].get("snapshotId")
    if not source or not target:
        raise DomainError("state_conflict", "表还没有可用的快照，待核验。")
    check = data.MatchCheck(
        data.ColumnRef(extension.get("fieldId"), extension["name"]),
        data.TableAt(table, int(target), data.ColumnRef(main.get("fieldId"), main["name"])),
    )
    counts = (await data.scan(catalog, ctx, ext, int(source), [check], domain))[check]
    problems = counts.problems
    valid = counts.denominator - problems["null"] - problems["blank"]
    return {
        "mainSnapshotId": target,
        "extensionSnapshotId": source,
        "rows": counts.denominator,
        "nulls": problems["null"],
        "blanks": problems["blank"],
        "valid": valid,
        "matched": valid - problems["unmatched"],
        "unmatched": problems["unmatched"],
        "duplicate": problems["duplicate"],
    }
