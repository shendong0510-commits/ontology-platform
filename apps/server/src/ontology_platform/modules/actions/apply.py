"""一次新意图的执行。所有对象先取锁再固定清单，通过全部条件才取提交序号。"""

from datetime import UTC, datetime
from uuid import UUID, uuid7

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import audit, outbox
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from ..query import api as query
from . import operations
from .confirmation import Confirmation, Intent
from .edits import external_value, latest_edit, storage_text
from .objects import check_plant, primary_parameter, resolve_published
from .trial import evaluate, parameters
from .validation import action_in, allowed


async def verify(
    tx: AsyncConnection,
    ctx: RequestContext,
    reader: query.ObjectReader,
    request: Data,
    doc: Data,
    versions: Data,
    primary: str | None,
) -> Confirmation:
    values = request["parameters"]
    obj = request["object"]
    if str(request["version"]) != str(versions["version"]) or (
        primary and values.get(primary) != obj
    ):
        raise DomainError("confirmation_invalid")
    proof = Intent(
        doc["stableId"],
        doc["apiName"],
        versions["version"],
        versions["conditionVersion"],
        values,
        obj,
        None,
    )
    confirmation = await proof.verify_inputs(ctx, reader.keys, request["confirmation"])
    creating = doc["template"] == "createObject"
    if (
        creating != bool(confirmation.created_key)
        or creating != (confirmation.last_edit is None)
        or not primary
        and obj != confirmation.created_key
    ):
        raise DomainError("confirmation_invalid")
    locks = {
        (p["object"]["objectType"], str(values[n]))
        for n, p in doc["parameters"].items()
        if "object" in p and values.get(n) is not None
    }
    if confirmation.created_key:
        locks.add((doc["objectType"], confirmation.created_key))
    for typ, key in sorted(locks):
        await tx.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:value,0))"),
            {"value": f"obj:{typ}:{key}"},
        )
    # 两个意图可能同时验签。等对象锁到手再查，先提交的意图此时已经可见。
    if await tx.scalar(
        text("SELECT 1 FROM platform.action_operation WHERE confirmation_id=:id"),
        {"id": confirmation.id},
    ):
        raise DomainError("state_conflict")
    return confirmation


async def recipients(
    tx: AsyncConnection, ctx: RequestContext, doc: Data, main: Data, plant: str | None
) -> list[UUID]:
    roles = {"reader" if r == "businessUser" else r for r in doc["notifyRoles"]}
    if not roles:
        return []
    candidates = await access.role_contexts(tx, UUID(doc["domainId"]), roles, trace=ctx.trace)
    policy = ontology.object_policy(main, ctx.release)
    result = []
    for member, viewer in candidates.items():
        scope = access.scope(viewer, policy)
        if member != ctx.actor and (scope.rows == "all" or plant in scope.plants):
            result.append(member)
    return result


async def write_values(
    tx: AsyncConnection, row: Data, doc: Data, target: Data, updates: Data
) -> Data:
    """计数器锁持有到提交，属性、创建记录和提交时刻共用同一序号和一次数据库时钟。"""
    seq, now = (
        await tx.execute(
            text("""
        UPDATE action_data.commit_counter SET commit_seq=commit_seq+1 WHERE singleton
        RETURNING commit_seq,clock_timestamp()
    """)
        )
    ).one()
    row.update(commit_seq=seq, applied_at=now.astimezone(UTC))
    identity = {
        "type": UUID(doc["objectType"]),
        "key": row["target_key"],
        "seq": seq,
        "id": row["id"],
        "release": row["release"],
    }
    props = ontology.attributes(target)
    values = {k: storage_text(props[k], v) for k, v in updates.items()}
    if doc["template"] == "createObject":
        await tx.execute(
            text("""
            INSERT INTO action_data.created_object(object_type,object_key,plant_key,commit_seq,operation_id)
            VALUES (:type,:key,:plant,:seq,:id)
        """),
            {**identity, "plant": values.get(target.get("plantPropertyId", ""))},
        )
    for prop in doc["submitTime"]:
        values[prop] = storage_text(props[prop], row["applied_at"].isoformat())
    if values:
        await tx.execute(
            text("""
            INSERT INTO action_data.property_edit
                (object_type,object_key,property_id,value_text,release,commit_seq,operation_id)
            VALUES (:type,:key,:property,:value,:release,:seq,:id)
        """),
            [{**identity, "property": UUID(k), "value": v} for k, v in values.items()],
        )
    return {k: external_value(props[k], v, row["business_zone"]) for k, v in values.items()}


async def apply_action(
    tx: AsyncConnection,
    ctx: RequestContext,
    reader: query.ObjectReader,
    request: Data,
    source: str,
    digest: str,
) -> tuple[Data, datetime]:
    graph = await ontology.definition_graph(tx, ctx.release)
    doc = action_in(graph, request["action"])
    action = doc["stableId"]
    ref = access.ResourceRef(UUID(doc["domainId"]), UUID(action))
    access.require(ctx, access.Operation.VALIDATE, ref)
    access.require(ctx, access.Operation.ACTION, ref)
    if not ontology.action_permitted(ctx, doc, graph):
        raise DomainError("not_found")
    target_id = doc["objectType"]
    if any(graph.documents[k].get("status") == "deprecated" for k in (action, target_id)):
        raise DomainError("state_conflict")
    if not allowed(ctx, doc, graph):
        raise DomainError("forbidden")
    models, props = ontology.action_dependencies(doc, graph)
    docs = {k: graph.effective(k) for k in models if graph.documents[k]["kind"] == "objectType"}
    target = docs[target_id]
    versions = graph.action_versions[action]
    creating = doc["template"] == "createObject"
    primary = primary_parameter(doc)
    confirmation = await verify(tx, ctx, reader, request, doc, versions, primary)
    values = parameters(doc, docs, request["parameters"], defaults=False)
    evidence = [UUID(v) for v in request.get("evidence", [])]
    await query.require_evidence(tx, ctx, set(evidence))
    read = await reader.open_read(ctx, {})
    rows, missing, points = await resolve_published(
        ctx, reader, read, doc, docs, values, source="submit"
    )
    if missing:
        raise DomainError("not_found")
    if not creating:
        actual = await latest_edit(tx, UUID(target_id), str(request["object"]), read.commit_seq)
        if actual != confirmation.last_edit:
            raise DomainError("confirmation_invalid")
    outcome, updates = evaluate(ctx, doc, docs, versions, values, rows, missing, defaults=False)
    if outcome["status"] == "unknown":
        raise DomainError("data_not_ready")
    if creating:
        check_plant(ctx, target, updates)
    main_key = str(request["object"])
    if primary:
        main = docs[doc["parameters"][primary]["object"]["objectType"]]
        fields = rows[primary]
        title = points.summaries.get((UUID(main["stableId"]), main_key), {}).get("title")
    else:
        main, fields = target, updates
        title = fields.get(main["title"])
    plant_value = fields.get(main.get("plantPropertyId", ""))
    plant = str(plant_value) if plant_value is not None else None
    applied = outcome["status"] == "met"
    notify = await recipients(tx, ctx, doc, main, plant) if applied else []
    row: Data = {
        "id": uuid7(),
        "actor": ctx.actor,
        "application": ctx.application,
        "purpose": ctx.authorization.purpose if ctx.authorization else None,
        "source": source,
        "intent_id": request["intentId"],
        "action_id": UUID(action),
        "release": ctx.release,
        "action_version": versions["version"],
        "condition_version": versions["conditionVersion"],
        "main_type": UUID(main["stableId"]),
        "main_key": main_key,
        "main_plant": plant,
        "target_key": confirmation.created_key or main_key,
        "business_zone": read.zone,
        "original": {
            k: request[k]
            for k in ("intentId", "attemptId", "action", "object", "version", "parameters")
        },
        "digest": digest,
        "confirmation_id": confirmation.id,
        "status": "applied" if applied else "invalid",
        "conditions": outcome["conditions"],
        "parameter_errors": outcome["parameterErrors"],
        "run": request.get("run"),
        "evidence": evidence,
        "receipt": uuid7(),
        "commit_seq": None,
        "applied_at": None,
        "notification_required": bool(notify),
    }
    before, after = {}, {}
    if applied:
        change = outcome["changes"][0] if outcome["changes"] else {}
        before = change.get("before", {})
        after = await write_values(tx, row, doc, target, change.get("set", {}))
        await query.record_usage(
            tx, ctx, {target_id}, "write", source, str(row["id"]), row["applied_at"]
        )
        for member in notify:
            payload = {
                "body": f"{ctx.member_name} {doc['name']} {title or main_key}",
                "link": f"action-operations/{row['id']}",
            }
            await outbox.send(
                tx, outbox.Message("action.notify", str(row["id"]), member, payload), ctx.trace
            )
    await operations.insert(tx, row)
    result = operations.response(ctx, row, doc, graph, graph, before, after)
    await query.write_receipt(
        tx,
        ctx,
        read,
        source=source,
        tool="submit_action",
        request={
            "ontology": request["ontology"],
            "action": doc["apiName"],
            "operationId": str(row["id"]),
        },
        result={**result, "page": 1, "rowScope": list(points.scopes.values())},
        resources=set(),
        definitions={action} | models | props | points.definitions,
        snapshots=points.snapshots,
    )
    await audit.append(
        tx,
        ctx,
        operation=access.Operation.ACTION,
        object_ref=str(row["id"]),
        decision="allow" if applied else "deny",
        reason=row["status"],
        after_digest=digest,
    )
    return result, confirmation.expires_at
