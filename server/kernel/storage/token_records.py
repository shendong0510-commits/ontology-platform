"""在 SQLite 中签发、保存并校验令牌的哈希与过期时间。"""

import hashlib
import secrets
import sqlite3
from dataclasses import dataclass, field
from datetime import timedelta
from uuid import uuid4

from .clock import Clock, timestamp
from .errors import DomainError
from .normalization import canonical_json


@dataclass(frozen=True)
class TokenGrant:
    id: str
    secret: str = field(repr=False)
    actor_id: str
    role: str
    operations: frozenset[str]
    expires_at: str


def token_hash(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def insert_token(
    db: sqlite3.Connection,
    clock: Clock,
    profile_id: str,
    actor_id: str,
    role: str,
    operations: set[str] | frozenset[str],
    origin: str,
    *,
    ttl_seconds: int = 28800,
) -> TokenGrant:
    if type(ttl_seconds) is not int or not 1 <= ttl_seconds <= 30 * 86400:
        raise DomainError("SCHEMA_INVALID", "token 有效期须在 1 秒至 30 天之间")
    secret = secrets.token_urlsafe(48)
    token_id = str(uuid4())
    expires = timestamp(lambda: clock() + timedelta(seconds=ttl_seconds))
    db.execute(
        "INSERT INTO tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        (
            token_hash(secret),
            token_id,
            actor_id,
            role,
            canonical_json(sorted(operations)),
            profile_id,
            origin,
            expires,
        ),
    )
    return TokenGrant(token_id, secret, actor_id, role, frozenset(operations), expires)
