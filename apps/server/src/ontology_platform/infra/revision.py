"""把修订号的核对和写入放在同一条更新语句中。"""

from sqlalchemy import ColumnElement, Update, select
from sqlalchemy.ext.asyncio import AsyncConnection

from .errors import DomainError


async def update_revision(
    conn: AsyncConnection,
    change: Update,
    revision: ColumnElement[int],
    expected: int,
) -> int:
    """调用方按可见资源的唯一键限定 change，返回新修订号。"""
    condition = change.whereclause
    if condition is None:
        raise ValueError("必须按可见资源的唯一键更新")
    updated = await conn.scalar(
        change.where(revision == expected).values({revision: revision + 1}).returning(revision)
    )
    if updated is not None:
        return int(updated)
    current = (await conn.execute(select(revision).where(condition))).scalar_one_or_none()
    if current is None:
        raise DomainError("not_found")
    raise DomainError("precondition_failed", revision=current)
