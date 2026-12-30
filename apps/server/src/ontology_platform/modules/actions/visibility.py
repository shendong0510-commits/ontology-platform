"""行动记录按行动所属域核页面权限，按主对象类型独立核行范围。"""

import json
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology

# 只拼接固定的权限谓词。先裁剪再排序分页，避免通过下一页或总数推断不可见记录。
VISIBLE = """
    o.action_id=ANY(CAST(:actions AS uuid[]))
    AND (o.main_type=ANY(CAST(:all_types AS uuid[]))
        OR jsonb_exists(CAST(:plants AS jsonb) -> CAST(o.main_type AS text),o.main_plant))
"""


def visible_scope(
    ctx: RequestContext, graph: ontology.DefinitionGraph, *, listing: bool = False, action: str = ""
) -> Data:
    if (
        listing
        and not ctx.is_admin
        and not any(
            access.can(ctx, access.Operation.RECORDS, access.ResourceRef(domain))
            for domain in ctx.domains
        )
    ):
        raise DomainError("forbidden")
    actions = []
    all_types = []
    plants = {}
    for key, doc in graph.documents.items():
        if doc["kind"] == "actionType":
            ref = access.ResourceRef(UUID(doc["domainId"]), UUID(key))
            if listing and not access.can(ctx, access.Operation.RECORDS, ref):
                continue
            if action and not any(
                action.casefold() in doc[k].casefold() for k in ("name", "apiName")
            ):
                continue
            # 公共域默认读者能看定义，但失去显式角色后不能打开凭证或接收行动通知。
            if (
                access.can(ctx, access.Operation.ACTION, ref)
                and access.can(ctx, access.Operation.VALIDATE, ref)
                and ontology.action_permitted(ctx, {**doc, "submitTime": []}, graph)
            ):
                actions.append(UUID(key))
        elif doc["kind"] == "objectType":
            scope = access.scope(ctx, ontology.object_policy(doc, ctx.release))
            if scope.rows == "all":
                all_types.append(UUID(key))
            elif scope.rows == "plants":
                plants[key] = sorted(scope.plants)
    return {"actions": actions, "all_types": all_types, "plants": json.dumps(plants)}


async def receipt(
    tx: AsyncConnection, ctx: RequestContext, graph: ontology.DefinitionGraph, operation: UUID
) -> Data:
    """建模者只能凭本人提交或已入本人收件箱的通知打开单条凭证。"""
    found = (
        (
            await tx.execute(
                text(f"""
        SELECT o.*, m.name AS actor_name,
            EXISTS (SELECT 1 FROM platform.inbox_message i WHERE i.topic='action.notify'
                    AND i.event=CAST(o.id AS text) AND i.recipient=:viewer) AS received
        FROM platform.action_operation o JOIN platform.member m ON m.id=o.actor
        WHERE o.id=:id AND {VISIBLE}
    """),
                {**visible_scope(ctx, graph), "id": operation, "viewer": ctx.actor},
            )
        )
        .mappings()
        .one_or_none()
    )
    if not found:
        raise DomainError("not_found")
    domain = UUID(graph.documents[str(found["action_id"])]["domainId"])
    ref = access.ResourceRef(
        domain,
        found["action_id"],
        submitted_by=found["actor"],
        notified=frozenset({ctx.actor}) if found["received"] and ctx.actor else frozenset(),
    )
    if not access.can(ctx, access.Operation.RECEIPT, ref):
        raise DomainError("not_found")
    return dict(found)
