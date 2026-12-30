"""按服务实例复用已提交发布的表约束，发布写事务单独调用 table_specs。"""

import asyncio
from collections.abc import Mapping
from types import MappingProxyType
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.idempotency import Data
from .table_specs import TABLE_RULE_VERSION, table_specs


class PublishedTableSpecs:
    """每个数据库的应用或任务进程各保留一份。声明只读，权限、读取点和水位另查。"""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._key: tuple[int, int] | None = None
        self._specs: Mapping[UUID, Data] = {}

    async def __call__(self, conn: AsyncConnection, release: int) -> Mapping[UUID, Data]:
        key = (release, TABLE_RULE_VERSION)
        if key == self._key:
            return self._specs

        # 同一发布首次并发读取只计算一次。历史任务晚到时不挤掉较新的发布。
        async with self._lock:
            if key != self._key:
                specs = MappingProxyType(await table_specs(conn, release))
                if self._key is not None and release < self._key[0]:
                    return specs
                self._key = key
                self._specs = specs
            return self._specs
