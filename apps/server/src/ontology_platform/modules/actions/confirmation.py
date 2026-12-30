"""确认绑定行动本身的版本和单个目标的编辑序号，其他定义或对象更新不使其失效。"""

from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from uuid import UUID, uuid7

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor


@dataclass(frozen=True)
class Confirmation:
    id: UUID
    created_key: str | None
    expires_at: datetime
    last_edit: int | None


@dataclass(frozen=True)
class Intent:
    """签名先绑定输入和版本，目标序号在对象加锁后与签名声明另行核对。"""

    action: str
    api_name: str
    version: int
    condition_version: int
    parameters: Data
    object_key: str | int
    last_edit: int | None

    def _signer(self, ctx: RequestContext, keys: CursorKeys) -> Cursor:
        # 仅使用签名游标的身份绑定、密钥轮换和过期检查。参数与目标只进入摘要。
        binding = [
            self.action,
            self.api_name,
            self.condition_version,
            self.parameters,
            self.object_key,
        ]
        return Cursor(replace(ctx, release=self.version), keys, binding, "action.confirmation.v2")

    def issue(self, ctx: RequestContext, keys: CursorKeys, created_key: str | None) -> Data:
        instant = ctx.clock().replace(microsecond=0)
        expires = (instant + timedelta(minutes=15)).isoformat()
        signer = self._signer(replace(ctx, clock=lambda: instant), keys)
        claims = {
            "id": str(uuid7()),
            "created": created_key,
            "expires": expires,
            "lastEdit": self.last_edit,
        }
        return {"confirmation": signer.issue([claims]), "confirmationExpiresAt": expires}

    async def verify(self, ctx: RequestContext, keys: CursorKeys, token: str) -> Confirmation:
        confirmation = await self.verify_inputs(ctx, keys, token)
        if self.last_edit != confirmation.last_edit:
            raise DomainError("confirmation_invalid")
        return confirmation

    async def verify_inputs(
        self, ctx: RequestContext, keys: CursorKeys, token: str
    ) -> Confirmation:
        """提交时先核输入，只有成功验签后才能使用新键和预检序号。"""
        try:
            (claims,) = await self._signer(ctx, keys).read(token)
        except DomainError as exc:
            raise DomainError("confirmation_invalid") from exc
        return Confirmation(
            UUID(claims["id"]),
            claims["created"],
            datetime.fromisoformat(claims["expires"]),
            claims["lastEdit"],
        )
