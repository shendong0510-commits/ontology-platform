"""验证临时档案中的接口契约。"""

from contextlib import contextmanager
from pathlib import Path

from fastapi.testclient import TestClient

from server.app import create_app
from server.kernel import ProfileManager
from server.local.ports import resolve_ports
from tests.fixtures.http_host import LiveServer


@contextmanager
def profile_host(root: Path):
    manager = ProfileManager(root / "profiles", {"owner", "library", "copy", "other"})
    secret = manager.create_profile("owner")
    with TestClient(create_app(manager), base_url=resolve_ports().backend_url) as client:
        host = LiveServer(manager.root, root / "clock", root / "log", 0, manager, secret)
        host.client = client
        host.owner = host.exchange("owner", secret)
        yield host
