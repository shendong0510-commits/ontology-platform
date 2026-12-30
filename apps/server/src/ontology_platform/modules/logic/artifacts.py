"""从源码生成可重复的制品。只读 ZIP 成员和 Python 语法树，不提取文件、不导入模块。"""

import ast
import io
import re
import stat
import zlib
from email.parser import BytesHeaderParser
from pathlib import Path
from typing import Never
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile, ZipInfo

from ...infra.idempotency import Data
from .expressions import invalid

MAX_ARTIFACT = 32 * 1024 * 1024
MAX_CONTENTS = 64 * 1024 * 1024
_TYPES = {
    "integer": {"int"},
    "decimal": {"Decimal", "decimal.Decimal"},
    "timestamp": {"datetime", "datetime.datetime"},
    "date": {"date", "datetime.date"},
    "boolean": {"bool"},
    "string": {"str"},
    "objects": {"list[dict]"},
}


def reject(reason: str) -> Never:
    invalid(reason, "implementation", rule="LOG-001")


def _function(entry: Data, data: bytes) -> tuple[str, ast.FunctionDef]:
    """登记校验与预览都只定位同一具名顶层函数，不导入模块。"""
    try:
        source = data.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
        tree = ast.parse(source)
    except SyntaxError, ValueError, RecursionError:
        reject("入口模块不是有效的 UTF-8 Python 源码。")
    functions = [
        f for f in tree.body if isinstance(f, ast.FunctionDef) and f.name == entry["function"]
    ]
    if len(functions) != 1:
        reject("请核对模块顶层的函数名。")
    return source, functions[0]


def python_source(artifact: bytes, entry: Data) -> tuple[str, int, str]:
    """从已校验的包读取入口及其装饰器，排除同模块的其他定义和初始化代码。"""
    path = entry["module"].replace(".", "/") + ".py"
    with ZipFile(io.BytesIO(artifact)) as archive:
        source, node = _function(entry, archive.read(path))
    first = node.decorator_list[0].lineno if node.decorator_list else node.lineno
    return path, first, "\n".join(source.split("\n")[first - 1 : node.end_lineno])


def _signature(entry: Data, data: bytes) -> None:
    """所有输入按名字传递，类型注解只比较语法。"""
    _, function = _function(entry, data)
    args = function.args
    inputs = entry["inputs"]
    params = [*args.args, *args.kwonlyargs]
    if (
        args.posonlyargs
        or args.vararg
        or args.kwarg
        or len(params) != len(inputs)
        or {p.arg for p in params} != inputs.keys()
    ):
        reject("函数参数须与清单输入逐一对应。")
    for p in params:
        if not p.annotation or ast.unparse(p.annotation) not in _TYPES[inputs[p.arg]["type"]]:
            reject("请核对每个参数的类型标注。")


def _check_path(name: str) -> None:
    if (
        any(k in name for k in ("\\", ":", "\x00"))
        or any(p in {"", ".", ".."} or p.rstrip(" .") != p for p in name.split("/"))
        or not (name.endswith(".py") or name.startswith("vendor/"))
        or name.lower().endswith((".pyd", ".so", ".dll", ".dylib", ".pyc", ".pyo", ".pth"))
        or ".so." in name.lower()
    ):
        reject("制品只接受包内的源码和纯 Python 依赖。")


def inspect_zip(data: bytes, entries: list[Data]) -> list[Data]:
    """核对归档内实际入口和发行包的元数据，拒绝重名、链接及超出上限的制品。"""
    if len(data) > MAX_ARTIFACT:
        reject("压缩制品不能超过 32 MiB。")
    needed: dict[str, list[Data]] = {}
    for entry in entries:
        if entry["implementation"] == "python":
            path = entry["module"].replace(".", "/") + ".py"
            needed.setdefault(path, []).append(entry)
    dependencies: list[Data] = []
    names: set[str] = set()
    seen: set[str] = set()
    size = 0
    try:
        with ZipFile(io.BytesIO(data)) as archive:
            for item in archive.infolist():
                name = item.filename
                size += item.file_size
                if (
                    item.orig_filename != name
                    or name.casefold() in seen
                    or stat.S_IFMT(item.external_attr >> 16) not in {0, stat.S_IFREG, stat.S_IFDIR}
                    or item.compress_type not in {ZIP_STORED, ZIP_DEFLATED}
                    or item.flag_bits & 1
                    or size > MAX_CONTENTS
                ):
                    reject("请检查制品的重复路径、文件类型、压缩方式或解压大小。")
                seen.add(name.casefold())
                if item.is_dir():
                    if name.startswith("/") or ".." in name or "\\" in name or ":" in name:
                        reject("制品目录不合法。")
                    continue
                _check_path(name)
                source = archive.read(item)
                for entry in needed.pop(name, []):
                    _signature(entry, source)
                if re.fullmatch(r"vendor/[^/]+[.]dist-info/METADATA", name):
                    metadata = BytesHeaderParser().parsebytes(source)
                    package, version = metadata.get("Name"), metadata.get("Version")
                    if not package or not version or package.casefold() in names:
                        reject("依赖须提供唯一的名称和版本。")
                    names.add(package.casefold())
                    dependencies.append({"name": package, "version": version})
        if needed:
            reject("制品中没有找到声明的入口模块。")
        if any(n.startswith("vendor/") and not n.endswith("/") for n in seen) and not dependencies:
            reject("依赖缺少发行包的元数据。")
    except BadZipFile, RuntimeError, ValueError, EOFError, OSError, zlib.error:
        reject("制品无法读取，请重新打包。")
    return sorted(dependencies, key=lambda d: d["name"])


def build_zip(source: Path) -> bytes:
    """统一顺序、时间戳和权限，忽略本地解释器缓存。"""
    output = io.BytesIO()
    with ZipFile(output, "w") as archive:
        for path in sorted(source.rglob("*"), key=lambda p: p.as_posix()):
            if path.is_symlink() or path.is_junction():
                reject("源目录不能包含链接。")
            relative = path.relative_to(source)
            if path.is_dir() or "__pycache__" in relative.parts:
                continue
            if relative.parts[0] != "vendor" and path.suffix != ".py":
                continue
            _check_path(relative.as_posix())
            info = ZipInfo(relative.as_posix())
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o444) << 16
            archive.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED)
    return output.getvalue()
