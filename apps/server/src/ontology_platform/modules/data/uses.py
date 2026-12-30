"""发布目录的只读接入点。使用判断不泄露定义，具体名称和映射由提供方按查看人裁剪。"""

from typing import Protocol
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.idempotency import Data


class TableUses(Protocol):
    async def referenced(self, conn: AsyncConnection) -> set[UUID]:
        """当前发布实际引用的表编号，供认表与筛选使用。"""
        ...

    async def visible(self, conn: AsyncConnection, ctx: RequestContext, table: UUID) -> Data:
        """仅返回有权查看的定义摘要，其他域一律折叠为 hidden。"""
        ...


class EmptyUses:
    """发布目录尚未提供时，只报告依赖关系不可查。"""

    async def referenced(self, conn: AsyncConnection) -> set[UUID]:
        return set()

    async def visible(self, conn: AsyncConnection, ctx: RequestContext, table: UUID) -> Data:
        return {"available": False, "items": [], "hidden": False}
