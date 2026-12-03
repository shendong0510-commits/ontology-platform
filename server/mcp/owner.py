"""由本机所有者查看或更改指定档案的建模 MCP 开关。"""

import argparse
import json
from pathlib import Path

from server.kernel import DomainError
from server.local.runtime import load_manager
from server.mcp.settings import model_enabled, set_model_enabled


def main() -> int:
    parser = argparse.ArgumentParser(description="本机所有者：按档案配置建模 MCP")
    parser.add_argument("profile")
    parser.add_argument("--data-root", type=Path)
    parser.add_argument("--model", choices=("on", "off", "status"), default="status")
    args = parser.parse_args()
    try:
        store = load_manager(args.data_root).open(args.profile)
        result = (
            {"profileId": args.profile, "modelMcpEnabled": model_enabled(store)}
            if args.model == "status"
            else set_model_enabled(store, args.model == "on")
        )
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except DomainError as exc:
        print(json.dumps(exc.as_dict("local-owner"), ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
