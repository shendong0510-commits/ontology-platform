"""管理员经授权命令修改应用。客户端和资源共用应用修订号，变更与审计同事务提交。"""

from collections.abc import Awaitable, Callable
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext, ResourceGrant
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .changes import record_change
from .grants import (
    link_dependencies,
    lock_resources,
    registered_function,
    resources,
    tool_names,
    validate_grant,
)


def check_details(body: Data) -> None:
    """只允许在可信的 HTTPS 主机之后插入经编码的运行编号。"""
    if not body or any(isinstance(v, str) and "\x00" in v for v in body.values()):
        raise DomainError("invalid_input")
    if "name" in body:
        body["name"] = body["name"].strip()
        if not body["name"]:
            raise DomainError("invalid_input", fields=[field_error(["name"], "请输入名称。")])
    value = body.get("runUrlTemplate")
    if value is None:
        return
    try:
        url = urlsplit(value)
        valid = (
            url.scheme == "https"
            and url.hostname
            and not url.username
            and "@" not in url.netloc
            and (url.port is None or url.port > 0)
            and value.count("{run}") == 1
            and ("{run}" in url.path or "{run}" in url.query)
            and not any(c in value.replace("{run}", "") for c in "{}\\")
            and not any(c.isspace() or ord(c) < 32 for c in value)
        )
    except ValueError:
        valid = False
    if not valid:
        raise DomainError(
            "invalid_input",
            fields=[field_error(["runUrlTemplate"], "请在 HTTPS 路径或查询中填写一个 {run}。")],
        )


async def create(conn: AsyncConnection, ctx: RequestContext, params: Data) -> access.Change:
    """只保存应用资料，首次登记本身不开放任何资源。"""
    body = params["body"]
    check_details(body)
    if body["apiName"].lower() == "self":
        raise DomainError("invalid_input", fields=[field_error(["apiName"], "这是保留名称。")])
    await access.active(conn, body["ownerId"])
    key = await conn.scalar(
        text("""
            INSERT INTO platform.consumer_app(api_name,name,description,owner_id,run_url_template)
            VALUES (:apiName,:name,:description,:ownerId,:runUrlTemplate)
            ON CONFLICT(api_name) DO NOTHING RETURNING id
        """),
        {"description": "", "runUrlTemplate": None, **body},
    )
    if not key:
        raise DomainError("state_conflict", "这个应用 API 名已登记。")
    return access.Change(key, 1, affects_access=False)


type Edit = Callable[[AsyncConnection, RequestContext, UUID, Data], Awaitable[None]]


def command(name: str, edit: Edit, *, affects_access: bool = True) -> access.Command:
    """复用权限管理的代次锁和幂等回执，等锁后重查身份、当前发布和应用修订。"""

    async def apply(conn: AsyncConnection, ctx: RequestContext, params: Data) -> access.Change:
        app = UUID(params["app"])
        revision = await conn.scalar(
            text("SELECT revision FROM platform.consumer_app WHERE id=:app FOR UPDATE"),
            {"app": app},
        )
        if revision is None:
            raise DomainError("not_found")
        access.check_revision(params["expected"], revision)
        ctx.release = await ontology.current_release(conn, ctx)
        await edit(conn, ctx, app, params)
        await conn.execute(
            text("""
                UPDATE platform.consumer_app SET revision=revision+1,updated_at=clock_timestamp()
                WHERE id=:app
            """),
            {"app": app},
        )
        return access.Change(app, revision + 1, affects_access)

    return access.Command("consumer." + name, access.Operation.APPS, apply)


async def update(conn: AsyncConnection, ctx: RequestContext, app: UUID, params: Data) -> None:
    """未传入的资料保持原值。只有运行地址可以显式清空。"""
    body = params["body"]
    check_details(body)
    if "ownerId" in body:
        await access.active(conn, body["ownerId"])
    await conn.execute(
        text("""
            UPDATE platform.consumer_app SET name=coalesce(:name,name),
                description=coalesce(:description,description),owner_id=coalesce(:ownerId,owner_id),
                run_url_template=CASE WHEN :replace THEN :runUrlTemplate ELSE run_url_template END
            WHERE id=:app
        """),
        {
            "app": app,
            "name": body.get("name"),
            "description": body.get("description"),
            "ownerId": body.get("ownerId"),
            "replace": "runUrlTemplate" in body,
            "runUrlTemplate": body.get("runUrlTemplate"),
        },
    )


async def change_status(
    conn: AsyncConnection, ctx: RequestContext, app: UUID, params: Data
) -> None:
    """停用只关闭入口，保留所有登记以便恢复。"""
    status = params["status"]
    changed = await conn.scalar(
        text("""
            UPDATE platform.consumer_app SET status=:status WHERE id=:app AND status<>:status
            RETURNING id
        """),
        {"app": app, "status": status},
    )
    if changed is None:
        raise DomainError("state_conflict")
    await record_change(conn, app, ctx.release, "status", {"status": status}, True)


async def register(conn: AsyncConnection, ctx: RequestContext, app: UUID, params: Data) -> None:
    """客户端按签发方唯一。再次登记必须使用新绑定之后签发的令牌。"""
    body = params["body"]
    client = body["clientId"]
    if not client.strip() or client != client.strip() or "\x00" in client:
        raise DomainError("invalid_input")
    registered = await conn.scalar(
        text("""
            INSERT INTO platform.consumer_client AS c
                (issuer,client_id,app_id,purpose,registered_by)
            VALUES (:issuer,:client,:app,:purpose,:actor)
            ON CONFLICT (issuer,client_id) DO UPDATE
              SET id=excluded.id,app_id=excluded.app_id,purpose=excluded.purpose,
                  registered_by=excluded.registered_by,registered_at=excluded.registered_at,
                  removed_at=NULL,valid_after=:cutoff
              WHERE c.removed_at IS NOT NULL
            RETURNING id
        """),
        {
            "issuer": params["issuer"],
            "client": client,
            "app": app,
            "purpose": body["purpose"],
            "actor": ctx.actor,
            "cutoff": int(ctx.clock().timestamp()),
        },
    )
    if not registered:
        raise DomainError("state_conflict", "这个客户端已登记。")


async def remove(conn: AsyncConnection, ctx: RequestContext, app: UUID, params: Data) -> None:
    removed = await conn.scalar(
        text("""
            UPDATE platform.consumer_client SET removed_at=clock_timestamp()
            WHERE id=:client AND app_id=:app AND removed_at IS NULL RETURNING id
        """),
        {"client": params["client"], "app": app},
    )
    if not removed:
        raise DomainError("not_found")


def grant_data(grant: ResourceGrant | None) -> Data:
    return {
        "operations": sorted(grant.operations) if grant else [],
        "properties": sorted(map(str, grant.properties)) if grant else [],
    }


async def edit_grant(conn: AsyncConnection, ctx: RequestContext, app: UUID, params: Data) -> None:
    """代次写锁与发布的共享锁互斥。锁住被改资源和引用的键，再检查前后两份范围。"""
    resource = UUID(params["resource"])
    graph = await ontology.definition_graph(conn, ctx.release)
    doc = graph.documents.get(str(resource), {})
    ids = {resource}
    if doc.get("kind") == "linkType":
        ids.update(UUID(k) for k in link_dependencies(doc, graph))
    elif registered_function(doc):
        models, fields = ontology.function_dependencies(doc, graph.documents)
        ids.update(UUID(k) for k in models | fields)
    elif doc.get("kind") == "objectType":
        ids.update(UUID(p["stableId"]) for p in doc["properties"])
    await lock_resources(conn, ids)
    existing = await resources(conn, app)
    previous = existing.get(resource)
    new = validate_grant(graph, existing, resource, params.get("body"))
    before = tool_names(existing, True)
    args = {"app": app, "resource": resource}
    if new:
        await conn.execute(
            text("""
                INSERT INTO platform.consumer_grant AS g
                    (app_id,resource_id,kind,domain_id,operations,properties,revision)
                VALUES (:app,:resource,:kind,:domain,:operations,:properties,:revision)
                ON CONFLICT (app_id,resource_id) DO UPDATE SET
                    operations=excluded.operations,properties=excluded.properties,
                    domain_id=excluded.domain_id,revision=excluded.revision
            """),
            {
                **args,
                "kind": new.kind,
                "domain": new.domain_id,
                "operations": sorted(new.operations),
                "properties": sorted(new.properties),
                "revision": params["expected"] + 1,
            },
        )
        existing[resource] = new
    else:
        await conn.execute(
            text("DELETE FROM platform.consumer_grant WHERE app_id=:app AND resource_id=:resource"),
            args,
        )
        del existing[resource]
    await record_change(
        conn,
        app,
        ctx.release,
        "grants",
        {"resource": str(resource), "before": grant_data(previous), "after": grant_data(new)},
        before != tool_names(existing, True),
    )


CREATE = access.Command("consumer.create", access.Operation.APPS, create)
UPDATE = command("update", update, affects_access=False)
STATUS = command("status", change_status)
REGISTER = command("register", register)
REMOVE = command("remove", remove)
GRANT = command("grant", edit_grant)
