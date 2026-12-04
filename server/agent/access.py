"""沿用调用者的权限，通过已发布的只读消费范围访问 MCP。"""

import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.storage.profile_store import head_version

REQUIRED_OPS = frozenset({"instances:read", "metadata:read"})
READ_OPS = REQUIRED_OPS | {"functions:run", "actions:preview"}


@dataclass(frozen=True)
class ChatAccess:
    owner: str
    version: int
    operations: frozenset[str]
    scope: str
    consumer: bool
    functions: frozenset[str]


def chat_access(service: OntologyService, ctx: AuthContext) -> ChatAccess:
    principal = service.authorize(ctx, "instances:read")
    ops = READ_OPS & principal.operations
    if not REQUIRED_OPS <= ops:
        raise DomainError("OPERATION_FORBIDDEN", "对话需要对象和本体目录读取权限", 403)
    with service.store.read() as db:
        version = head_version(db)
    if principal.role == "consumer" and principal.scope_fingerprint:
        scope = principal.scope or {}
        if not scope.get("objectTypes"):
            raise DomainError("OPERATION_FORBIDDEN", "当前消费范围内没有可查询的对象", 403)
        return ChatAccess(
            principal.token_id,
            version,
            ops,
            principal.scope_fingerprint,
            True,
            frozenset(scope.get("functionSignatures", [])),
        )
    if principal.role != "operator" or "tokens:manage" not in principal.operations:
        raise DomainError("OPERATION_FORBIDDEN", "当前身份不能使用消费范围查询", 403)
    configured = os.environ.get("ONTOLOGY_AGENT_SCOPE")
    scopes = [
        s
        for s in service.scopes(ctx)
        if REQUIRED_OPS <= set(s["operations"])
        and s.get("objectTypes")
        and (not configured or configured in {s["rid"], s["apiName"]})
    ]
    if len(scopes) != 1:
        raise DomainError(
            "AGENT_SCOPE_REQUIRED",
            "请使用绑定范围的消费令牌，或为平台配置唯一的 ONTOLOGY_AGENT_SCOPE",
            403,
        )
    scope = scopes[0]
    return ChatAccess(
        principal.token_id,
        version,
        ops & set(scope["operations"]),
        scope["rid"],
        False,
        frozenset(scope["functionSignatures"]),
    )


@contextmanager
def consumer_access(
    service: OntologyService, ctx: AuthContext, access: ChatAccess
) -> Iterator[tuple[str, str]]:
    if access.consumer:
        assert ctx.token is not None
        yield ctx.token, access.scope
        return
    grant = service.issue_token(
        ctx,
        role="consumer",
        operations=set(access.operations),
        scope_rid=access.scope,
        ttl_seconds=240,
    )
    try:
        effective = service.authorize(AuthContext(grant.secret, ctx.request_id), "instances:read")
        assert effective.scope_fingerprint is not None
        yield grant.secret, effective.scope_fingerprint
    finally:
        # The operator can expire during a turn. The short TTL still caps the delegation.
        try:
            service.revoke_token(ctx, grant.id)
        except DomainError as exc:
            if exc.code != "TOKEN_INVALID":
                raise
