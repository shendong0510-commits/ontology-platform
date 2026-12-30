"""按当前调用方和域判断操作权限。拒绝原因只供审计使用。"""

from dataclasses import dataclass
from enum import StrEnum
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncEngine

from ...infra import audit
from ...infra.context import RequestContext
from ...infra.errors import DomainError


class Operation(StrEnum):
    READ_MANUAL = "definition.read_manual"
    READ_MODEL = "definition.read_model"
    EDIT = "definition.edit"
    OPEN = "change.open"
    SUBMIT = "change.submit"
    APPROVE = "change.approve"
    PUBLISH = "release.publish"
    HISTORY = "release.read_history"
    ASSETS = "asset.read"
    HEALTH = "health.read"
    RULE = "rule.register"
    MEMBERS = "domain.manage_members"
    DOMAINS = "platform.manage_domains"
    PEOPLE = "platform.manage_members"
    DATA_SCOPE = "platform.manage_data_scope"
    CONNECTIONS = "connection.manage"
    READ_APP = "app.read"
    APPS = "app.manage"
    SETTINGS = "settings.manage"
    BACKLOG = "jobs.read_backlog"
    READ = "object.read"
    VALIDATE = "action.validate"
    ACTION = "action.submit"
    TEST = "action.test_run"
    RECORDS = "action.read_records"
    RECEIPT = "action.read_receipt"
    REDELIVER = "action.redeliver"
    CALL = "function.call"
    CHECK = "check.full"
    VERIFY = "snapshot.verify"


SYSTEM = {Operation.CHECK, Operation.VERIFY}
ADMIN = {
    Operation.DOMAINS,
    Operation.PEOPLE,
    Operation.DATA_SCOPE,
    Operation.CONNECTIONS,
    Operation.APPS,
    Operation.SETTINGS,
    Operation.BACKLOG,
    Operation.REDELIVER,
}
MODEL = {
    Operation.READ_MODEL,
    Operation.EDIT,
    Operation.OPEN,
    Operation.SUBMIT,
    Operation.TEST,
    Operation.HISTORY,
    Operation.ASSETS,
    Operation.HEALTH,
    Operation.RULE,
}
OWNER = {Operation.MEMBERS, Operation.APPROVE, Operation.PUBLISH, Operation.READ_APP}
SHARED = {Operation.READ_MANUAL, Operation.READ, Operation.CALL, Operation.VALIDATE}
EXTERNAL = {
    Operation.READ: "read",
    Operation.VALIDATE: "validate",
    Operation.CALL: "call",
    Operation.ACTION: "submit",
    Operation.RECEIPT: "submit",
}


@dataclass(frozen=True)
class ResourceRef:
    domain_id: UUID | None = None
    stable_id: UUID | None = None
    submitted_by: UUID | None = None
    notified: frozenset[UUID] = frozenset()
    aggregate: bool = False


@dataclass(frozen=True)
class Decision:
    allowed: bool
    reason: str
    hidden: bool = False

    def __bool__(self) -> bool:
        return self.allowed


def can(ctx: RequestContext, op: Operation, resource: ResourceRef = ResourceRef()) -> Decision:
    """只用请求或事务里查出的事实，行动的提交资格由行动模块另行核对。"""
    if op not in Operation:
        return Decision(False, "unknown_operation", True)
    if ctx.system_operation is not None:
        return Decision(op in SYSTEM and ctx.system_operation == op, "system_operation")
    if ctx.actor is None or op in SYSTEM:
        return Decision(False, "caller", True)
    if ctx.application is not None or ctx.authorization is not None:
        app = ctx.authorization
        if not app or not app.active or app.id != ctx.application or resource.stable_id is None:
            return Decision(False, "application", True)
        grant = app.resources.get(resource.stable_id)
        if not grant or grant.domain_id != resource.domain_id:
            return Decision(False, "resource_not_exposed", True)
        # 成员的读取权限涵盖统计，应用对两种用法分别开放。
        operation = "aggregate" if op == Operation.READ and resource.aggregate else EXTERNAL.get(op)
        if op == Operation.READ_MANUAL:
            if not grant.operations.intersection({"read", "aggregate", "validate", "call"}):
                return Decision(False, "definition_not_exposed", True)
        elif operation is None or operation not in grant.operations:
            return Decision(False, "operation_not_exposed", True)
        if "platform:read" not in ctx.scopes or (
            operation == "submit"
            and ("platform:submit" not in ctx.scopes or app.purpose != "submit")
        ):
            return Decision(False, "token_scope")
    if op in ADMIN:
        return Decision(ctx.is_admin, "administrator")
    domain = ctx.domains.get(resource.domain_id) if resource.domain_id else None
    if domain is None:
        return Decision(False, "domain_not_visible", True)
    if ctx.is_admin or domain.owner:
        return Decision(True, "administrator" if ctx.is_admin else "owner")
    if domain.role == "reference":
        # 公共分组沿用全员基础权限。引用其他组的模型不会同时授予业务数据或行动权限。
        return Decision(
            op in (Operation.READ_MANUAL, Operation.READ_MODEL) or (domain.public and op in SHARED),
            "reference",
        )
    if op in SHARED:
        return Decision(True, "read")
    if op in OWNER:
        return Decision(False, "owner_required")
    # 随业务分组资格引用已发布的公共模型，不改变公共分组的成员角色和数据范围。
    if op == Operation.READ_MODEL and domain.public and domain.role != "modeler":
        return Decision(
            any(not d.public and (d.owner or d.role == "modeler") for d in ctx.domains.values()),
            "public_model_reference",
        )
    if op in MODEL:
        return Decision(domain.role == "modeler", "modeler")
    if op == Operation.ACTION:
        return Decision(domain.role in ("reader", "modeler"), "explicit_role")
    if op == Operation.RECEIPT and domain.role == "modeler":
        return Decision(
            ctx.actor == resource.submitted_by or ctx.actor in resource.notified, "receipt", True
        )
    if op in (Operation.RECORDS, Operation.RECEIPT):
        return Decision(domain.role == "reader", "reader")
    return Decision(False, "unknown_operation", True)


def permitted_domains(ctx: RequestContext, op: Operation) -> frozenset[UUID]:
    """按当前操作裁剪已知分组，避免把引用已发布模型的权限扩展到草稿或历史。"""
    return frozenset(key for key in ctx.domains if can(ctx, op, ResourceRef(key)))


class Denied(DomainError):
    """业务事务回滚后由协议入口单独落拒绝审计。"""

    def __init__(self, op: Operation, ref: ResourceRef, decision: Decision):
        super().__init__("not_found" if decision.hidden else "forbidden")
        self.operation, self.ref, self.reason = op, ref, decision.reason

    async def record(self, engine: AsyncEngine, ctx: RequestContext) -> None:
        async with engine.begin() as conn:
            await audit.append(
                conn,
                ctx,
                operation=self.operation,
                object_ref=str(self.ref.stable_id or self.ref.domain_id or "platform"),
                decision="deny",
                reason=self.reason,
            )


def require(ctx: RequestContext, op: Operation, ref: ResourceRef = ResourceRef()) -> None:
    """未登录、无权执行和不可见资源分别映射到 401、403 和 404。"""
    if ctx.actor is None and ctx.system_operation is None:
        raise DomainError("unauthenticated")
    decision = can(ctx, op, ref)
    if not decision:
        raise Denied(op, ref, decision)
