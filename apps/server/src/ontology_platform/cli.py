"""运维命令从服务器本地配置读取服务账号，不能经网页调用。"""

import argparse
import asyncio
import secrets
from pathlib import Path
from uuid import uuid7

from .infra.config import startup
from .infra.context import RequestContext
from .infra.database import create_pool
from .infra.errors import DomainError
from .infra.tracing import Trace
from .modules.access import api as access
from .modules.logic import api as logic


async def grant(issuer: str, subject: str) -> None:
    """严格按签发方和主体标识指定应急管理员。"""
    engine = create_pool(startup())
    ctx = RequestContext(Trace(str(uuid7()), secrets.token_hex(16)))
    try:
        async with engine.begin() as conn:
            await access.grant_admin(conn, ctx, issuer, subject)
        print(f"已授予管理员权限，审计请求编号 {ctx.trace.request_id}")
    finally:
        await engine.dispose()


def main() -> None:
    """打包只读本地文件，不需要加载服务凭据。"""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="resource", required=True)
    admin = commands.add_parser("admin")
    admin.add_argument("command", choices=["grant"])
    admin.add_argument("--iss", required=True)
    admin.add_argument("--sub", required=True)
    functions = commands.add_parser("functions")
    functions.add_argument("command", choices=["pack"])
    functions.add_argument("source", type=Path)
    functions.add_argument("destination", type=Path)
    args = parser.parse_args()
    try:
        if args.resource == "functions":
            output = logic.pack(args.source, args.destination)
            print(f"已打包 {output.parent.name} {output.name}")
            return
        if not args.iss.strip() or not args.sub.strip():
            parser.error("签发方和主体标识不能为空")
        asyncio.run(grant(args.iss, args.sub), loop_factory=asyncio.SelectorEventLoop)
    except DomainError as exc:
        raise SystemExit(exc.detail or exc.code) from None
