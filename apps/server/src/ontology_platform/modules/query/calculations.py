"""函数的一次读取共用一个快照。内部取数汇集依据，只有最终结果产生回执。"""

from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Protocol
from uuid import UUID, uuid7

from sqlalchemy.exc import SQLAlchemyError

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .manifest import Read
from .receipts import write_receipt

if TYPE_CHECKING:
    from .reader import ObjectReader


@dataclass
class Calculation:
    """只记录本次实际涉及的表和定义，不能把清单中无关表的状态混入回执。"""

    result: Data = field(default_factory=dict)
    snapshots: dict[str, int] = field(default_factory=dict)
    definitions: set[str] = field(default_factory=set)
    resources: set[str] = field(default_factory=set)
    cutoff: datetime | None = None

    async def inputs(
        self, reader: ObjectReader, ctx: RequestContext, read: Read, args: Data
    ) -> Data:
        """内部取数可在同一读取点续页，所有输入共用最终的计算回执。"""
        tool = "query_objects"
        if "metrics" in args:
            tool = "aggregate_objects"
        page = await reader._read(ctx, args, tool, "trial", fixed=read, inputs=self)
        return {
            k: page[k]
            for k in (
                "items",
                "groups",
                "next",
                "missingKeys",
                "rowScope",
                "withheld",
                "freshness",
                "issues",
            )
            if k in page
        }

    async def finish(
        self,
        reader: ObjectReader,
        ctx: RequestContext,
        read: Read,
        request: Data,
        source: str,
        *,
        replay: UUID | None = None,
    ) -> Data:
        """原页重读保留原编号且不计数。普通调用和复核在提交唯一回执后返回。"""
        result = self.result
        result.update(
            receipt=str(replay or uuid7()),
            page=1,
            release=read.release,
            dataSnapshot=str(read.id),
            dataVersion=read.version(self.snapshots),
        )
        if ctx.authorization:
            result["application"] = ctx.authorization.api_name
        if replay is None:
            try:
                await write_receipt(
                    reader.engine,
                    ctx,
                    read,
                    source=source,
                    tool="get_metrics" if "optionKeys" in request else "call_function",
                    request=request,
                    result=result,
                    resources=self.resources,
                    definitions=self.definitions,
                    snapshots=self.snapshots,
                    cutoff=self.cutoff,
                )
            except SQLAlchemyError as exc:
                raise DomainError("dependency_unavailable", "计算回执未保存，请稍后重试。") from exc
        return result


class ReceiptReplayer(Protocol):
    """调用方指定已经核验的读取点，重算只交回结果与依据。"""

    def verify(self, ctx: RequestContext, request: Data, read: Read) -> Data: ...

    async def replay(self, ctx: RequestContext, request: Data, read: Read) -> Calculation: ...


async def replay_page(
    reader: ObjectReader,
    ctx: RequestContext,
    args: Data,
    tool: str,
    read: Read,
    *,
    replay: UUID | None = None,
) -> Data:
    """复核和重读共用分派，未接入的计算不能落到对象查询。"""
    if tool == "get_metrics" or (tool == "call_function" and "keys" in args):
        if reader.replayer is None:
            raise DomainError("dependency_unavailable")
        calculation = await reader.replayer.replay(ctx, args, read)
        return await calculation.finish(reader, ctx, read, args, "review", replay=replay)
    return await reader._read(ctx, args, tool, "review", fixed=read, replay=replay)
