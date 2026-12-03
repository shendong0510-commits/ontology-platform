"""接收改动单与当前本体的对齐请求。"""

from typing import Any, Literal

from fastapi import APIRouter, Request
from pydantic import Field, model_validator
from starlette.responses import JSONResponse

from server.kernel.ontology.models import StrictModel

from .routing import register
from .support import body, call, queries


class RebaseResolution(StrictModel):
    resourceRid: str
    choice: Literal["current", "candidate", "custom"]
    value: dict[str, Any] | None = None

    @model_validator(mode="after")
    def custom_value(self) -> "RebaseResolution":
        if (self.choice == "custom") != ("value" in self.model_fields_set):
            raise ValueError("自定义解决须明确给出 value；已有版本选择不接受 value")
        return self


class RebaseRequest(StrictModel):
    revision: int = Field(ge=1)
    base_version: int = Field(ge=0)
    targetVersion: int = Field(ge=0)
    planHash: str = Field(pattern=r"^[0-9a-f]{64}$")
    resolutions: list[RebaseResolution] = Field(default_factory=list, max_length=500)


def install(router: APIRouter) -> None:
    @register(
        router,
        "GET",
        "/changesets/{identity}/rebase",
        "changeset_rebase_plan",
        "models:read",
    )
    async def preview(request: Request, profileId: str, identity: str) -> JSONResponse:
        """比较共同基线、当前生效版和直接候选修改；不修改草稿"""
        queries(request, set())
        return await call(
            request, profileId, "models:read", lambda s, c: s.rebase_plan(c, identity)
        )

    @register(
        router,
        "POST",
        "/changesets/{identity}/rebase",
        "changeset_rebase",
        "models:propose",
        model=RebaseRequest,
        idempotent=True,
    )
    async def apply(request: Request, profileId: str, identity: str) -> JSONResponse:
        """应用资源冲突选择并重新校验；另需 models:validate，不继承批准"""
        data = body(request, RebaseRequest)
        for resolution in data["resolutions"]:
            if resolution["choice"] == "custom":
                resolution.setdefault("value", None)
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: s.rebase_changeset(c, identity, data),
            payload=data,
            idempotent=True,
        )
