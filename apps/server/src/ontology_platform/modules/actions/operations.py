"""操作与尝试只追加。重放时按提交版本解释输入，按当前可见范围返回原效果。"""

import json
from datetime import UTC
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from ..query import api as query
from .edits import external_value
from .validation import external_change


async def find(tx: AsyncConnection, ctx: RequestContext, intent: str) -> Data | None:
    row = (
        (
            await tx.execute(
                text("""
        SELECT * FROM platform.action_operation
        WHERE actor=:actor AND application IS NOT DISTINCT FROM :app AND intent_id=:intent
    """),
                {"actor": ctx.actor, "app": ctx.application, "intent": intent},
            )
        )
        .mappings()
        .one_or_none()
    )
    return dict(row) if row else None


async def insert(tx: AsyncConnection, row: Data) -> None:
    saved = await tx.scalar(
        text("""
        INSERT INTO platform.action_operation (
            id,actor,application,purpose,source,intent_id,action_id,release,action_version,
            condition_version,main_type,main_key,main_plant,target_key,business_zone,original,digest,
            confirmation_id,status,conditions,parameter_errors,run,
            evidence,receipt,commit_seq,applied_at,notification_required)
        VALUES (:id,:actor,:application,:purpose,:source,:intent_id,:action_id,:release,
            :action_version,:condition_version,:main_type,:main_key,:main_plant,:target_key,:business_zone,
            CAST(:original AS jsonb),:digest,:confirmation_id,:status,
            CAST(:conditions AS jsonb),CAST(:parameter_errors AS jsonb),:run,
            CAST(:evidence AS uuid[]),:receipt,:commit_seq,:applied_at,:notification_required)
        ON CONFLICT DO NOTHING RETURNING id
    """),
        {
            **row,
            **{key: json.dumps(row[key]) for key in ("original", "conditions", "parameter_errors")},
        },
    )
    if not saved:
        raise DomainError("state_conflict")


async def attempt(
    tx: AsyncConnection, ctx: RequestContext, operation: UUID, name: str, replay: bool
) -> None:
    await tx.execute(
        text("""
        INSERT INTO platform.action_attempt(operation_id,attempt_id,request_id,replayed)
        VALUES (:operation,:attempt,:request,:replay)
        ON CONFLICT (operation_id,attempt_id) DO NOTHING
    """),
        {
            "operation": operation,
            "attempt": name,
            "request": UUID(ctx.trace.request_id),
            "replay": replay,
        },
    )


async def history(tx: AsyncConnection, row: Data, target: Data) -> tuple[Data, Data]:
    """最近一条编辑为显式清空时保留 NULL，不能跳过它找更早的非空值。"""
    records = await tx.execute(
        text("""
        SELECT e.property_id,e.value_text,
            (SELECT p.value_text FROM action_data.property_edit p
             WHERE (p.object_type,p.object_key,p.property_id)=(e.object_type,e.object_key,e.property_id)
               AND p.commit_seq<e.commit_seq ORDER BY p.commit_seq DESC LIMIT 1) AS previous
        FROM action_data.property_edit e
        WHERE e.object_type=:type AND e.object_key=:key AND e.commit_seq=:seq AND e.operation_id=:id
    """),
        {
            "type": UUID(target["stableId"]),
            "key": row["target_key"],
            "seq": row["commit_seq"],
            "id": row["id"],
        },
    )
    props = ontology.attributes(target)
    before, after = {}, {}
    for item in records:
        key = str(item.property_id)
        before[key] = external_value(props[key], item.previous, row["business_zone"])
        after[key] = external_value(props[key], item.value_text, row["business_zone"])
    return before, after


def response(
    ctx: RequestContext,
    row: Data,
    doc: Data,
    graph: ontology.DefinitionGraph,
    current: ontology.DefinitionGraph,
    before: Data,
    after: Data,
) -> Data:
    """所有入口共用同一投影。提交时刻等非参数列允许按当前策略扣下。"""
    applied = row["status"] == "applied"
    result: Data = {
        "release": row["release"],
        "status": row["status"],
        "operationId": str(row["id"]),
        "receipt": str(row["receipt"]),
        "conditions": row["conditions"],
        "validation": {"result": "VALID" if applied else "INVALID"},
    }
    if ctx.authorization:
        result["application"] = ctx.authorization.api_name
    if not applied:
        return {**result, "parameterErrors": row["parameter_errors"]}
    target = doc["objectType"]
    policy = ontology.object_policy(current.documents[target], ctx.release)
    scope = access.scope(ctx, policy)
    denied = {h.property_id for h in scope.withheld}
    hidden = {
        key
        for key in after
        if UUID(key) in denied
        or (scope.properties is not None and UUID(key) not in scope.properties)
        or current.owners.get(key) != target
    }
    changes = []
    creating = doc["template"] == "createObject"
    if after or creating:
        change = {
            "objectType": target,
            "created": creating,
            "key": row["target_key"] if creating else row["original"]["object"],
            "set": {k: v for k, v in after.items() if k not in hidden},
            "submitTime": [key for key in doc["submitTime"] if key not in hidden],
        }
        if not creating:
            change["before"] = {k: v for k, v in before.items() if k not in hidden}
        changes.append(external_change(change, graph))
    return {
        **result,
        "effect": {
            **row["original"],
            "ref": f"action-operations/{row['id']}",
            "operationId": str(row["id"]),
        },
        "appliedAt": row["applied_at"].astimezone(UTC).isoformat(),
        "changes": changes,
        "withheld": [
            {
                "objectType": graph.names[target],
                "property": graph.names[k].split(".")[-1],
                "reason": "not_released",
            }
            for k in sorted(hidden)
        ],
    }


async def replay(
    tx: AsyncConnection, ctx: RequestContext, reader: query.ObjectReader, row: Data
) -> Data:
    read = await reader.open_read(ctx, {})
    current = read.current
    graph = (
        current
        if row["release"] == ctx.release
        else await ontology.definition_graph(tx, row["release"])
    )
    key = str(row["action_id"])
    doc = graph.documents.get(key)
    active = current.documents.get(key)
    if not doc or not active:
        raise DomainError("not_found")
    ref = access.ResourceRef(UUID(active["domainId"]), row["action_id"])
    if (
        not access.can(ctx, access.Operation.VALIDATE, ref)
        or not access.can(ctx, access.Operation.ACTION, ref)
        or not ontology.action_permitted(ctx, {**doc, "submitTime": []}, graph, current)
    ):
        raise DomainError("not_found")
    values = row["original"]["parameters"]
    required = {
        (UUID(p["object"]["objectType"]), str(values[n]))
        for n, p in doc["parameters"].items()
        if "object" in p and values.get(n) is not None
    }
    # 无效的新建没有实体可供回读。候选的厂与拟写厂可能不同，分开核验。
    if row["status"] == "applied":
        required.add((UUID(doc["objectType"]), row["target_key"]))
    elif doc["template"] == "createObject":
        target = current.documents[doc["objectType"]]
        scope = access.scope(ctx, ontology.object_policy(target, ctx.release))
        plant = next(
            (
                values.get(n)
                for n, p in doc["parameters"].items()
                if "property" in p and p["property"] == target.get("plantPropertyId")
            ),
            None,
        )
        if scope.rows == "none" or (
            scope.rows == "plants" and (plant is None or str(plant) not in scope.plants)
        ):
            raise DomainError("not_found")
    if required:
        points = await reader.read_points(
            ctx, read, tuple((t, k, frozenset()) for t, k in sorted(required)), source="submit"
        )
        if required - points.values.keys():
            raise DomainError("not_found")
    before, after = (
        await history(tx, row, graph.effective(doc["objectType"]))
        if row["status"] == "applied"
        else ({}, {})
    )
    return response(ctx, row, doc, graph, current, before, after)
