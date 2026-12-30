"""任务积压只对具有 jobs.read_backlog 权限的管理员开放。"""

from fastapi import APIRouter, Request

from ..generated.models import JobBacklog
from ..infra.errors import DomainError
from ..infra.jobs import backlog
from ..modules.access import api as access

router = APIRouter()


@router.get("/jobs/backlog", operation_id="getJobBacklog")
async def get_backlog(request: Request) -> list[JobBacklog]:
    """只允许当前管理员查看任务积压。"""
    if not request.state.context.actor:
        raise DomainError("forbidden")
    access.require(request.state.context, access.Operation.BACKLOG)
    return await backlog(request.app.state.database)
