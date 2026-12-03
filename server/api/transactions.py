"""执行接口事务并记录幂等写入回执。"""

import json
import sqlite3
from collections.abc import Callable
from typing import Any

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.storage.api_storage import ensure_api_schema
from server.kernel.storage.normalization import canonical_json, fingerprint, normalize
from server.kernel.storage.profile_store import head_version
from server.kernel.storage.token_records import token_hash


def _response_data(operation: str, data: Any) -> Any:
    # Services have already distinguished identifiers from ordinary text using their schema.
    result = normalize(data, metadata_aliases=False, preserve_text=True)
    if operation == "assets:read" and isinstance(data, dict):
        # Physical workbook labels must round trip even when a logical column has an NFKC alias.
        def preserve(source: dict[str, Any], target: dict[str, Any]) -> None:
            if source.get("sourceKind") == "uploadedFile":
                for key in ("sourceHeaders", "sheet"):
                    if key in source:
                        target[key] = source[key]

        preserve(data, result)
        if "assetId" not in data:
            for source, target in zip(data.get("items", ()), result.get("items", ()), strict=True):
                preserve(source, target)
    return result


def execute(
    service: OntologyService,
    ctx: AuthContext,
    operation: str,
    action: Callable[[], Any],
    *,
    idempotency_key: str | None = None,
    idempotency_scope: str = "",
    body: dict[str, Any] | None = None,
    read_first: bool = False,
) -> dict[str, Any]:
    def perform(db: sqlite3.Connection) -> tuple[dict[str, Any], DomainError | None]:
        principal = service.authorize(ctx, operation)
        ensure_api_schema(db)
        body_hash = fingerprint(body or {})
        if idempotency_key is not None:
            if not 1 <= len(idempotency_key) <= 200:
                raise DomainError("SCHEMA_INVALID", "Idempotency-Key 长度必须为 1–200")
            key_hash = token_hash(idempotency_key)
            row = db.execute(
                "SELECT body_hash, result_json FROM api_idempotency WHERE "
                "token_id=? AND operation=? AND key_hash=?",
                (principal.token_id, idempotency_scope, key_hash),
            ).fetchone()
            if row is not None:
                if row[0] != body_hash:
                    raise DomainError("IDEMPOTENCY_CONFLICT", "此幂等键已用于另一份请求内容", 409)
                cached: dict[str, Any] = json.loads(row[1])
                return cached, None
        try:
            data = action()
        except DomainError as exc:
            # Stale/invalid domain refusals have already committed their inner savepoint.
            return {}, exc
        else:
            result = {
                "data": _response_data(operation, data),
                "readContext": {
                    "profileId": service.store.profile_id,
                    "ontologyVersion": head_version(db),
                },
                "warnings": [],
            }
            # A scoped catalog read can identify its own scope without sampling a business row.
            if operation == "metadata:read" and principal.scope_fingerprint:
                result["readContext"]["scopeFingerprint"] = principal.scope_fingerprint
            if isinstance(data, dict) and isinstance(data.get("readContext"), dict):
                read_context = normalize(data["readContext"])
                result["readContext"] = read_context
                if read_context.get("asOfBasis") == "unknown":
                    result["warnings"].append(
                        {"code": "SOURCE_TIME_UNKNOWN", "message": "来源数据时点未知"}
                    )
            if idempotency_key is not None:
                db.execute(
                    "INSERT INTO api_idempotency VALUES (?, ?, ?, ?, ?)",
                    (
                        principal.token_id,
                        idempotency_scope,
                        key_hash,
                        body_hash,
                        json.dumps(result, ensure_ascii=False)
                        if operation == "assets:read"
                        else canonical_json(result, preserve_text=True),
                    ),
                )
            return result, None

    result, error = service.store.request_transaction(
        perform, read_first=read_first and idempotency_key is None
    )
    if error:
        raise error
    return result
