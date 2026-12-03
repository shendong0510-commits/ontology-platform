"""后端、Vite 和浏览器检查共用的端口约定。"""

import argparse
import json
import os
import re
import sys
from collections.abc import Mapping
from dataclasses import asdict, dataclass

BACKEND_BASE = 8015
VITE_BASE = 5185
RESERVED = 5173


class PortConfigurationError(ValueError):
    pass


@dataclass(frozen=True)
class Ports:
    offset: int
    backend: int
    vite: int

    @property
    def backend_url(self) -> str:
        return f"http://127.0.0.1:{self.backend}"

    @property
    def vite_url(self) -> str:
        return f"http://127.0.0.1:{self.vite}"


def ports_for_offset(offset: int) -> Ports:
    if type(offset) is not int:
        raise PortConfigurationError("端口偏移必须是整数")
    ports = Ports(offset, BACKEND_BASE + offset, VITE_BASE + offset)
    for kind, port in (("后端", ports.backend), ("Vite", ports.vite)):
        if not 1 <= port <= 65535:
            raise PortConfigurationError(f"{kind}端口 {port} 超出 1–65535；偏移为 {offset}")
        if port == RESERVED:
            raise PortConfigurationError(f"{kind}端口 {port} 保留给用户服务；偏移 {offset} 不可用")
    return ports


def resolve_ports(environ: Mapping[str, str] | None = None) -> Ports:
    environment = os.environ if environ is None else environ
    if "ONTOLOGY_PORT_OFFSET" not in environment:
        return ports_for_offset(0)
    raw = environment["ONTOLOGY_PORT_OFFSET"].strip()
    if not re.fullmatch(r"[+-]?[0-9]+", raw) or len(raw) > 12:
        raise PortConfigurationError(
            f"ONTOLOGY_PORT_OFFSET 必须只包含一个整数，实际为 {raw[:80]!r}"
        )
    return ports_for_offset(int(raw))


def main() -> int:
    parser = argparse.ArgumentParser(
        description="输出端口配置，可用环境变量 ONTOLOGY_PORT_OFFSET 偏移"
    )
    parser.parse_args()
    try:
        ports = resolve_ports()
    except PortConfigurationError as exc:
        print(f"端口配置错误：{exc}", file=sys.stderr)
        return 2
    print(json.dumps(asdict(ports)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
