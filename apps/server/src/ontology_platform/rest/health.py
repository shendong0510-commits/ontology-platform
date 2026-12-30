"""存活检查只表示服务能够响应，不查询业务数据。"""

from fastapi import APIRouter, Request

from ..generated.models import HealthResponse
from ..infra.audit import check_partitions

router = APIRouter()


@router.get("/health", operation_id="getHealth")
async def health() -> HealthResponse:
    """返回与共享契约一致的存活状态。"""
    return HealthResponse(status="ok")


@router.get("/health/ready", operation_id="getReadiness")
async def ready(request: Request) -> HealthResponse:
    """库或下月审计分区不可用时返回 503，不影响进程存活探针。"""
    await check_partitions(request.app.state.database)
    return HealthResponse(status="ok")
