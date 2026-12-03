"""验证临时档案中的接口契约。"""

import argparse
import asyncio
import sys
from datetime import datetime
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from dev import bind_backend  # noqa: E402
from server.app import create_app  # noqa: E402
from server.local.runtime import load_manager  # noqa: E402
from tests.fixtures.owned_service import serve_owned  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--clock", required=True, type=Path)
    parser.add_argument("--startup-id", required=True)
    args = parser.parse_args()
    manager = load_manager(args.root)
    manager.clock = lambda: datetime.fromisoformat(args.clock.read_text(encoding="utf-8"))
    server = uvicorn.Server(uvicorn.Config(create_app(manager), access_log=False, log_level="info"))
    with bind_backend(0) as bound:
        asyncio.run(serve_owned(server, bound, args.root.parent, args.startup_id))


if __name__ == "__main__":
    main()
