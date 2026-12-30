"""只访问部署方登记的 Iceberg REST 服务。凭据、令牌和原始响应不进入平台库。"""

import json
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, urlsplit
from uuid import UUID

import httpx2
from authlib.integrations.base_client.errors import OAuthError  # type: ignore[import-untyped]
from authlib.integrations.httpx_client import AsyncOAuth2Client  # type: ignore[import-untyped]
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
from pydantic_settings import BaseSettings, SettingsConfigDict


class MetadataError(Exception):
    """只携带可公开的修复方法。"""


class Registration(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    name: str = Field(min_length=1, max_length=200)
    url: str
    warehouse: str = Field(min_length=1)
    auth: Literal["none", "bearer", "oauth2"] = "none"
    credentialFile: str | None = None
    tokenUrl: str | None = None
    scope: str | None = None


class MetadataSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="OP_DATA_", env_file=".env", extra="ignore", hide_input_in_errors=True
    )
    metadata_services_file: Path | None = None
    secrets_dir: Path | None = None
    allow_http: bool = False

    def services(self) -> dict[str, Service]:
        """启动时验证登记表和目录边界，具体凭据延迟到检测时读取。"""
        if self.metadata_services_file is None:
            return {}
        services: dict[str, Service] = {}
        try:
            rows = TypeAdapter(list[Registration]).validate_json(
                self.metadata_services_file.read_bytes(), strict=True
            )
            for row in rows:
                if (
                    row.name in services
                    or not row.name.strip()
                    or (row.auth == "oauth2") != (row.tokenUrl is not None)
                ):
                    raise ValueError
                for url in [row.url] + ([row.tokenUrl] if row.tokenUrl is not None else []):
                    parts = urlsplit(url)
                    _ = parts.port
                    if (
                        not parts.hostname
                        or parts.username is not None
                        or parts.query
                        or parts.fragment
                        or "\\" in url
                        or not (
                            parts.scheme == "https" or self.allow_http and parts.scheme == "http"
                        )
                    ):
                        raise ValueError
                service = Service(row, self.secrets_dir)
                if row.auth != "none":
                    service.secret_path()
                elif row.credentialFile is not None:
                    raise ValueError
                services[row.name] = service
        except OSError, ValueError, RuntimeError:
            raise ValueError("请核对元数据服务的名称、地址、认证方式和凭据目录。") from None
        return services


@dataclass
class Service:
    config: Registration
    directory: Path | None
    token: str = field(default="", repr=False)
    expires: float = 0

    def secret_path(self) -> Path:
        """每次读取都检查真实路径，拒绝绝对路径、子目录和越界的链接。"""
        name = self.config.credentialFile
        if (
            not self.directory
            or not name
            or name in (".", "..")
            or any(c in name for c in "/\\:\x00")
        ):
            raise ValueError
        root = self.directory.resolve()
        target = (root / name).resolve()
        if not target.is_relative_to(root):
            raise ValueError
        return target

    def credential(self) -> str:
        if self.config.auth == "none":
            return ""
        try:
            value = self.secret_path().read_text(encoding="utf-8").strip()
            if not value:
                raise ValueError
            return value
        except ValueError, OSError, RuntimeError:
            raise MetadataError(f"请运维人员检查服务“{self.config.name}”登记的凭据文件。") from None

    async def authorization(self) -> dict[str, str]:
        cfg = self.config
        if cfg.auth == "none":
            return {}
        secret = self.credential()
        if cfg.auth == "oauth2":
            if time.time() >= self.expires - 30:
                pair = json.loads(secret)
                async with AsyncOAuth2Client(
                    pair["client_id"],
                    pair["client_secret"],
                    scope=cfg.scope,
                    trust_env=False,
                    follow_redirects=False,
                ) as client:
                    token = await client.fetch_token(cfg.tokenUrl, grant_type="client_credentials")
                self.token = token["access_token"]
                self.expires = float(token.get("expires_at") or 0)
            secret = self.token
        return {"Authorization": f"Bearer {secret}"}

    async def load_table(self, namespace: str, table: str) -> dict[str, Any]:
        """只接受配置响应中的路径前缀，不采用返回的地址、认证设置或存储凭据。"""
        base = self.config.url.rstrip("/") + "/v1/"
        headers = await self.authorization()
        async with httpx2.AsyncClient(
            headers=headers, follow_redirects=False, trust_env=False
        ) as client:
            response = await client.get(
                base + "config", params={"warehouse": self.config.warehouse}
            )
            config = response.raise_for_status().json()
            prefix = {**config.get("defaults", {}), **config.get("overrides", {})}.get("prefix", "")
            parts = [*prefix.strip("/").split("/"), "namespaces", namespace, "tables", table]
            if any(p in (".", "..") for p in parts):
                raise ValueError
            path = "/".join(quote(p, safe="") for p in parts if p)
            response = await client.get(base + path, params={"snapshots": "all"})
            response_body = response.raise_for_status().json()
            metadata: dict[str, Any] = response_body["metadata"]
            metadata["metadata-location"] = response_body.get("metadata-location")
            return metadata

    async def verify(
        self, namespace: str, table: str, main: int | None, recent: set[int]
    ) -> dict[str, Any]:
        """只有主分支、近期历史和稳定标识都有证据时才信任这份元数据。"""
        try:
            data = await self.load_table(namespace, table)
            UUID(data["table-uuid"])
            schema = next(s for s in data["schemas"] if s["schema-id"] == data["current-schema-id"])
            ids = [f["id"] for f in schema["fields"]]
            if (
                not ids
                or len(ids) != len(set(ids))
                or any(type(i) is not int or i < 1 for i in ids)
            ):
                raise ValueError
            snapshots = sorted(
                data.get("snapshots", []),
                key=lambda s: (s["timestamp-ms"], s["snapshot-id"]),
                reverse=True,
            )
            current = data.get("current-snapshot-id")
            if (
                main != (None if current == -1 else current)
                or data.get("refs", {}).get("main", {}).get("snapshot-id", main) != main
                or (main is not None and main not in {s["snapshot-id"] for s in snapshots})
                or recent != {s["snapshot-id"] for s in snapshots[:5]}
            ):
                raise MetadataError("两端快照不一致，请核对目录和仓库，待元数据刷新后重新检测。")
            return data
        except (
            httpx2.HTTPError,
            OAuthError,
            OSError,
            KeyError,
            TypeError,
            AttributeError,
            ValueError,
            StopIteration,
            IndexError,
        ):
            raise MetadataError(
                "无法核实表和字段标识，请检查元数据服务、凭据和读取权限。"
            ) from None
