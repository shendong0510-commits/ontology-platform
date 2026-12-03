"""把本机提供的资产目录文件登记到指定档案。"""

import argparse
import json
from pathlib import Path

from server.kernel import DomainError
from server.kernel.binding.assets import load_assets, read_asset_file

from .runtime import load_manager


def run_assets(arguments: list[str]) -> int:
    parser = argparse.ArgumentParser(description="从 YAML 文件加载资产目录")
    parser.add_argument("command", choices=["load"])
    parser.add_argument("profile")
    parser.add_argument("--file", required=True, type=Path, help="要加载的资产目录 YAML")
    parser.add_argument("--data-root", type=Path)
    args = parser.parse_args(arguments)
    try:
        manager = load_manager(args.data_root)
        result = load_assets(manager.open(args.profile), read_asset_file(args.file))
    except (DomainError, OSError) as exc:
        print(exc.message if isinstance(exc, DomainError) else str(exc))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0
