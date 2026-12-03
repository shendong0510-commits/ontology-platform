"""认证档案凭据，求得角色和范围允许的当前权限。"""

import json
import sqlite3
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any
from uuid import uuid4

from server.kernel.storage.clock import Clock, timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json
from server.kernel.storage.token_records import token_hash

from .scopes import CONSUMER_OPERATIONS, effective_scope


class EntryPoint(StrEnum):
    HUMAN = "human"
    GRAPH = "graph"
    IMPORT = "import"
    LLM = "llm"
    MCP = "mcp"


OPERATOR_MANAGEMENT = frozenset({"models:publish", "profiles:configure", "work:delete"})

ROLE_OPERATIONS: dict[str, frozenset[str]] = {
    "consumer": CONSUMER_OPERATIONS,
    "operator": frozenset(
        {
            "profiles:list",
            "profiles:create",
            *OPERATOR_MANAGEMENT,
            "metadata:read",
            "instances:read",
            "functions:run",
            "actions:validate",
            "actions:preview",
            "actions:propose",
            "actions:read",
            "actions:execute",
            "actions:undo",
            "models:read",
            "models:propose",
            "models:validate",
            "models:export",
            "assets:read",
            "rules:read",
            "rules:run",
            "layouts:read",
            "layouts:write",
            "tokens:manage",
            "providers:manage",
            "jobs:manage",
        }
    ),
    "reviewer": frozenset(
        {
            "profiles:list",
            "models:read",
            "models:approve",
            "models:merge",
            "rules:read",
            "actions:read",
            "actions:approve",
            "layouts:read",
            "layouts:write",
        }
    ),
    "modelerMcp": frozenset({"metadata:read", "models:read", "models:propose", "models:validate"}),
}


@dataclass(frozen=True)
class AuthContext:
    token: str | None = field(repr=False)
    request_id: str = field(default_factory=lambda: str(uuid4()))


@dataclass(frozen=True)
class Principal:
    token_id: str
    actor_id: str
    role: str
    operations: frozenset[str]
    source: str
    scope: dict[str, Any] | None = field(default=None, repr=False)
    scope_fingerprint: str | None = None


def migrate_publish_policy(db: sqlite3.Connection) -> None:
    if db.execute("SELECT 1 FROM profile_meta WHERE key='publishPolicy'").fetchone():
        return
    # 即使送审的草稿后来被删除，审计仍保留其送审记录。
    governed = db.execute(
        "SELECT (SELECT value FROM profile_meta WHERE key='ontologyVersion') != '0' "
        "OR EXISTS(SELECT 1 FROM ontology_commits) OR EXISTS(SELECT 1 FROM proposals) "
        "OR EXISTS(SELECT 1 FROM audit_events "
        "WHERE operation IN ('reviewRequested','merged','publishedDirect'))"
    ).fetchone()[0]
    db.execute(
        "INSERT INTO profile_meta VALUES ('publishPolicy',?)",
        ("reviewed" if governed else "direct",),
    )
    permissions = ROLE_OPERATIONS["operator"]
    db.execute(
        "UPDATE tokens SET operations_json=? WHERE role='operator' AND origin='human' "
        "AND operations_json=? AND actor_id=(SELECT actor_id FROM tokens WHERE role='operator' "
        "AND origin='human' ORDER BY rowid LIMIT 1)",
        (
            canonical_json(sorted(permissions)),
            canonical_json(sorted(permissions - OPERATOR_MANAGEMENT)),
        ),
    )


def authenticate(
    db: sqlite3.Connection,
    clock: Clock,
    profile_id: str,
    ctx: AuthContext,
    entry: EntryPoint,
    operation: str | None = None,
) -> Principal:
    if not isinstance(ctx.token, str) or not ctx.token or len(ctx.token) > 1024:
        raise DomainError("TOKEN_INVALID", "token 缺失或无效", 401)
    row = db.execute("SELECT * FROM tokens WHERE token_hash=?", (token_hash(ctx.token),)).fetchone()
    return principal_from_token_row(db, clock, profile_id, row, entry, operation)


def principal_from_token_row(
    db: sqlite3.Connection,
    clock: Clock,
    profile_id: str,
    row: sqlite3.Row | None,
    entry: EntryPoint,
    operation: str | None,
) -> Principal:
    """Resolve today's grant for a credential already identified by trusted server state."""
    if (
        row is None
        or row["profile_id"] != profile_id
        or row["revoked_at"] is not None
        or row["expires_at"] <= timestamp(clock)
        or row["role"] == "bootstrap"
    ):
        raise DomainError("TOKEN_INVALID", "token 已过期、撤销或不属于此档案", 401)
    operations = frozenset(json.loads(row["operations_json"])) & ROLE_OPERATIONS.get(
        row["role"], frozenset()
    )
    source = entry.value if entry in {EntryPoint.MCP, EntryPoint.LLM} else row["origin"]
    if source == "human":
        source = entry.value
    if source in {"mcp", "llm"}:
        # The consume transport is a scoped consumer channel, including instance reads.
        # Machine-sourced reviewers/operators still cannot acquire approval or merge.
        operations &= ROLE_OPERATIONS["consumer" if row["role"] == "consumer" else "modelerMcp"]
    scope = None
    scope_hash = None
    if row["role"] == "consumer":
        scope, scope_hash, scope_ops = effective_scope(db, row["id"])
        operations &= scope_ops
    if operation is not None and operation not in operations:
        raise DomainError("OPERATION_FORBIDDEN", "此 token 未获授该操作能力", 403)
    return Principal(row["id"], row["actor_id"], row["role"], operations, source, scope, scope_hash)
