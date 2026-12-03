"""Profile-local chat models. Only stable references cross the browser boundary."""

import hashlib
import ipaddress
import json
import os
import sqlite3
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from pydantic import Field

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.clock import timestamp

from . import credentials
from .access import chat_access
from .reasoning import DEEPSEEK_REASONING, ReasoningOptions

DEEPSEEK = "https://api.deepseek.com"
PROVIDERS = {"deepseek": "DeepSeek 官方", "openaiCompatible": "OpenAI 兼容接口"}
OFFICIAL = {"deepseek-flash": "DeepSeek Flash", "deepseek-v4-pro": "DeepSeek Pro"}
PRESETS = [
    {
        "kind": "deepseek",
        "label": PROVIDERS["deepseek"],
        "baseUrl": DEEPSEEK,
        "models": [{"modelId": mid, "label": label} for mid, label in OFFICIAL.items()],
    },
    {"kind": "openaiCompatible", "label": PROVIDERS["openaiCompatible"], "models": []},
]
ModelId = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/+\-]{0,199}$")]


class ProviderInput(StrictModel):
    kind: Literal["deepseek", "openaiCompatible"]
    baseUrl: str = Field(min_length=1, max_length=2048)
    apiKey: str | None = Field(default=None, pattern=r"^[!-~]{1,2048}$", repr=False)


class ModelInput(StrictModel):
    modelId: ModelId


class ModelOption(ModelInput):
    label: str = Field(min_length=1, max_length=120)
    enabled: bool
    reasoning: ReasoningOptions | None = None


class TestInput(StrictModel):
    provider: ProviderInput
    models: list[ModelInput] = Field(min_length=1, max_length=16)


class SettingsInput(StrictModel):
    revision: int = Field(ge=0)
    provider: ProviderInput
    models: list[ModelOption] = Field(min_length=1, max_length=16)
    defaultModelId: ModelId


def endpoint(provider: dict[str, Any]) -> str:
    url = provider["baseUrl"].strip().rstrip("/")
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        try:
            local = ipaddress.ip_address(host).is_loopback
        except ValueError:
            local = host == "localhost"
        if (
            not host
            or parsed.username is not None
            or parsed.password is not None
            or "?" in url
            or "#" in url
            or "\\" in url
            or any(c.isspace() or ord(c) < 32 for c in url)
            or not (parsed.scheme == "https" or (parsed.scheme == "http" and local))
        ):
            raise ValueError
        authority = f"[{host}]" if ":" in host else host
        if parsed.port is not None and parsed.port != (443 if parsed.scheme == "https" else 80):
            authority += f":{parsed.port}"
        url = f"{parsed.scheme}://{authority}{parsed.path}"
    except ValueError as exc:
        raise DomainError(
            "AGENT_MODEL_URL_INVALID", "请填写 HTTPS 服务地址，本机回环也可用 HTTP", 400
        ) from exc
    if provider["kind"] == "deepseek" and url != DEEPSEEK:
        raise DomainError("AGENT_MODEL_URL_INVALID", "DeepSeek 官方配置须使用官方服务地址", 400)
    return url


def model_ref(kind: str, url: str, model_id: str) -> str:
    return "m-" + hashlib.sha256(f"{kind}\0{url}\0{model_id}".encode()).hexdigest()[:32]


def _read(db: sqlite3.Connection) -> tuple[dict[str, Any], str]:
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='agent_model_settings'").fetchone():
        row = db.execute(
            "SELECT settings, credential FROM agent_model_settings WHERE id=1"
        ).fetchone()
        if row:
            return json.loads(row[0]), row[1]
    return {"provider": None, "models": [], "defaultModelRef": None, "revision": 0}, ""


def settings(service: OntologyService, ctx: AuthContext) -> dict[str, Any]:
    service.authorize(ctx, "providers:manage")
    with service.store.read() as db:
        return {**_read(db)[0], "presets": PRESETS}


def _credential(old: dict[str, Any], saved: str, provider: dict[str, Any], url: str) -> str:
    if secret := provider.get("apiKey"):
        return str(secret)
    previous = old["provider"]
    if saved and previous and (previous["kind"], previous["baseUrl"]) == (provider["kind"], url):
        return credentials.unseal(saved)
    raise DomainError(
        "AGENT_MODEL_KEY_REQUIRED", "首次配置或更换提供方、服务地址时请填写 API Key", 400
    )


def validate_models(kind: str, entries: list[dict[str, Any]]) -> None:
    ids = {entry["modelId"] for entry in entries}
    if len(ids) != len(entries) or (kind == "deepseek" and not ids <= OFFICIAL.keys()):
        raise DomainError("AGENT_MODEL_INVALID", "模型 ID 重复或不在官方候选模型中", 400)


def save_settings(
    service: OntologyService, ctx: AuthContext, data: dict[str, Any]
) -> dict[str, Any]:
    provider = data["provider"]
    kind, url = provider["kind"], endpoint(provider)
    validate_models(kind, data["models"])
    models = [
        {**entry, "label": entry["label"].strip(), "ref": model_ref(kind, url, entry["modelId"])}
        for entry in data["models"]
    ]
    if any(not m["label"] for m in models) or not any(
        m["enabled"] and m["modelId"] == data["defaultModelId"] for m in models
    ):
        raise DomainError(
            "AGENT_MODEL_INVALID", "请填写模型显示名，并选择一个已启用的默认模型", 400
        )
    with service.store.transaction() as db:
        principal = service.authorize(ctx, "providers:manage")
        old, saved = _read(db)
        if old["revision"] != data["revision"]:
            raise DomainError(
                "AGENT_MODEL_SETTINGS_CONFLICT", "设置已更新，请重新读取后再保存", 409
            )
        secret = _credential(old, saved, provider, url)
        previous = {m["ref"]: m for m in old["models"]}
        for model in models:
            if kind == "deepseek":
                model.pop("reasoning", None)
            elif "reasoning" not in model and model["ref"] in previous:
                if options := previous[model["ref"]].get("reasoning"):
                    model["reasoning"] = options
        config = {
            "provider": {"kind": kind, "baseUrl": url, "apiKeyConfigured": True},
            "models": models,
            "defaultModelRef": model_ref(kind, url, data["defaultModelId"]),
            "revision": old["revision"] + 1,
            "updatedAt": timestamp(service.clock),
            "updatedBy": principal.actor_id,
        }
        db.execute(
            "CREATE TABLE IF NOT EXISTS agent_model_settings (id INTEGER PRIMARY KEY "
            "CHECK(id=1), settings TEXT NOT NULL, credential TEXT NOT NULL)"
        )
        db.execute(
            "INSERT OR REPLACE INTO agent_model_settings VALUES (1, ?, ?)",
            (
                json.dumps(config, ensure_ascii=False),
                credentials.seal(secret) if provider.get("apiKey") else saved,
            ),
        )
        service._audit(db, ctx, principal, "agentModelSettingsUpdated", str(config["revision"]))
    return {**config, "presets": PRESETS}


def test_credentials(
    service: OntologyService, ctx: AuthContext, data: dict[str, Any]
) -> tuple[str, str]:
    service.authorize(ctx, "providers:manage")
    provider = data["provider"]
    url = endpoint(provider)
    validate_models(provider["kind"], data["models"])
    with service.store.read() as db:
        old, saved = _read(db)
    return url, _credential(old, saved, provider, url)


@dataclass(frozen=True)
class Selection:
    ref: str
    model_id: str
    label: str
    provider: str
    spec: str = field(repr=False)
    url: str = field(repr=False)
    secret: str = field(repr=False)
    reasoning: ReasoningOptions | None = None

    def effective(self, reported: str) -> dict[str, str]:
        if reported == self.model_id:
            return {
                "ref": self.ref,
                "label": self.label,
                "provider": self.provider,
                "modelId": reported,
            }
        # Gateways can expand an alias. Keep the responder's identity in this turn's receipt.
        kind = self.spec.partition("/")[0]
        return {
            "ref": model_ref(kind, self.url, reported),
            "label": reported,
            "provider": self.provider,
            "modelId": reported,
        }


def _environment_model() -> Selection | None:
    spec = os.getenv("ONTOLOGY_AGENT_MODEL") or "deepseek/deepseek-flash"
    provider, _, mid = spec.partition("/")
    # Only the service owner's environment can select a local executable test script.
    if provider == "fake" and mid:
        return Selection(
            model_ref(provider, "", mid), "faux-1", "本地测试模型", "本机", spec, "", ""
        )
    secret = os.getenv("DEEPSEEK_API_KEY")
    if provider == "deepseek" and mid and secret:
        mid = "deepseek-flash" if mid == "deepseek-v4-flash" else mid
        return Selection(
            model_ref(provider, DEEPSEEK, mid),
            mid,
            OFFICIAL.get(mid, mid),
            PROVIDERS[provider],
            "deepseek/" + mid,
            DEEPSEEK,
            secret,
            DEEPSEEK_REASONING if mid in OFFICIAL else None,
        )
    return None


def available_models(service: OntologyService, ctx: AuthContext) -> dict[str, Any]:
    chat_access(service, ctx)
    with service.store.read() as db:
        config, _ = _read(db)
    if not config["provider"]:
        env = _environment_model()
        return {
            "models": [_public_option(env.ref, env.label, env.provider, env.reasoning)]
            if env
            else [],
            "defaultModelRef": env.ref if env else None,
        }
    kind = config["provider"]["kind"]
    return {
        "models": [
            _public_option(m["ref"], m["label"], PROVIDERS[kind], _options(kind, m))
            for m in config["models"]
            if m["enabled"]
        ],
        "defaultModelRef": config["defaultModelRef"],
    }


def _options(kind: str, model: dict[str, Any]) -> ReasoningOptions | None:
    if kind == "deepseek" and model["modelId"] in OFFICIAL:
        return DEEPSEEK_REASONING
    if options := model.get("reasoning"):
        return ReasoningOptions.model_validate(options)
    return None


def _public_option(
    ref: str, label: str, provider: str, options: ReasoningOptions | None
) -> dict[str, Any]:
    result: dict[str, Any] = {"ref": ref, "label": label, "provider": provider}
    if options and options.levels:
        result["reasoning"] = options.model_dump(exclude_none=True)
    return result


def select_model(service: OntologyService, ref: str | None) -> Selection:
    with service.store.read() as db:
        config, saved = _read(db)
    provider = config["provider"]
    if not provider:
        env = _environment_model()
        if env and (ref is None or env.ref == ref):
            return env
        if not env and ref is None:
            raise DomainError("AGENT_MODEL_NOT_CONFIGURED", "还没有配置问答模型", 503)
    else:
        wanted = ref or config["defaultModelRef"]
        for m in config["models"]:
            if m["ref"] == wanted and m["enabled"]:
                kind = provider["kind"]
                return Selection(
                    wanted,
                    m["modelId"],
                    m["label"],
                    PROVIDERS[kind],
                    kind + "/" + m["modelId"],
                    provider["baseUrl"],
                    credentials.unseal(saved),
                    _options(kind, m),
                )
    raise DomainError("AGENT_MODEL_UNAVAILABLE", "所选模型已停用或不存在，请选择其他可用模型", 409)
