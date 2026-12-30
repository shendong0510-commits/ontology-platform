"""校验令牌后在同一平台库快照内查成员、消费应用和权限。"""

import re
from typing import Literal, Protocol

from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import ApplicationAccess, ReadVersion, RequestContext
from ...infra.errors import DomainError
from .facts import load
from .identity import find
from .oidc import Identity, Provider


class ApplicationResolver(Protocol):
    """消费应用模块负责将客户端解析为在用状态和已开放的资源操作。"""

    async def __call__(
        self, conn: AsyncConnection, client_id: str, /
    ) -> ApplicationAccess | None: ...


async def unregistered(conn: AsyncConnection, client_id: str) -> ApplicationAccess | None:
    return None


async def bearer(
    provider: Provider | None,
    headers: list[str],
    protocol: Literal["mcp", "api/v1"],
    now: int,
    resolve: ApplicationResolver,
) -> ReadVersion:
    """公钥和令牌在开数据库事务前校验。Authorization 头无效时不回退到网页身份。"""
    if provider is None or len(headers) != 1:
        raise DomainError("unauthenticated")
    match = re.fullmatch(
        r"Bearer +([\w-]+\.[\w-]+\.[\w-]+)", headers[0], flags=re.ASCII | re.IGNORECASE
    )
    if not match:
        raise DomainError("unauthenticated")
    token = await provider.verify(match[1], provider.config.resource(protocol), now)
    claims = token.claims
    kind = claims.get("typ")
    client = claims.get("azp", claims.get("client_id"))
    scopes = claims.get("scope", "")
    if (
        kind == "ID"
        or (
            token.header.get("typ") not in ("at+jwt", "application/at+jwt")
            and kind not in provider.config.access_types
        )
        or not isinstance(client, str)
        or not client.strip()
        or "\x00" in client
        or claims.get("client_id", client) != client
        or not isinstance(scopes, str)
    ):
        raise DomainError("unauthenticated")
    user = Identity(provider.config.issuer, claims["sub"], "", None)
    permissions = frozenset(scopes.split(" "))

    async def read(conn: AsyncConnection, ctx: RequestContext) -> int:
        binding = await find(conn, user)
        if binding is None or binding.status == "pending":
            raise DomainError("not_a_member")
        if binding.status != "active" or "platform:read" not in permissions:
            raise DomainError("forbidden")
        app = await resolve(conn, client)
        if not app or not app.active:
            raise DomainError("forbidden")
        if app.valid_after is not None and claims["iat"] <= app.valid_after:
            raise DomainError("forbidden")
        ctx.application = app.id
        ctx.authorization = app
        ctx.scopes = permissions
        ctx.client_id = client
        return await load(conn, ctx, binding.member)

    return read
