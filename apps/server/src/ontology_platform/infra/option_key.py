"""候选、单项预检与指标比较使用同一个选项标识。解码后仍须重新授权读取。"""

import base64
import json
from uuid import UUID

from . import canonical
from .errors import DomainError


def encode(action: UUID, parameter: str, key: str | int) -> str:
    raw = canonical.encode([str(action), parameter, key])
    token = base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
    if len(token) > 4096:
        raise DomainError("invalid_input", "对象键过长，无法生成选项键。")
    return token


def decode(token: str) -> tuple[UUID, str, str | int]:
    try:
        if not token.isascii() or len(token) > 4096:
            raise ValueError
        action, parameter, key = json.loads(base64.urlsafe_b64decode(token + "=="))
        if (
            not isinstance(action, str)
            or not isinstance(parameter, str)
            or type(key) not in (str, int)
            or encode(UUID(action), parameter, key) != token
        ):
            raise ValueError
        return UUID(action), parameter, key
    except (ValueError, TypeError, RecursionError) as exc:
        raise DomainError("invalid_input", "请重新选择行动候选。") from exc
