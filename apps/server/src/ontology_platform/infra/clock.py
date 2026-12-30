"""服务对外记录的时间使用带时区的 UTC。"""

from datetime import UTC, datetime


def now() -> datetime:
    """获取事件时刻，持续时间的计算另用单调时钟。"""
    return datetime.now(UTC)
