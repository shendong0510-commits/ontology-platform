"""在指定发布上叠加一张改动单。先裁剪对象和链接，再做名称查询和分页。"""

import re
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access

# 引用者只读取已发布模型。草稿覆盖与其他改动单提醒都要单独核对本组的工作权限。
VIEW = """
    WITH drafts AS (
        SELECT d.stable_id,CASE WHEN NOT d.is_removal THEN d.content_id END AS content_id,d.revision
        FROM platform.change_draft d
        JOIN platform.def_content c ON c.id=d.content_id
        WHERE d.change_id=:change AND d.is_open AND c.domain_id=ANY(CAST(:workspace AS uuid[]))
    ), items AS (
        SELECT * FROM drafts
        UNION ALL
        SELECT i.stable_id,i.content_id,NULL FROM platform.def_release_item i
        WHERE i.parent_id IS NULL AND i.start_release<=:release
            AND (i.end_release IS NULL OR :release<i.end_release)
            AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.stable_id=i.stable_id)
    ), visible AS (
        SELECT c.stable_id,c.domain_id,c.kind,c.body,i.revision,
            c.domain_id=ANY(CAST(:model AS uuid[])) AS model,
            coalesce(c.body->>'visibility'='prominent',false) AS prominent
        FROM items i JOIN platform.def_content c ON c.id=i.content_id
        WHERE c.domain_id=ANY(CAST(:domains AS uuid[]))
    ), documents AS (
        SELECT * FROM visible WHERE kind='objectType'
    )
"""

# 一个方向不可见则两边都不返回。跨域时只在所有参与定义都可看模型时给出来源。
LINKS = (
    VIEW
    + """
    , attributions AS (
        SELECT a.stable_id,a.domain_id,a.body,a.revision,a.prominent,
               a.model AND coalesce(o.model,true) AS model
        FROM visible a LEFT JOIN documents o ON a.body#>>'{basis,property}' IS NOT NULL
          AND o.body->'properties' @> jsonb_build_array(
              jsonb_build_object('stableId', a.body#>>'{basis,property}'))
        WHERE a.kind='function' AND a.body#>>'{implementation,kind}'='attribution'
          AND (a.body->>'basis'='even' OR o.stable_id IS NOT NULL)
    ), endpoints AS (
        SELECT l.stable_id,l.domain_id,l.body,l.revision,l.prominent,
            a.body->>'name' AS from_name,b.body->>'name' AS to_name,
            a.body->>'apiName' AS from_api,b.body->>'apiName' AS to_api,
            jsonb_strip_nulls(jsonb_build_object(
                'fromDomainId',a.domain_id,'toDomainId',b.domain_id,
                'fromIcon',a.body->>'icon','toIcon',b.body->>'icon',
                'fromColorHue',a.body->'colorHue','toColorHue',b.body->'colorHue'
            )) AS endpoint_marks,
            l.model AND a.model AND b.model AND coalesce(r.model,true) AND
              (l.body#>>'{source,kind}'<>'via' OR (m.model AND x.model AND y.model)) AS model
        FROM visible l
        JOIN documents a ON a.stable_id=(l.body->>'from')::uuid
        JOIN documents b ON b.stable_id=(l.body->>'to')::uuid
        LEFT JOIN documents m ON m.stable_id=(l.body#>>'{source,objectType}')::uuid
        LEFT JOIN visible x ON x.stable_id=(l.body#>>'{source,fromLink}')::uuid
        LEFT JOIN visible y ON y.stable_id=(l.body#>>'{source,toLink}')::uuid
        LEFT JOIN attributions r ON r.stable_id=(l.body->>'attribution')::uuid
        WHERE l.kind='linkType' AND (l.body->>'attribution' IS NULL OR r.stable_id IS NOT NULL)
            AND (l.body#>>'{source,kind}'<>'via' OR
            (m.stable_id IS NOT NULL AND x.kind='linkType' AND y.kind='linkType'
             AND x.body#>>'{source,kind}'='fk' AND y.body#>>'{source,kind}'='fk'
             AND x.body->>'from'=l.body->>'from' AND x.body->>'to'=m.stable_id::text
             AND y.body->>'from'=l.body->>'to' AND y.body->>'to'=m.stable_id::text))
    ), links AS (
        SELECT * FROM endpoints WHERE revision IS NULL OR model
    ), functions AS (
        SELECT * FROM attributions
        UNION ALL
        SELECT f.stable_id,f.domain_id,f.body,f.revision,f.prominent,
               (f.model AND subject.model AND coalesce(paths.model,true)) AS model
        FROM visible f JOIN documents subject ON subject.stable_id=(f.body->>'objectType')::uuid
        CROSS JOIN LATERAL (
            SELECT bool_and(l.stable_id IS NOT NULL) AS visible, bool_and(l.model) AS model
            FROM (
                SELECT coalesce(i.value#>>'{source,aggregate,link,id}',
                                i.value#>>'{source,objects,link,id}') AS id
                FROM jsonb_each(f.body->'inputs') i
                WHERE i.value->'source' ?| ARRAY['aggregate','objects']
                UNION ALL
                SELECT ref FROM unnest(ARRAY[
                    f.body#>>'{implementation,measure,subjectLink}',
                    f.body#>>'{implementation,measure,parent,link}',
                    f.body#>>'{implementation,measure,parent,subjectLink}'
                ]) AS refs(ref) WHERE ref IS NOT NULL
            ) path
            LEFT JOIN links l ON l.stable_id=path.id::uuid
        ) paths
        WHERE f.kind IN ('function','query') AND coalesce(paths.visible,true)
    ), actions AS (
        SELECT a.stable_id,a.domain_id,a.body,a.revision,a.prominent,
               t.body->>'name' AS object_name,
               (a.model AND t.model AND coalesce(params.model,true)
                AND coalesce(g.model,true)) AS model
        FROM visible a
        JOIN documents t ON t.stable_id=(a.body->>'objectType')::uuid
        LEFT JOIN functions g ON g.stable_id=(a.body->>'comparableGroup')::uuid
        CROSS JOIN LATERAL (
            SELECT bool_and((p.value->'object' IS NULL OR obj.stable_id IS NOT NULL)
                         AND (p.value#>'{candidates,from}' IS NULL OR l.stable_id IS NOT NULL)
                         AND (c.value->'link' IS NULL OR path.stable_id IS NOT NULL)
                         AND (c.value->'measure' IS NULL OR q.stable_id IS NOT NULL)) AS visible,
                   bool_and(coalesce(obj.model,true) AND coalesce(l.model,true)
                         AND coalesce(path.model,true) AND coalesce(q.model,true)) AS model
            FROM jsonb_each(a.body->'parameters') p
            LEFT JOIN documents obj ON obj.stable_id=(p.value#>>'{object,objectType}')::uuid
            LEFT JOIN links l ON l.stable_id=(p.value#>>'{candidates,from,link,id}')::uuid
            LEFT JOIN LATERAL jsonb_array_elements(p.value->'preflight') c ON true
            LEFT JOIN links path ON path.stable_id=(c.value#>>'{link,id}')::uuid
            LEFT JOIN functions q ON q.stable_id=(c.value->>'measure')::uuid
        ) params
        WHERE a.kind='actionType' AND coalesce(params.visible,true)
            AND (a.body->>'comparableGroup' IS NULL OR g.stable_id IS NOT NULL)
    )
"""
)

# 其他单的同名提醒也要核对引用的域。定义的归属域随稳定编号固定。
OPEN_DRAFTS = """
    SELECT d.change_id,d.stable_id,c.body FROM platform.change_draft d
    JOIN platform.def_content c ON c.id=d.content_id
    WHERE d.is_open AND NOT d.is_removal AND c.domain_id=ANY(CAST(:workspace AS uuid[]))
      AND (c.kind<>'linkType' OR NOT EXISTS (
          SELECT FROM unnest(ARRAY[c.body->>'from',c.body->>'to',
              c.body#>>'{source,objectType}',c.body#>>'{source,fromLink}',
              c.body#>>'{source,toLink}',c.body->>'attribution']::uuid[]) ref(id)
          WHERE ref.id IS NOT NULL AND NOT EXISTS (
              SELECT FROM platform.def_content owner WHERE owner.stable_id=ref.id
                AND owner.domain_id=ANY(CAST(:model AS uuid[]))
          )
      ))
"""


def query_args(ctx: RequestContext, domain: UUID | None, change: UUID | None) -> Data:
    """域筛选只收窄可见范围。显式指定无权查看的域时按不存在处理。"""
    if domain is not None:
        access.require(ctx, access.Operation.READ_MANUAL, access.ResourceRef(domain))
    domains = [domain] if domain is not None else list(ctx.domains)
    return {
        "domains": domains,
        "model": list(
            access.permitted_domains(ctx, access.Operation.READ_MODEL).intersection(domains)
        ),
        "workspace": list(
            access.permitted_domains(ctx, access.Operation.OPEN).intersection(domains)
        ),
        "release": ctx.release,
        "change": change,
    }


async def models(
    conn: AsyncConnection, ctx: RequestContext, change: UUID | None, ids: set[str]
) -> dict[str, Data]:
    """按当前权限一次取回关联定义。不可读和不存在不做区分。"""
    rows = await conn.scalars(
        text(
            LINKS
            + """
            SELECT body FROM documents WHERE model AND stable_id=ANY(CAST(:ids AS uuid[]))
            UNION ALL
            SELECT body FROM links WHERE model AND stable_id=ANY(CAST(:ids AS uuid[]))
        """
        ),
        {**query_args(ctx, None, change), "ids": [UUID(i) for i in ids]},
    )
    result = {doc["stableId"]: doc for doc in rows}
    if result.keys() != ids:
        raise DomainError("not_found")
    return result


def valid_api_name(value: str, *, prop: bool = False) -> bool:
    """顶层名称大写开头，属性和链接端小写开头，共用长度和字符集限制。"""
    first = "[a-z]" if prop else "[A-Z]"
    return re.fullmatch(first + "[A-Za-z0-9]{0,63}", value) is not None


async def end_taken(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, obj: str, name: str, item: UUID | None
) -> bool:
    """从可见链接的两个方向查找同一对象的端名。"""
    result = await conn.scalar(
        text(
            LINKS
            + """
            SELECT EXISTS (SELECT FROM links
            WHERE model AND stable_id IS DISTINCT FROM CAST(:item AS uuid)
              AND ((body->>'from'=:object AND lower(body#>>'{ends,from,apiName}')=lower(:name))
                OR (body->>'to'=:object AND lower(body#>>'{ends,to,apiName}')=lower(:name))))
        """
        ),
        {**query_args(ctx, None, change), "item": item, "object": obj, "name": name},
    )
    return bool(result)
