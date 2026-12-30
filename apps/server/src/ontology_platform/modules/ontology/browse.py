"""对象、链接和复用项共用的授权搜索、标签分组及分页投影。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from .functions import function_summary
from .view import LINKS, query_args


def manual(doc: Data) -> Data:
    """业务说明只取白名单字段，排除技术名、键、来源和属性配置。"""
    fields = (
        "stableId",
        "domainId",
        "kind",
        "name",
        "aliases",
        "description",
        "grain",
        "icon",
        "colorHue",
        "status",
        "labels",
    )
    if doc["kind"] == "linkType":
        return {
            **{k: doc[k] for k in (*fields, "from", "to", "cardinality") if k in doc},
            "ends": {
                side: {k: v for k, v in end.items() if k in ("name", "sentence")}
                for side, end in doc["ends"].items()
            },
        }
    if doc["kind"] == "actionType":
        return {key: doc[key] for key in fields if key in doc} | {
            "parameterLabels": [p["name"] for p in doc["parameters"].values()],
            "conditionMessages": [c["message"] for c in doc["conditions"]],
            "submitRoles": doc["submitRoles"],
        }
    if doc["kind"] in {"function", "query"}:
        return {key: doc[key] for key in fields if key in doc} | function_summary(doc, False)
    if "properties" not in doc:
        return {key: doc[key] for key in fields if key in doc}
    return {
        **{key: doc[key] for key in fields if key in doc},
        "properties": [
            {k: p[k] for k in ("name", "description", "status") if k in p}
            for p in doc["properties"]
        ],
    }


def link_summary(row: Data) -> Data:
    """两端各自给出从这里出发能看到多少个对方，不把数量上限说成必然存在。"""
    doc = row["body"] if row["model"] else manual(row["body"])
    card = doc["cardinality"]
    result = {
        "id": doc["stableId"],
        "name": doc.get("name", ""),
        **{k: doc[k] for k in ("domainId", "status", "from", "to", "cardinality", "ends")},
        **row["endpoint_marks"],
        "fromName": row["from_name"] or "",
        "toName": row["to_name"] or "",
        "fromLimit": "one" if card == "oneToOne" else "many",
        "toLimit": "many" if card == "manyToMany" else "one",
    }
    if "labels" in doc:
        result["labels"] = doc["labels"]
    if row["model"]:
        result.update(
            sourceKind=doc["source"]["kind"],
            apiName=doc.get("apiName", ""),
            fromApiName=row["from_api"] or "",
            toApiName=row["to_api"] or "",
        )
    if row["revision"] is not None:
        result["revision"] = row["revision"]
    return result


def hit(doc: Data, model: bool, revision: int | None) -> Data:
    """只返回定位和辨别同名项所需字段，按模型权限补充技术标识。"""
    item: Data = {
        "id": doc["stableId"],
        "kind": doc["kind"],
        "domainId": doc["domainId"],
        "name": doc.get("name", ""),
        "status": doc["status"],
        "model": model,
    }
    for key in ("grain", "labels", "icon", "colorHue", *(("apiName", "baseType") if model else ())):
        if key in doc:
            item[key] = doc[key]
    if revision is not None:
        item["revision"] = revision
    if doc["kind"] == "actionType":
        item.update(
            objectType=doc["objectType"],
            parameterCount=len(doc["parameters"]),
            conditionCount=len(doc["conditions"]),
        )
    if doc["kind"] in {"function", "query"}:
        item.update(function_summary(doc, model))
    return item


# 只从已裁剪的链接取两端。搜索按命中类别排序，浏览按主标签分组后优先重点项。
_CATALOG = (
    LINKS
    + """
    , catalog AS (
        SELECT stable_id,domain_id,body,revision,model,prominent,kind,
               NULL AS from_name,NULL AS to_name,NULL AS from_api,NULL AS to_api,
               NULL::jsonb AS endpoint_marks
          FROM visible WHERE kind IN ('objectType','interface','sharedProperty','valueType')
        UNION ALL
        SELECT stable_id,domain_id,body,revision,model,prominent,body->>'kind',NULL,NULL,NULL,NULL,NULL
          FROM functions WHERE revision IS NULL OR model
        UNION ALL
        SELECT stable_id,domain_id,body,revision,model,prominent,'actionType',object_name,NULL,NULL,NULL,NULL
          FROM actions WHERE revision IS NULL OR model
        UNION ALL
        SELECT stable_id,domain_id,body,revision,model,prominent,'linkType',
               from_name,to_name,from_api,to_api,endpoint_marks FROM links
    )
"""
)

_VISIBLE = """
    (CAST(:domain AS uuid) IS NULL OR domain_id=:domain)
    AND (body->>'visibility' IS DISTINCT FROM 'hidden' OR :q<>'' OR revision IS NOT NULL)
"""

_COUNTS = _CATALOG + "SELECT kind,count(*) FROM catalog WHERE " + _VISIBLE + " GROUP BY kind"


async def resource_counts(
    conn: AsyncConnection, ctx: RequestContext, change: UUID | None, domain: UUID | None
) -> Data:
    """侧栏沿用未搜索时各资源列表的可见范围，先裁剪链接两端再限制所属分组。"""
    if domain is not None:
        access.require(ctx, access.Operation.READ_MANUAL, access.ResourceRef(domain))
    rows = await conn.execute(
        text(_COUNTS), {**query_args(ctx, None, change), "domain": domain, "q": ""}
    )
    return {"counts": {kind: count for kind, count in rows}}


_BROWSE = (
    _CATALOG
    + """
    , ranked AS (
        SELECT *,coalesce(body#>>'{labels,primary}','') AS grouping,
            CASE WHEN :q='' THEN 0
                 WHEN model AND lower(body->>'apiName')=lower(:q) THEN 4
                 WHEN starts_with(lower(body->>'name'),lower(:q)) THEN 3
                 WHEN EXISTS (SELECT FROM jsonb_array_elements_text(body->'aliases') a
                               WHERE strpos(lower(a),lower(:q))>0) THEN 2
                 WHEN strpos(lower(concat_ws(' ',body->>'name',from_name,to_name,
                       body#>>'{ends,from,name}',body#>>'{ends,to,name}',
                       CASE WHEN model THEN concat_ws(' ',body->>'apiName',
                         body#>>'{ends,from,apiName}',body#>>'{ends,to,apiName}') END)),lower(:q))>0
                      THEN 1 ELSE -1 END AS rank
        FROM catalog
        WHERE """
    + _VISIBLE
    + """
          AND (CAST(:kind AS text) IS NULL OR kind=:kind)
          AND (CAST(:object AS text) IS NULL OR :object IN (body->>'from',body->>'to',body->>'objectType')
               OR (kind='actionType' AND EXISTS (SELECT FROM jsonb_each(body->'parameters') p
                   WHERE p.value#>>'{object,objectType}'=:object)))
          AND (CAST(:status AS text) IS NULL OR body->>'status'=:status)
          AND (CAST(:label AS text) IS NULL OR coalesce(body#>>'{labels,primary}','')=:label
               OR body#>'{labels,others}' ? :label)
    )
    SELECT stable_id,body - 'properties' - 'implements' - 'oneOf' AS body,
           revision,model,from_name,to_name,from_api,to_api,endpoint_marks,rank,grouping,prominent
    FROM ranked WHERE rank>=0 AND (CAST(:last AS uuid) IS NULL OR
        (rank,grouping,prominent,stable_id)<(:rank,:grouping,:prominent,:last))
    ORDER BY rank DESC,grouping DESC,prominent DESC,stable_id DESC LIMIT :limit
"""
)


async def browse(
    conn: AsyncConnection,
    ctx: RequestContext,
    keys: CursorKeys,
    change: UUID | None,
    meta: Data,
    domain: UUID | None,
    q: str,
    size: int | None,
    cursor: str | None,
    kind: str | None,
    object_type: UUID | None = None,
    label: str | None = None,
    status: str | None = None,
    *,
    search: bool = False,
) -> Data:
    """摘要分页。筛选仅限制当前项归属域，不能误删跨域链接的可见另一端。"""
    if "\x00" in q or (label and "\x00" in label):
        raise DomainError("invalid_input")
    if domain is not None:
        access.require(ctx, access.Operation.READ_MANUAL, access.ResourceRef(domain))
    if object_type is not None and kind not in {"linkType", "function", "query", "actionType"}:
        raise DomainError("invalid_input", "按对象查看时请选择链接、函数、查询或行动。")
    filters = {
        "list": "search" if search else "definitions",
        "kind": kind,
        "domain": str(domain),
        "object": str(object_type),
        "q": q,
        "label": label,
        "status": status,
        **meta,
    }
    binding = Cursor(ctx, keys, filters)
    rank, grouping, prominent, last = await binding.read(cursor) if cursor else (None,) * 4
    limit = page_size(size)
    rows = await conn.execute(
        text(_BROWSE),
        {
            **query_args(ctx, None, change),
            **filters,
            "domain": domain,
            "object": str(object_type) if object_type else None,
            "limit": limit + 1,
            "last": UUID(last) if last else None,
            "rank": rank,
            "grouping": grouping,
            "prominent": prominent,
        },
    )
    items: list[Data] = []
    summary = search or kind not in ("objectType", "linkType")
    for row in rows.mappings():
        if summary:
            item = hit(row["body"], row["model"], row["revision"])
            if item["kind"] == "actionType":
                item["objectTypeName"] = row["from_name"] or ""
        elif kind == "linkType":
            item = link_summary(dict(row))
        else:
            item = hit(row["body"], row["model"], row["revision"])
            del item["kind"], item["model"]
            if row["model"]:
                source = row["body"].get("source")
                item["hasSource"] = source is not None
                if source and source.get("kind") == "table" and source.get("main", {}).get("name"):
                    item["sourceName"] = source["main"]["name"]
        if (summary or kind == "objectType") and row["body"].get("description"):
            item["description"] = row["body"]["description"]
        items.append(item)
        if len(items) == limit:
            position = [row["rank"], row["grouping"], row["prominent"], item["id"]]
    result: Data = {**meta, "items": items[:limit]}
    if len(items) > limit:
        result["next"] = binding.issue(position)
    if summary or kind == "linkType":
        result["kind"] = "definitions" if summary else "linkType"
    return result
