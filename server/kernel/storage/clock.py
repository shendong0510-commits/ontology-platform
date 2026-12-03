"""定义可注入时钟和统一的 UTC 时间编码。"""

from collections.abc import Callable
from datetime import UTC, datetime

Clock = Callable[[], datetime]


def utc_now() -> datetime:
    return datetime.now(UTC)


def timestamp(clock: Clock) -> str:
    now = clock()
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("时钟必须返回带时区的时间")
    return now.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")
