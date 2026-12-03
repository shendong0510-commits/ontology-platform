"""管理模型提供方的配置，并按需检查 HTTP JSON 接口。"""

import asyncio
import json
import os
import sqlite3
from typing import Any, Protocol

import httpx
from pydantic import ValidationError

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.storage.model_storage import (
    ACTIVE_JOB_STATES,
    all_records,
    ensure_schema,
    load,
    save,
)
from server.kernel.storage.normalization import fingerprint, parse_json

from .contracts import (
    MAX_OUTPUT_BYTES,
    MOCK_NOTICE,
    ProviderConfig,
    ProviderTestReply,
    output_schema,
)


def default_mock() -> dict[str, Any]:
    return ProviderConfig(
        id="mock", kind="mock", model="fixed-examples", adapterVersion="mock-v1"
    ).model_dump()


def masked(config: dict[str, Any]) -> dict[str, Any]:
    return {
        **config,
        "configVersion": fingerprint(config),
        "api_key_env": "***" if config.get("api_key_env") else None,
        "local_secret_ref": "***" if config.get("local_secret_ref") else None,
        "secretStatus": "not-used" if config["kind"] == "mock" else "configured",
        "generationEnabled": config["kind"] == "mock",
        "notice": MOCK_NOTICE
        if config["kind"] == "mock"
        else "通用 httpJson 协议；未核实厂商兼容性；仅支持连接测试",
    }


def job_config_snapshot(config: dict[str, Any]) -> dict[str, Any]:
    # Job readers may lack provider administration rights. Keep the settings that
    # describe generation, leaving endpoint addresses and credential references private.
    fields = ("id", "kind", "model", "adapterVersion", "parameters", "timeoutSeconds")
    return {key: config[key] for key in fields}


def load_provider(db: sqlite3.Connection, identity: str) -> dict[str, Any]:
    return default_mock() if identity == "mock" else load(db, "model_providers", identity)


def provider(service: OntologyService, ctx: AuthContext, identity: str) -> dict[str, Any]:
    with service.store.transaction() as db:
        service.authorize(ctx, "providers:manage")
        ensure_schema(db)
        return load_provider(db, identity)


def providers(service: OntologyService, ctx: AuthContext) -> list[dict[str, Any]]:
    with service.store.transaction() as db:
        service.authorize(ctx, "providers:manage")
        ensure_schema(db)
        return [
            masked(default_mock()),
            *[masked(item) for item in all_records(db, "model_providers")],
        ]


def configure(
    service: OntologyService, ctx: AuthContext, identity: str, data: dict[str, Any]
) -> dict[str, Any]:
    config = ProviderConfig.model_validate(data).model_dump()
    config["parameters"] = {
        key: value for key, value in config["parameters"].items() if value is not None
    }
    if identity != config["id"]:
        raise DomainError("SCHEMA_INVALID", "路径和配置 id 必须一致")
    if identity == "mock":
        raise DomainError("MODEL_PROVIDER_BUILTIN", "内置 mock 固定且不可覆盖；可另建配置", 409)
    with service.store.transaction() as db:
        principal = service.authorize(ctx, "providers:manage")
        ensure_schema(db)
        save(db, "model_providers", config)
        service._audit(
            db, ctx, principal, "modelProviderConfigured", identity, digest=fingerprint(config)
        )
    return masked(config)


def _removal_impact(db: sqlite3.Connection, identity: str) -> dict[str, Any]:
    config = load_provider(db, identity)
    counts = db.execute(
        "SELECT json_extract(document_json, '$.state'), COUNT(*) FROM model_jobs "
        "WHERE json_extract(document_json, '$.providerId') = ? GROUP BY 1",
        (identity,),
    ).fetchall()
    total = sum(count for _, count in counts)
    active = sum(count for state, count in counts if state in ACTIVE_JOB_STATES)
    reason = None
    if identity == "mock":
        reason = "MODEL_PROVIDER_BUILTIN"
    elif active:
        reason = "MODEL_PROVIDER_IN_USE"
    return {
        "providerId": identity,
        "configVersion": fingerprint(config),
        "referencedJobCount": total,
        "activeJobCount": active,
        "historicalJobCount": total - active,
        "canRemove": reason is None,
        "blockedReason": reason,
    }


def removal_impact(service: OntologyService, ctx: AuthContext, identity: str) -> dict[str, Any]:
    with service.store.transaction() as db:
        service.authorize(ctx, "providers:manage")
        ensure_schema(db)
        return _removal_impact(db, identity)


def remove_provider(
    service: OntologyService, ctx: AuthContext, identity: str, expected_version: str | None
) -> dict[str, Any]:
    with service.store.transaction() as db:
        principal = service.authorize(ctx, "providers:manage")
        ensure_schema(db)
        impact = _removal_impact(db, identity)
        if impact["blockedReason"] == "MODEL_PROVIDER_BUILTIN":
            raise DomainError("MODEL_PROVIDER_BUILTIN", "内置 mock 必须保留", 409, [impact])
        if impact["blockedReason"] == "MODEL_PROVIDER_IN_USE":
            raise DomainError(
                "MODEL_PROVIDER_IN_USE", "仍有任务使用此提供方，请等待或取消后重试", 409, [impact]
            )
        if expected_version is not None and impact["configVersion"] != expected_version:
            raise DomainError(
                "MODEL_PROVIDER_CHANGED", "提供方配置已变更，请重新确认移除影响", 409, [impact]
            )
        db.execute("DELETE FROM model_providers WHERE id=?", (identity,))
        service._audit(
            db, ctx, principal, "modelProviderRemoved", identity, digest=impact["configVersion"]
        )
        return {**impact, "removed": True}


def runtime_secret(service: OntologyService, config: dict[str, Any]) -> str:
    # This function is never called by mock, configuration, list/detail, export or jobs.
    if config.get("api_key_env"):
        secret = os.environ.get(config["api_key_env"], "")
    else:
        filename, entry = config["local_secret_ref"].split("#")
        directory = service.store.directory / "secrets"
        path = directory / filename
        if (
            directory.is_symlink()
            or directory.resolve() != service.store.directory.resolve() / "secrets"
            or path.is_symlink()
            or path.resolve().parent != directory.resolve()
        ):
            raise DomainError(
                "MODEL_SECRET_UNAVAILABLE", "本地秘密引用不可用；请由本机所有者检查", 409
            )
        try:
            with path.open("rb") as source:
                content = source.read(16385)
            if len(content) > 16384:
                raise ValueError("oversized secret file")

            def secret_pairs(items: list[tuple[str, Any]]) -> dict[str, Any]:
                result: dict[str, Any] = {}
                for key, value in items:
                    if key in result:
                        raise ValueError("duplicate secret entry")
                    result[key] = value
                return result

            # Secrets are byte-sensitive: ontology NFKC normalization must never
            # turn an invalid Unicode credential into a different valid token.
            data = json.loads(content.decode("utf-8"), object_pairs_hook=secret_pairs)
            secret = data.get(entry, "") if isinstance(data, dict) else ""
        except (OSError, ValueError, UnicodeError, RecursionError, DomainError):
            raise DomainError(
                "MODEL_SECRET_UNAVAILABLE", "本地秘密引用不可用；请由本机所有者检查", 409
            ) from None
    if (
        not isinstance(secret, str)
        or not secret
        or len(secret) > 4096
        or any(ord(c) < 33 or ord(c) > 126 for c in secret)
    ):
        raise DomainError(
            "MODEL_SECRET_UNAVAILABLE", "秘密缺失或格式无效；请由本机所有者检查引用", 409
        )
    return secret


class ProviderAdapter(Protocol):
    async def generate(self, config: dict[str, Any], prompt: dict[str, Any]) -> str: ...


class HttpJsonAdapter:
    async def generate(self, config: dict[str, Any], prompt: dict[str, Any]) -> str:
        raise DomainError(
            "PROVIDER_GENERATION_DISABLED",
            "暂不支持用 httpJson 生成任务；可测试协议或改用固定 mock",
            409,
        )

    async def test(self, service: OntologyService, config: dict[str, Any]) -> None:
        secret = runtime_secret(service, config)

        async def exchange() -> None:
            async with httpx.AsyncClient(
                trust_env=False, follow_redirects=False, timeout=config["timeoutSeconds"]
            ) as client:
                async with client.stream(
                    "POST",
                    config["base_url"],
                    headers={"Authorization": "Bearer " + secret, "Accept-Encoding": "identity"},
                    json={
                        "adapterVersion": config["adapterVersion"],
                        "purpose": "test",
                        "model": config["model"],
                        "parameters": config["parameters"],
                        "prompt": {
                            "system": "仅测试通用协议，不生成或发布定义",
                            "task": "test",
                            "data": {},
                        },
                        "outputSchema": output_schema(),
                    },
                ) as response:
                    if response.status_code != 200:
                        raise DomainError(
                            "MODEL_PROVIDER_UNAVAILABLE",
                            "提供方拒绝协议测试；检查配置，或改用 mock",
                            502,
                        )
                    if (
                        response.headers.get("content-type", "").split(";", 1)[0]
                        != "application/json"
                    ):
                        raise DomainError(
                            "MODEL_PROVIDER_PROTOCOL",
                            "提供方未返回 application/json；检查适配协议",
                            502,
                        )
                    if response.headers.get("content-encoding", "identity") != "identity":
                        raise DomainError("MODEL_PROVIDER_PROTOCOL", "测试协议不接受压缩响应", 502)
                    chunks = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(chunks) + len(chunk) > MAX_OUTPUT_BYTES:
                            raise DomainError("MODEL_OUTPUT_LIMIT", "提供方响应超过 2 MiB", 502)
                        chunks.extend(chunk)
                    try:
                        ProviderTestReply.model_validate(parse_json(chunks.decode("utf-8")))
                    except (ValidationError, DomainError, UnicodeError):
                        raise DomainError(
                            "MODEL_PROVIDER_PROTOCOL", "提供方响应不符合 http-json-v1 测试协议", 502
                        ) from None

        try:
            await asyncio.wait_for(exchange(), timeout=config["timeoutSeconds"])
        except (TimeoutError, httpx.TimeoutException):
            raise DomainError(
                "MODEL_PROVIDER_TIMEOUT", "提供方测试超时；检查配置后重试或使用 mock", 504
            ) from None
        except httpx.HTTPError:
            raise DomainError(
                "MODEL_PROVIDER_UNAVAILABLE", "提供方不可用；检查本地配置或使用 mock", 502
            ) from None
