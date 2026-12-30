"""写路由显式声明幂等键依赖，读请求与退出登录不要求该头。"""

from fastapi import Request
from starlette.responses import JSONResponse

from ..infra.errors import DomainError, field_error
from ..infra.idempotency import Result
from .protocol import etag


def idempotency_key(request: Request) -> str:
    """每个写操作必须且只能指定一个非空键。"""
    values = request.headers.getlist("Idempotency-Key")
    if len(values) != 1 or not values[0].strip() or len(values[0]) > 256:
        raise DomainError(
            "invalid_input", fields=[field_error(["Idempotency-Key"], "请提供幂等键。")]
        )
    return values[0]


def write_response(result: Result) -> JSONResponse:
    """重放只沿用第一次的状态和发布号，正文由本次操作重新生成。"""
    return JSONResponse(
        result.body,
        status_code=result.status,
        headers={"Idempotent-Replayed": "true"} if result.replayed else {},
    )


def revision_response(result: Result) -> JSONResponse:
    """带修订号的写入回执沿用首次提交的版本，下一次编辑以最新详情为准。"""
    response = write_response(result)
    response.headers["ETag"] = etag(result.body["revision"])
    return response
