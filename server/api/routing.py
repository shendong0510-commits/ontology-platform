"""组装 REST 路由，并为接口登记请求模型和权限。"""

from collections.abc import Callable
from typing import Any, Literal, TypeVar

from fastapi import APIRouter, Depends, Request
from starlette.concurrency import run_in_threadpool

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.ontology.models import StrictModel

from .contracts import ApiEnvelope, ApiError
from .support import credential, openapi_body

PREFIX = "/api/v1/profiles/{profileId}"
Endpoint = TypeVar("Endpoint", bound=Callable[..., Any])


def register(
    router: APIRouter,
    method: str,
    path: str,
    identifier: str,
    permission: str,
    *,
    model: type[StrictModel] | None = None,
    multipart_model: type[StrictModel] | None = None,
    global_path: bool = False,
    status: int = 200,
    idempotent: bool | Literal["required"] = False,
    read_only: bool = False,
) -> Callable[[Endpoint], Endpoint]:
    target = path if global_path else PREFIX + path

    async def authorize(request: Request) -> None:
        request.state.read_only = read_only
        secret = credential(request)
        if request.method != "GET" and request.query_params:
            raise DomainError("SCHEMA_INVALID", "此写入接口不接受查询参数")
        if permission == "bootstrap":
            return
        profile_id = request.path_params.get("profileId") or request.headers.get("x-profile-id")
        if not profile_id:
            raise DomainError("SCHEMA_INVALID", "全局管理接口需 X-Profile-Id 选择调用者档案")

        def check() -> None:
            manager = request.app.state.profile_manager
            service = OntologyService(manager.open(profile_id), initialize_schema=not read_only)
            ctx = AuthContext(secret, request.state.request_id)
            if permission == "authenticated":
                service.whoami(ctx)
            else:
                service.authorize(ctx, permission)

        await run_in_threadpool(check)
        if idempotent == "required":
            keys = request.headers.getlist("idempotency-key")
            if len(keys) != 1 or not keys[0].strip():
                raise DomainError("IDEMPOTENCY_KEY_REQUIRED", "请提供一个幂等键", 422)

    def decorate(endpoint: Endpoint) -> Endpoint:
        metadata: dict[str, Any] = {
            "x-permission": permission,
            "responses": {
                str(code): {
                    "description": "稳定错误外壳",
                    "content": {"application/json": {"schema": ApiError.model_json_schema()}},
                }
                for code in (400, 401, 403, 404, 409, 413, 415, 422, 500, 503)
            },
        }
        metadata["responses"][str(status)] = {
            "description": "成功；data 的业务结构见接口说明",
            "content": {"application/json": {"schema": ApiEnvelope.model_json_schema()}},
        }
        if idempotent:
            metadata["parameters"] = [
                {
                    "name": "Idempotency-Key",
                    "in": "header",
                    "required": idempotent == "required",
                    "schema": {"type": "string", "minLength": 1, "maxLength": 200},
                }
            ]
        if model is not None:
            metadata.update(openapi_body(model))
        if multipart_model is not None:
            form = multipart_model.model_json_schema()
            form["properties"]["file"] = {"type": "string", "format": "binary"}
            form["required"].append("file")
            metadata["requestBody"] = {
                "required": True,
                "content": {"multipart/form-data": {"schema": form}},
            }
        router.add_api_route(
            target,
            endpoint,
            methods=[method],
            status_code=status,
            operation_id=identifier,
            name=identifier,
            dependencies=[Depends(authorize)],
            openapi_extra=metadata,
            summary=endpoint.__doc__ or identifier,
        )
        return endpoint

    return decorate
