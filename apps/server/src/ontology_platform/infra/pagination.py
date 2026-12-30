"""签发分页位置，按相同的方向和空值顺序构造平台库续页条件。"""

import base64
import hashlib
import hmac
import json
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from pydantic import SecretStr
from sqlalchemy import ColumnElement, and_, false, or_

from .canonical import digest, encode
from .config import CursorKeys
from .context import RequestContext
from .errors import DomainError

_LIFETIME = timedelta(minutes=15)
_LIMIT = 4096


def _b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _key(secret: SecretStr) -> tuple[str, bytes]:
    raw = bytes.fromhex(secret.get_secret_value())
    return hashlib.sha256(raw).hexdigest()[:16], raw


def _invalid(reason: str) -> DomainError:
    return DomainError("invalid_cursor", f"游标{reason}，请从第一页重新查询。")


type Values = list[Any]
type Lookup = Callable[[Any], Awaitable[Values | None]]


@dataclass(frozen=True)
class Cursor:
    """排序值必须是 JSON 值，最后一列必须是稳定且非空的唯一键。"""

    context: RequestContext
    keys: CursorKeys
    query: object
    manifest: str | None = None

    def _binding(self) -> dict[str, object]:
        ctx = self.context
        return {
            "actor": str(ctx.actor),
            "application": str(ctx.application),
            "generation": ctx.authz_generation,
            "release": ctx.release,
            "manifest": self.manifest,
            "query": digest(self.query),
        }

    def issue(self, values: Values) -> str:
        """尝试放入全部排序值。超出上限时只存最后一列。"""
        kid, key = _key(self.keys.current)
        fields = {
            "v": 1,
            "kid": kid,
            "exp": int((self.context.clock() + _LIFETIME).timestamp()),
            "bind": self._binding(),
        }
        for position in ({"values": values}, {"pk": values[-1]}):
            body = _b64(encode({**fields, **position}))
            token = body + "." + _b64(hmac.digest(key, body.encode(), "sha256"))
            if len(token) <= _LIMIT:
                return token
        raise DomainError("invalid_input", "主键过长，无法生成游标。")

    async def read(self, token: str, lookup: Lookup | None = None) -> Values:
        """先验证签名和读取范围，只有签名有效的短位置才允许回查清单。"""
        if len(token) > _LIMIT or not token.isascii():
            raise _invalid("格式错误")
        now = self.context.clock()
        body, _, signature = token.partition(".")
        keys = [_key(self.keys.current)]
        if self.keys.previous and self.keys.rotated_at and now < self.keys.rotated_at + _LIFETIME:
            keys.append(_key(self.keys.previous))
        kid = next(
            (
                name
                for name, key in keys
                if hmac.compare_digest(_b64(hmac.digest(key, body.encode(), "sha256")), signature)
            ),
            None,
        )
        if not kid:
            raise _invalid("签名不符")
        data = json.loads(base64.urlsafe_b64decode(body + "=="))
        if data["v"] != 1 or data["kid"] != kid:
            raise _invalid("版本不符")
        if data["exp"] <= now.timestamp():
            raise _invalid("已过期")
        names = {
            "actor": "调用人",
            "application": "应用",
            "generation": "授权代次",
            "release": "发布号",
            "manifest": "读取清单",
            "query": "查询条件",
        }
        for field, expected in self._binding().items():
            if data["bind"][field] != expected:
                raise _invalid("绑定的" + names[field] + "已变化")
        if "values" in data:
            return list(data["values"])
        values = await lookup(data["pk"]) if lookup else None
        if not values or values[-1] != data["pk"]:
            raise DomainError("snapshot_expired")
        return values

    def page(
        self, rows: list[dict[str, Any]], size: int | None, fields: Sequence[str]
    ) -> dict[str, Any]:
        """查询取 page_size + 1 行，额外一行仅用于判断是否有下一页。"""
        limit = page_size(size)
        page: dict[str, Any] = {"items": rows[:limit]}
        if len(rows) > limit:
            page["next"] = self.issue([rows[limit - 1][field] for field in fields])
        return page


def page_size(requested: int | None = None) -> int:
    if requested is None:
        return 50
    if requested < 1:
        raise DomainError("invalid_input", "每页至少一条。")
    return min(requested, 200)


@dataclass(frozen=True)
class Sort:
    column: ColumnElement[Any]
    descending: bool = False

    def order(self) -> ColumnElement[Any]:
        return (self.column.desc() if self.descending else self.column.asc()).nulls_last()


def after(sort: Sequence[Sort], values: Values) -> ColumnElement[bool]:
    """逐列构造「前面相等、当前严格靠后」。NULL 后面只能靠下一列区分。"""
    prefix: list[ColumnElement[bool]] = []
    branches: list[ColumnElement[bool]] = []
    for spec, value in zip(sort, values, strict=True):
        col = spec.column
        if value is None:
            prefix.append(col.is_(None))
        else:
            later = col < value if spec.descending else col > value
            branches.append(and_(*prefix, or_(later, col.is_(None))))
            prefix.append(col == value)
    return or_(false(), *branches)
