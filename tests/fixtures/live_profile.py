"""为 REST 集成用例签发临时档案并启动独立服务，由根测试配置统一登记。"""

from datetime import UTC, datetime
from pathlib import Path

import pytest

from server.kernel import ProfileManager
from server.local.runtime import save_allowlist
from tests.fixtures.http_host import LiveServer


@pytest.fixture
def live(tmp_path: Path):
    clock_file = tmp_path / "clock.txt"
    clock_file.write_text(datetime(2026, 10, 20, tzinfo=UTC).isoformat(), encoding="utf-8")
    manager = ProfileManager(
        tmp_path / "中文 HTTP 档案",
        {"owner", "library", "copy", "other"},
        clock=lambda: datetime.fromisoformat(clock_file.read_text(encoding="utf-8")),
    )
    secret = manager.create_profile("owner")
    save_allowlist(manager)
    host = LiveServer(manager.root, clock_file, tmp_path / "http-process.log", 0, manager, secret)
    try:
        host.start()
        host.owner = host.exchange("owner", secret)
        yield host
    finally:
        host.stop()
        host.assert_no_secrets()
