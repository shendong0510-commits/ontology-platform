"""在本机校验本体 YAML 包，不创建档案。"""

import argparse
import json
import sys
from io import TextIOWrapper
from pathlib import Path

from server.kernel.ontology.package import validate_package
from server.kernel.ontology.yaml_codec import loads
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_BYTES


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, TextIOWrapper):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="本机本体包工具")
    commands = parser.add_subparsers(required=True)
    validate = commands.add_parser("validate", help="校验本体 YAML 包并输出资源数")
    validate.add_argument("yaml", type=Path, metavar="YAML")
    args = parser.parse_args()
    try:
        with args.yaml.open(encoding="utf-8") as handle:
            package, documents = validate_package(loads(handle.read(MAX_BYTES + 1)))
    except DomainError as exc:
        print(f"{exc.code}：{exc.message}", file=sys.stderr)
        return 1
    except (OSError, UnicodeError) as exc:
        print(f"无法读取 YAML：{exc}", file=sys.stderr)
        return 1
    print(json.dumps({"packageId": package["packageId"], "resources": len(documents)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
