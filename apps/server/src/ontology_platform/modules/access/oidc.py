"""使用外部签发方的公钥验证 REST 和 MCP 访问令牌。"""

import asyncio
import re
from dataclasses import dataclass

import httpx2
from joserfc import jwt
from joserfc.errors import InvalidKeyIdError, JoseError
from joserfc.jwk import KeySet

from ...infra.config import IdentitySettings
from ...infra.errors import DomainError


@dataclass(frozen=True)
class Identity:
    issuer: str
    subject: str
    name: str
    email: str | None


class Provider:
    """共享发现文档和验签公钥。"""

    def __init__(
        self, config: IdentitySettings, transport: httpx2.AsyncBaseTransport | None = None
    ) -> None:
        self.config = config
        self.transport = transport
        self.jwks: str | None = None
        self.keys: KeySet | None = None
        self.expires = 0
        self.refresh_after = 0
        self.key_lock = asyncio.Lock()

    async def get(self, url: str) -> httpx2.Response:
        """不跟随发现地址或公钥地址的跳转。"""
        try:
            async with httpx2.AsyncClient(transport=self.transport, trust_env=False) as client:
                return (await client.get(url)).raise_for_status()
        except httpx2.HTTPError:
            raise DomainError("dependency_unavailable") from None

    async def discover(self) -> str:
        """签发方与配置完全相同才采用发现文档。"""
        if self.jwks is None:
            try:
                metadata = (await self.get(self.config.discovery)).json()
                if metadata["issuer"] != self.config.issuer:
                    raise ValueError
                self.jwks = self.config.check_url(metadata["jwks_uri"])
            except KeyError, TypeError, ValueError, AttributeError:
                raise DomainError("dependency_unavailable") from None
        return self.jwks

    async def public_keys(self, now: int, *, unknown: bool = False) -> KeySet:
        """正常缓存至少五分钟。未知密钥触发的额外刷新在并发请求间共用一分钟限额。"""
        async with self.key_lock:
            if (
                self.keys is not None
                and now < self.expires
                and (not unknown or now < self.refresh_after)
            ):
                return self.keys
            if unknown:
                self.refresh_after = now + 60
            response = await self.get(await self.discover())
            try:
                keys = KeySet.import_key_set(response.json())
                if not keys.keys:
                    raise ValueError
            except KeyError, TypeError, ValueError, AttributeError, JoseError:
                raise DomainError("dependency_unavailable") from None
            ttl = re.search(
                r"\bmax-age=(\d{1,10})\b", response.headers.get("cache-control", ""), re.IGNORECASE
            )
            self.keys = keys
            self.expires = now + max(300, int(ttl[1]) if ttl else 0)
            return keys

    async def verify(self, raw: str, audience: str, now: int) -> jwt.Token:
        """限制非对称签名算法，按当前请求时钟校验通用声明。"""
        keys = await self.public_keys(now)
        try:
            try:
                token = jwt.decode(raw, keys, algorithms=self.config.algorithms)
            except InvalidKeyIdError:
                keys = await self.public_keys(now, unknown=True)
                token = jwt.decode(raw, keys, algorithms=self.config.algorithms)
            jwt.JWTClaimsRegistry(
                now=now,
                leeway=60,
                iss={"essential": True, "value": self.config.issuer},
                sub={"essential": True},
                aud={"essential": True, "value": audience},
                exp={"essential": True},
                iat={"essential": True},
            ).validate(token.claims)
            subject = token.claims["sub"]
            if not isinstance(subject, str) or not subject.strip() or "\x00" in subject:
                raise ValueError
            return token
        except JoseError, ValueError, TypeError, KeyError, AttributeError, OverflowError:
            raise DomainError("unauthenticated") from None
