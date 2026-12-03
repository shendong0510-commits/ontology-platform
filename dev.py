import argparse
import os
import socket
import subprocess
import sys
import threading
import time
from io import TextIOWrapper
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))


def _utf8_output() -> None:
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, TextIOWrapper):
            stream.reconfigure(encoding="utf-8")


if __name__ == "__main__":
    _utf8_output()
    python = ROOT / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")
    if not python.is_file():
        print("缺少项目虚拟环境 .venv，请先运行 uv sync --frozen --python 3.12", file=sys.stderr)
        raise SystemExit(1)
    if sys.version_info[:2] != (3, 12):
        print(f"请使用项目虚拟环境中的 Python 3.12 启动：{python}", file=sys.stderr)
        raise SystemExit(1)

import uvicorn  # noqa: E402

from server.app import create_app  # noqa: E402
from server.kernel import DomainError  # noqa: E402
from server.kernel.functions.trusted_discovery import ContentPaths  # noqa: E402
from server.local.owner import prepare_profiles  # noqa: E402
from server.local.ports import PortConfigurationError, resolve_ports  # noqa: E402
from server.local.processes import ChildTree, npm_command  # noqa: E402
from server.local.workspace import prepare_workspace  # noqa: E402


def bind_backend(port: int | None = None) -> socket.socket:
    if port is None:
        port = resolve_ports().backend
    if type(port) is not int or port == 5173 or not 0 <= port <= 65535:
        raise RuntimeError("端口无效；5173 保留给用户服务")
    bound = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if os.name == "nt":
            bound.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        bound.bind(("127.0.0.1", port))
        bound.listen(128)
        return bound
    except OSError as exc:
        bound.close()
        raise RuntimeError(f"后端端口 {port} 绑定失败，可能已被占用：{exc}") from exc


def run(
    dev_mode: bool = False,
    *,
    profile: str | None = None,
    data_root: Path | None = None,
    allow: set[str] | None = None,
    port: int | None = None,
    content: ContentPaths | None = None,
    backend_only: bool = False,
) -> int:
    try:
        ports = resolve_ports()
    except PortConfigurationError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if port is None:
        port = ports.backend
    if sys.version_info[:2] != (3, 12):
        print("请使用项目 .venv\\Scripts\\python.exe（Python 3.12）启动", file=sys.stderr)
        return 1
    if not (dev_mode or backend_only) and not (ROOT / "web/dist/index.html").is_file():
        print("前端尚未构建，请先运行 npm.cmd run build", file=sys.stderr)
        return 1

    if type(port) is not int or port == 5173 or not 0 <= port <= 65535:
        print("端口无效；5173 保留给用户服务", file=sys.stderr)
        return 1
    if dev_mode and port != ports.backend:
        print(
            f"开发模式的本地代理连接当前工作区后端 {ports.backend}，请使用默认端口",
            file=sys.stderr,
        )
        return 1
    child: ChildTree | None = None
    bound: socket.socket | None = None
    reader: threading.Thread | None = None
    stopped = threading.Event()
    child_failed = threading.Event()
    try:
        bound = bind_backend(port)
        actual_port = bound.getsockname()[1]
        default_profile = profile or "workspace"
        allowed = allow or set()
        manager = prepare_workspace(data_root, default_profile, allowed)
        profiles = (default_profile, *sorted(allowed - {default_profile}))
        app = create_app(
            manager,
            local_profiles=profiles,
            local_ports=(actual_port, ports.vite) if dev_mode else (actual_port,),
            content=content,
        )
        server = uvicorn.Server(
            uvicorn.Config(app, log_level="info", access_log=False, proxy_headers=False)
        )
        if dev_mode:
            child = ChildTree()
            process = child.start([sys.executable, str(ROOT / "dev.py"), "--vite-child"])
            ready = threading.Event()

            def read_vite() -> None:
                assert process.stdout is not None
                for line in process.stdout:
                    print(line, end="", flush=True)
                    if f"http://127.0.0.1:{ports.vite}/" in line:
                        ready.set()

            reader = threading.Thread(target=read_vite, daemon=True)
            reader.start()
            deadline = time.monotonic() + 25
            while not ready.wait(0.05):
                if process.poll() is not None:
                    raise RuntimeError(
                        f"Vite 启动失败；检查 {ports.vite} 端口和上方错误。未改用其他端口"
                    )
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"Vite 端口 {ports.vite} 在 25 秒内未就绪")

            def watch_vite() -> None:
                while not stopped.wait(0.1):
                    if process.poll() is not None:
                        child_failed.set()
                        server.should_exit = True
                        return

            threading.Thread(target=watch_vite, daemon=True).start()
        print(
            "Ontology Platform · "
            + (f"http://127.0.0.1:{ports.vite}" if dev_mode else f"http://127.0.0.1:{actual_port}"),
            flush=True,
        )
        server.run(sockets=[bound])
        return 1 if child_failed.is_set() else 0
    except DomainError as exc:
        print(exc.code + "：" + exc.message, file=sys.stderr, flush=True)
        return 1
    except (OSError, RuntimeError) as exc:
        print(str(exc), file=sys.stderr, flush=True)
        return 1
    finally:
        stopped.set()
        if child is not None:
            child.close()
        if reader is not None:
            reader.join(timeout=3)
        if bound is not None:
            bound.close()


def main(*, backend_only: bool = False) -> int:
    _utf8_output()
    arguments = sys.argv[1:]
    if arguments[:1] == ["assets"]:
        from server.local.asset_cli import run_assets

        return run_assets(arguments[1:])
    if arguments == ["--vite-child"]:
        if sys.stdin.readline().strip() != "start":
            return 1
        return subprocess.call(npm_command(["run", "dev", "--workspace", "web"]), cwd=ROOT)
    if arguments[:2] in (["profiles", "create"], ["profiles", "reissue"]):
        owner = argparse.ArgumentParser(description="本机所有者创建档案，无匿名网络入口")
        owner.add_argument("profile")
        owner.add_argument("--data-root", type=Path)
        owner.add_argument("--allow-profile", action="append", default=[])
        owner.add_argument("--bootstrap-env", default="ONTOLOGY_BOOTSTRAP_TOKEN")
        options = owner.parse_args(arguments[2:])
        try:
            prepare_profiles(
                options.data_root,
                options.profile,
                set(options.allow_profile),
                options.bootstrap_env,
                reissue=arguments[1] == "reissue",
            )
        except (DomainError, OSError, PortConfigurationError) as exc:
            print(
                exc.message
                if isinstance(exc, DomainError)
                else str(exc)
                if isinstance(exc, PortConfigurationError)
                else "档案初始化失败",
                file=sys.stderr,
            )
            return 1
        return 0
    parser = argparse.ArgumentParser(description="Ontology Platform 本机启动器")
    if backend_only:
        parser.set_defaults(dev=False)
    else:
        parser.add_argument(
            "--dev",
            action="store_true",
            help="同时启动 Vite 和后端，端口可用环境变量 ONTOLOGY_PORT_OFFSET 偏移",
        )
    parser.add_argument("--profile", help="打开或由本机所有者创建指定档案")
    parser.add_argument("--data-root", type=Path, help="可信本机档案根目录")
    parser.add_argument(
        "--allow-profile", action="append", default=[], help="所有者配置的档案白名单"
    )
    parser.add_argument(
        "--port", type=int, help="指定本机服务端口；0 由系统分配，开发模式须与工作区配置一致"
    )
    parser.add_argument(
        "--content", action="append", metavar="目录", help="包含 content.yaml 的本机目录，可重复"
    )
    options = parser.parse_args(arguments)
    return run(
        options.dev,
        profile=options.profile,
        data_root=options.data_root,
        allow=set(options.allow_profile),
        port=options.port,
        content=options.content,
        backend_only=backend_only,
    )


if __name__ == "__main__":
    raise SystemExit(main())
