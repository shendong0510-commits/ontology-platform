"""验证建模任务在临时档案中的行为。"""

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from server.kernel import ProfileManager
from server.local.runtime import save_allowlist
from tests.fixtures.http_host import LiveServer


class ModelLiveServer(LiveServer):
    def start(self):
        self.start_owned("tests/model_integration/service.py")

    def stop(self):
        self.stop_owned(sentinel=True)

    def control(self, mode="valid", delay=0):
        (self.root.parent / "control.json").write_text(json.dumps({"mode": mode, "delay": delay}))


@pytest.fixture
def model_live(tmp_path: Path):
    clock_file = tmp_path / "clock.txt"
    clock_file.write_text(datetime(2026, 10, 27, tzinfo=UTC).isoformat(), encoding="utf-8")
    manager = ProfileManager(
        tmp_path / "中文 模型档案",
        {"owner", "library", "other"},
        clock=lambda: datetime.fromisoformat(clock_file.read_text(encoding="utf-8")),
    )
    secret = manager.create_profile("owner")
    save_allowlist(manager)
    host = ModelLiveServer(
        manager.root,
        clock_file,
        tmp_path / "model-process.log",
        0,
        manager,
        secret,
    )
    try:
        host.start()
        host.owner = host.exchange("owner", secret)
        yield host
    finally:
        host.stop()
        host.assert_no_secrets()
