"""签发、交换、撤销本机和消费令牌，记录令牌范围变更。"""

import json
import sqlite3
from dataclasses import asdict
from typing import Any
from uuid import uuid4

from server.kernel.base import ServiceBase
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json
from server.kernel.storage.token_records import TokenGrant, insert_token, token_hash

from .identity import ROLE_OPERATIONS, AuthContext, EntryPoint, Principal
from .scopes import scope_ceiling


class TokenService(ServiceBase):
    def scope_tokens(self, ctx: AuthContext, scope_rid: str) -> list[dict[str, Any]]:
        """Read the server's token impact without returning credentials or ceilings."""
        with self.store.read() as db:
            self._auth(db, ctx, "tokens:manage")
            scope = db.execute(
                "SELECT rid FROM resources WHERE rid=? AND kind='scope'", (scope_rid,)
            ).fetchone()
            if scope is None:
                raise DomainError("RESOURCE_NOT_FOUND", "范围不存在", 404)
            rows = db.execute(
                "SELECT t.id,t.expires_at,t.revoked_at,a.actor_id,a.time,a.operation "
                "FROM token_scopes s JOIN tokens t ON t.id=s.token_id "
                "LEFT JOIN audit_events a ON a.id=(SELECT id FROM audit_events "
                "WHERE target=t.id AND operation IN ('tokenIssued','tokenRotated') "
                "ORDER BY time,id LIMIT 1) WHERE s.scope_rid=? "
                "ORDER BY a.time DESC,t.id",
                (scope_rid,),
            ).fetchall()
            now = timestamp(self.clock)
            return [
                {
                    "tokenId": row["id"],
                    "scopeRid": scope_rid,
                    "createdBy": row["actor_id"],
                    "creation": "rotation" if row["operation"] == "tokenRotated" else "issue",
                    "createdAt": row["time"],
                    "expiresAt": row["expires_at"],
                    "revokedAt": row["revoked_at"],
                    "status": (
                        "revoked"
                        if row["revoked_at"]
                        else "expired"
                        if row["expires_at"] <= now
                        else "active"
                    ),
                }
                for row in rows
            ]

    def create_profile(self, ctx: AuthContext, profile_id: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "profiles:create")
            bootstrap = self.store.manager.create_profile(profile_id)
            self._audit(db, ctx, principal, "profileCreated", profile_id)
            return {"profileId": profile_id, "bootstrapToken": bootstrap}

    def exchange_bootstrap(self, bootstrap_token: str) -> dict[str, TokenGrant]:
        with self.store.transaction() as db:
            row = db.execute(
                "SELECT * FROM tokens WHERE token_hash=?", (token_hash(bootstrap_token),)
            ).fetchone()
            if (
                row is None
                or row["role"] != "bootstrap"
                or row["revoked_at"] is not None
                or row["profile_id"] != self.store.profile_id
                or row["expires_at"] <= timestamp(self.clock)
            ):
                raise DomainError("TOKEN_INVALID", "引导凭据无效、已用或过期", 401)
            db.execute(
                "UPDATE tokens SET revoked_at=? WHERE token_hash=?",
                (timestamp(self.clock), token_hash(bootstrap_token)),
            )
            grants = self._workspace_grants(db)
            self._audit(
                db,
                AuthContext(None),
                Principal(row["id"], "local-owner", "bootstrap", frozenset(), "human"),
                "bootstrapExchanged",
                self.store.profile_id,
            )
        return grants

    def _workspace_grants(self, db: sqlite3.Connection) -> dict[str, TokenGrant]:
        return {
            role: insert_token(
                db,
                self.clock,
                self.store.profile_id,
                self._owner_actor(db, role),
                role,
                ROLE_OPERATIONS[role],
                "human",
            )
            for role in ("operator", "reviewer")
        }

    def open_local_session(self, request_id: str) -> dict[str, TokenGrant]:
        """为标签页签发一对凭据，并限制可同时使用的本机会话数。"""
        with self.store.transaction() as db:
            self._session_table(db)
            grants = self._workspace_grants(db)
            db.execute(
                "INSERT INTO local_sessions(operator_id, reviewer_id) VALUES (?,?)",
                (grants["operator"].id, grants["reviewer"].id),
            )
            db.execute(
                "DELETE FROM local_sessions WHERE NOT EXISTS "
                "(SELECT 1 FROM tokens WHERE id IN (operator_id,reviewer_id) "
                "AND revoked_at IS NULL AND expires_at>?)",
                (timestamp(self.clock),),
            )
            expired = db.execute(
                "SELECT operator_id,reviewer_id FROM local_sessions "
                "ORDER BY rowid DESC LIMIT -1 OFFSET 8"
            ).fetchall()
            for op, reviewer in expired:
                self._revoke_session(db, op, reviewer)
            self._audit(
                db,
                AuthContext(None, request_id),
                Principal("local-session", "local-owner", "bootstrap", frozenset(), "human"),
                "localWorkspaceOpened",
                self.store.profile_id,
            )
            return grants

    @staticmethod
    def _session_table(db: sqlite3.Connection) -> None:
        db.execute(
            "CREATE TABLE IF NOT EXISTS local_sessions (operator_id TEXT UNIQUE NOT NULL, "
            "reviewer_id TEXT UNIQUE NOT NULL)"
        )

    def _revoke_session(self, db: sqlite3.Connection, operator: str, reviewer: str) -> None:
        db.execute(
            "UPDATE tokens SET revoked_at=? WHERE id IN (?,?) AND revoked_at IS NULL",
            (timestamp(self.clock), operator, reviewer),
        )
        db.execute("DELETE FROM local_sessions WHERE operator_id=?", (operator,))

    def close_local_session(self, ctx: AuthContext) -> None:
        with self.store.transaction() as db:
            actor = self._auth(db, ctx, None)
            self._session_table(db)
            pair = db.execute(
                "SELECT operator_id,reviewer_id FROM local_sessions "
                "WHERE operator_id=? OR reviewer_id=?",
                (actor.token_id, actor.token_id),
            ).fetchone()
            if not pair or actor.source != "human":
                raise DomainError("LOCAL_SESSION_REQUIRED", "请使用当前标签页的本机凭据", 403)
            self._revoke_session(db, *pair)
            self._audit(db, ctx, actor, "localWorkspaceClosed", self.store.profile_id)

    @staticmethod
    def _owner_actor(db: Any, role: str) -> str:
        # Recovery keeps authorship usable after revoking every old credential.
        previous = db.execute(
            "SELECT actor_id FROM tokens WHERE role=? AND origin='human' ORDER BY rowid LIMIT 1",
            (role,),
        ).fetchone()
        return str(previous[0]) if previous else str(uuid4())

    def whoami(self, ctx: AuthContext) -> dict[str, Any]:
        with self.store.read() as db:
            principal = self._auth(db, ctx, None)
            return {
                **asdict(principal),
                "operations": sorted(principal.operations),
                "profileId": self.store.profile_id,
            }

    def rotate_token(self, ctx: AuthContext, *, ttl_seconds: int = 28800) -> TokenGrant:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, None)
            # Rotation preserves the original channel as well as the effective capability ceiling.
            row = db.execute(
                "SELECT origin FROM tokens WHERE id=?", (principal.token_id,)
            ).fetchone()
            grant = insert_token(
                db,
                self.clock,
                self.store.profile_id,
                principal.actor_id,
                principal.role,
                principal.operations,
                row[0],
                ttl_seconds=ttl_seconds,
            )
            self._session_table(db)
            for field in ("operator_id", "reviewer_id"):
                db.execute(
                    f"UPDATE local_sessions SET {field}=? WHERE {field}=?",
                    (grant.id, principal.token_id),
                )
            assigned = db.execute(
                "SELECT scope_rid,ceiling_json FROM token_scopes WHERE token_id=?",
                (principal.token_id,),
            ).fetchone()
            if assigned:
                db.execute("INSERT INTO token_scopes VALUES (?,?,?)", (grant.id, *assigned))
            db.execute(
                "UPDATE tokens SET revoked_at=? WHERE id=?",
                (timestamp(self.clock), principal.token_id),
            )
            self._audit(db, ctx, principal, "tokenRotated", grant.id)
        return grant

    def issue_token(
        self,
        ctx: AuthContext,
        *,
        role: str,
        operations: set[str],
        origin: EntryPoint = EntryPoint.HUMAN,
        ttl_seconds: int = 28800,
        scope_rid: str | None = None,
    ) -> TokenGrant:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "tokens:manage")
            allowed = ROLE_OPERATIONS.get(role)
            if (
                allowed is None
                or role not in {"operator", "modelerMcp", "consumer"}
                or not operations <= allowed
                or not operations <= principal.operations
                or origin not in {EntryPoint.HUMAN, EntryPoint.LLM, EntryPoint.MCP}
                or (
                    origin in {EntryPoint.LLM, EntryPoint.MCP}
                    and not operations <= ROLE_OPERATIONS["modelerMcp"]
                )
            ):
                raise DomainError("OPERATION_FORBIDDEN", "不能发放超出自身或角色上限的能力", 403)
            scope = None
            if role == "consumer":
                row = db.execute(
                    "SELECT document_json FROM resources WHERE rid=? "
                    "AND kind='scope' AND deleted=0",
                    (scope_rid,),
                ).fetchone()
                if row is None:
                    raise DomainError("SCOPE_REQUIRED", "消费凭据必须绑定已合并的可见范围")
                scope = json.loads(row[0])
                if not operations <= set(scope["operations"]):
                    raise DomainError("OPERATION_FORBIDDEN", "发放操作超出当前可见范围", 403)
            elif scope_rid is not None:
                raise DomainError("SCHEMA_INVALID", "建模身份不接受消费范围")
            grant = insert_token(
                db,
                self.clock,
                self.store.profile_id,
                str(uuid4()),
                role,
                operations,
                (
                    EntryPoint.MCP.value
                    if role == "modelerMcp" and origin == EntryPoint.HUMAN
                    else origin.value
                ),
                ttl_seconds=ttl_seconds,
            )
            if scope is not None:
                db.execute(
                    "INSERT INTO token_scopes VALUES (?,?,?)",
                    (grant.id, scope["rid"], canonical_json(scope_ceiling(scope))),
                )
            self._audit(db, ctx, principal, "tokenIssued", grant.id)
        return grant

    def revoke_token(self, ctx: AuthContext, token_id: str) -> None:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "tokens:manage")
            row = db.execute("SELECT id FROM tokens WHERE id=?", (token_id,)).fetchone()
            if row is None:
                raise DomainError("RESOURCE_NOT_FOUND", "token 不存在", 404)
            db.execute(
                "UPDATE tokens SET revoked_at=COALESCE(revoked_at, ?) WHERE id=?",
                (timestamp(self.clock), token_id),
            )
            self._audit(db, ctx, principal, "tokenRevoked", token_id)
