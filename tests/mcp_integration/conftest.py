"""验证MCP 接口在临时档案中的行为。"""

from dataclasses import dataclass
from datetime import UTC, datetime

import pytest

from server.kernel import ProfileManager
from server.local.runtime import save_allowlist
from tests.fixtures.http_host import LiveServer


@dataclass
class McpLiveServer(LiveServer):
    def req(self, method, path, *, token=None, **kwargs):
        if not path.startswith("/mcp/"):
            return super().req(method, path, token=token, **kwargs)
        headers = dict(kwargs.pop("headers", {}))
        if token is not None:
            headers["Authorization"] = "Bearer " + token
            self.secrets.append(token)
        assert self.client is not None
        response = self.client.request(method, path, headers=headers, **kwargs)
        # MCP notifications legitimately return 202 with no body, even if the SDK
        # includes application/json. The REST-only base fixture expects JSON bodies.
        if response.content and response.headers.get("content-type", "").startswith(
            "application/json"
        ):
            self.remember(response.json())
        return response

    def start(self):
        self.start_owned("tests/mcp_integration/service.py")

    def stop(self):
        self.stop_owned(sentinel=True)


@pytest.fixture
def mcp_live(tmp_path):
    clock_file = tmp_path / "clock.txt"
    clock_file.write_text(datetime(2026, 10, 27, tzinfo=UTC).isoformat(), encoding="utf-8")
    manager = ProfileManager(
        tmp_path / "中文 MCP 档案",
        {"owner", "library", "other"},
        clock=lambda: datetime.fromisoformat(clock_file.read_text()),
    )
    secret = manager.create_profile("owner")
    save_allowlist(manager)
    host = McpLiveServer(
        manager.root,
        clock_file,
        tmp_path / "mcp-process.log",
        0,
        manager,
        secret,
    )
    host.start()
    try:
        host.owner = host.exchange("owner", secret)
        yield host
    finally:
        host.stop()
        host.assert_no_secrets()
