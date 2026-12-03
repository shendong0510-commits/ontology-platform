"""在隔离 Python 子进程中用已授权的 JSON 输入执行可信函数。"""

import hashlib
import json
import os
import stat
import sys
import sysconfig
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from types import CodeType, ModuleType
from typing import Any


def local_path(path: Path) -> Path:
    """逐级检查本机路径，拒绝网络盘和目录联接在内的重定向。"""
    if str(path).replace("\\", "/").startswith("//"):
        raise OSError("不接受网络路径或设备路径")
    path = Path.cwd() / path
    if path.anchor.replace("\\", "/").startswith("//"):
        raise OSError("不接受网络路径或设备路径")
    if os.name == "nt":
        import ctypes

        if not path.is_absolute() or ctypes.windll.kernel32.GetDriveTypeW(path.anchor) == 4:
            raise OSError("不接受网络路径或盘符相对路径")
    current = Path(path.anchor)
    for part in path.parts[1:]:
        if part == "..":
            current = current.parent
            continue
        if ":" in part or "\x00" in part:
            raise OSError("路径含不支持的字符")
        current /= part
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode) or (
            getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise OSError("路径不能包含符号链接或目录联接")
    return current


def package_bytes(path: Path, shared: tuple[Path, ...]) -> tuple[bytes, dict[str, bytes], str]:
    source = local_path(path).read_bytes().replace(b"\r\n", b"\n")
    modules = {p.stem: local_path(p).read_bytes().replace(b"\r\n", b"\n") for p in shared}
    sha = hashlib.sha256(source).hexdigest()
    if modules:
        # 文件名、边界和内容均参与摘要，单文件登记继续使用原指纹。
        parts = [("entry", sha), *((k, hashlib.sha256(v).hexdigest()) for k, v in modules.items())]
        sha = hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode("ascii")).hexdigest()
    return source, modules, sha


def _restrict_row_worker() -> None:
    # 登记代码可加载标准库做计算。平台文件、套接字和子进程均不属于取行输入。
    library = Path(sysconfig.get_path("stdlib")).resolve()
    native = Path(sys.base_prefix, "DLLs").resolve()
    blocked = (
        "socket.",
        "sqlite3.connect",
        "subprocess.",
        "ctypes.",
        "winreg.",
        "os.spawn",
        "os.exec",
        "os.system",
        "os.startfile",
        "os.fork",
        "os.posix_spawn",
        "os.kill",
        "os.remove",
        "os.rename",
        "os.mkdir",
        "os.rmdir",
        "os.link",
        "os.symlink",
        "os.truncate",
    )

    def check(event: str, args: tuple[Any, ...]) -> None:
        if event.startswith(blocked):
            raise PermissionError("可信取行仅接受已传入的数据")
        if event in ("open", "os.listdir", "os.scandir"):
            if not isinstance(args[0], (str, bytes)):
                raise PermissionError("不允许访问其他文件")
            path = Path(os.fsdecode(args[0])).resolve()
            if not (path.is_relative_to(library) or path.is_relative_to(native)):
                raise PermissionError("不允许访问平台文件")
            if event == "open" and (
                args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC)
                or path.suffix not in (".py", ".pyc", ".pyd", ".so")
            ):
                raise PermissionError("仅可读取标准库模块")

    sys.addaudithook(check)


def _row_value(value: Any, base: str) -> Any:
    if isinstance(value, list):
        return [_row_value(v, base) for v in value]
    if value is not None:
        if base == "timestamp":
            return datetime.fromisoformat(value)
        if base == "date":
            return date.fromisoformat(value)
        if base == "decimal":
            return Decimal(value)
        if base == "double":
            return float(value)
    return value


def _wire_result(value: Any) -> str:
    if isinstance(value, datetime):
        if value.utcoffset() is None or value.microsecond % 1000:
            raise ValueError("时间需要时区和毫秒精度")
        return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    raise TypeError("结果无法表示为 JSON")


def invoke(
    code: CodeType,
    inputs: dict[str, Any],
    size_limit: int,
    row_aliases: list[str],
    modules: dict[str, CodeType] | None = None,
) -> tuple[int, bytes]:
    # Each row gets the same fresh package globals as an individual invocation.
    namespace: dict[str, Any] = {"__name__": "trusted_package"}
    try:
        for alias in row_aliases:
            envelope = inputs[alias]
            for row in envelope["items"]:
                row["properties"] = {
                    k: _row_value(v, envelope["fieldTypes"][k]["base"])
                    for k, v in row["properties"].items()
                }
            inputs[alias] = envelope["items"]
        for name, compiled in (modules or {}).items():
            module = ModuleType(name)
            sys.modules[name] = module
            exec(compiled, module.__dict__)
        exec(code, namespace)
        result = namespace["run"](inputs)
    except Exception:
        return 1, b""
    try:
        encoded = json.dumps(
            result,
            ensure_ascii=False,
            allow_nan=False,
            default=_wire_result if row_aliases else None,
        ).encode("utf-8")
    except (TypeError, ValueError, RecursionError):
        return 4, b""
    return (0, encoded) if len(encoded) <= size_limit else (3, b"")


def main() -> int:
    path, expected_sha, size = sys.argv[1:4]
    size_limit = int(size)
    batch = "--batch" in sys.argv[4:]
    row_aliases = json.loads(sys.argv[5]) if sys.argv[4:5] == ["--row-inputs"] else []
    # Only the host selects this file. Verify and execute the same bytes, including
    # when a developer replaces the local package between validation and launch.
    shared = (
        tuple(Path(p) for p in json.loads(sys.argv[sys.argv.index("--shared") + 1]))
        if ("--shared" in sys.argv)
        else ()
    )
    try:
        source, modules, actual_sha = package_bytes(Path(path), shared)
    except OSError:
        return 2
    if actual_sha != expected_sha:
        return 2
    inputs = json.load(sys.stdin.buffer)
    with os.fdopen(os.dup(1), "wb") as reply, open(os.devnull, "wb") as quiet:
        os.dup2(quiet.fileno(), 1)
        os.dup2(quiet.fileno(), 2)
        code = compile(source, "<trusted package>", "exec")
        compiled = {name: compile(src, f"<{name}>", "exec") for name, src in modules.items()}
        if row_aliases:
            _restrict_row_worker()
        if not batch:
            status, encoded = invoke(code, inputs, size_limit, row_aliases, compiled)
            reply.write(encoded)
            return status
        reply.write(b"[")
        for index, item in enumerate(inputs):
            if index:
                reply.write(b",")
            status, encoded = invoke(code, item, size_limit, row_aliases, compiled)
            reply.write(b"[0," + encoded + b"]" if status == 0 else f"[{status}]".encode("ascii"))
        reply.write(b"]")
    return 0


if __name__ == "__main__":
    sys.exit(main())
