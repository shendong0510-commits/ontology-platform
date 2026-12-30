"""只在受限子进程内核对登记内容、加载纯 Python 入口并逐主体调用。"""

import fcntl
import hashlib
import importlib
import json
import os
import re
import socket
import stat
import sys
import zlib  # noqa: F401  压缩制品导入前加载标准库解压器
from datetime import date, datetime
from decimal import Decimal
from zoneinfo import ZoneInfo

sys.path.insert(0, "/opt/executor")
from isolation import limits, require, restrict

MAX_REPLY = 1 << 20


def registered(digest, extension, maximum):
    require(re.fullmatch("[0-9a-f]{64}", digest))
    path = f"/artifacts/{digest}.{extension}"
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_size <= maximum)
        data = source.read(maximum + 1)
    require(len(data) <= maximum and hashlib.sha256(data).hexdigest() == digest)
    return data


def prepare(request):
    manifest = json.loads(registered(request["manifest"], "json", 2 << 20))
    require(manifest["readOnly"] is True and manifest["python"] == "3.15")
    require(manifest["artifact"]["sha256"] == request["artifact"])
    entry = next(item for item in manifest["entries"] if item["entry"] == request["entry"])
    require(entry["implementation"] == "python")
    require(entry["module"] == request["module"] and entry["function"] == request["function"])
    for group in ("inputs", "outputs"):
        require(entry[group].keys() == request[group].keys())
        for name, item in entry[group].items():
            kind = request[group][name]
            if item["type"] == "objects":
                require(set(kind) == {"key", *item["source"]["objects"]["select"]})
            else:
                require(kind == item["type"])
    # 封存核过摘要的同一份字节，导入期间不再打开登记路径。
    data = registered(request["artifact"], "zip", 32 << 20)
    fd = os.memfd_create("function", os.MFD_ALLOW_SEALING | os.MFD_CLOEXEC)
    require(os.write(fd, data) == len(data))
    seals = fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE
    fcntl.fcntl(fd, fcntl.F_ADD_SEALS, seals)
    return f"/proc/self/fd/{fd}"


def load(request, archive):
    sys.path[:0] = [archive, archive + "/vendor"]
    name = request["module"]
    module = importlib.import_module(name)
    require(module.__file__ == archive + "/" + name.replace(".", "/") + ".py")
    fn = getattr(module, request["function"])
    require(callable(fn) and fn.__module__ == name)
    return fn


def argument(kind, value, zone):
    if value is None:
        return None
    if isinstance(kind, dict):
        return [{k: argument(t, row[k], zone) for k, t in kind.items()} for row in value]
    if kind == "timestamp":
        require(zone is not None)
        return datetime.fromisoformat(value.upper()).astimezone(zone)
    if kind == "date":
        return date.fromisoformat(value)
    if kind == "decimal":
        return Decimal(value)
    return value


def output(kind, value):
    if value is None:
        return None
    valid = {
        "integer": int,
        "duration": int,
        "boolean": bool,
        "string": str,
        "timestamp": datetime,
        "date": date,
        "decimal": Decimal,
    }
    if type(value) is not valid[kind]:
        raise TypeError("输出类型与声明不符。")
    if kind in {"integer", "duration"} and abs(value) >= 2**53:
        raise ValueError("整数超出允许范围。")
    if kind == "timestamp" and value.utcoffset() is None:
        raise ValueError("时间缺少时区。")
    if kind in {"timestamp", "date"}:
        return value.isoformat()
    if kind == "decimal":
        if not value.is_finite() or abs(value.adjusted()) > MAX_REPLY:
            raise ValueError("小数超出允许范围。")
        if not value:
            return "0"
        text = format(value, "f")
        return text.rstrip("0").rstrip(".") if "." in text else text
    if kind == "string" and "\0" in value:
        raise ValueError("文本含无效字符。")
    return value


def calculate(fn, request):
    zone = ZoneInfo(request["timezone"]) if request.get("timezone") else None
    expected = request["outputs"]
    results = []
    for subject in request["subjects"]:
        item = {"key": subject["key"]}
        try:
            values = {
                name: argument(kind, subject["values"][name], zone)
                for name, kind in request["inputs"].items()
            }
            raw = fn(**values)
            if type(raw) is not dict or raw.keys() != expected.keys():
                raise TypeError("输出名称与声明不符。")
            item["outputs"] = {k: output(t, raw[k]) for k, t in expected.items()}
        except MemoryError:
            raise
        except BaseException as exc:  # noqa: BLE001  登记函数可自行退出，按主体隔离失败
            message = str(exc)[:240].replace("\0", "").splitlines()
            item["failed"] = {
                "type": type(exc).__name__[:80],
                "message": message[0] if message else "",
            }
        results.append(item)
    return json.dumps({"results": results}, ensure_ascii=False, separators=(",", ":")).encode()


def check():
    require(not os.environ)
    for probe in (
        lambda: socket.socket(),
        lambda: socket.socket(socket.AF_UNIX),
        lambda: os.open("/proc/1/environ", os.O_RDONLY),
        lambda: os.listdir("/artifacts"),
        lambda: os.open("/dev/shm/test", os.O_CREAT | os.O_WRONLY),
    ):
        try:
            probe()
        except PermissionError:
            continue
        raise RuntimeError("权限未收窄")
    return b"ready"


def execute():
    if sys.argv[1:] == ["--check"]:
        restrict()
        return check()
    try:
        request = json.load(sys.stdin.buffer)
        archive = prepare(request)
    except MemoryError:
        raise
    except OSError, KeyError, TypeError, ValueError, RuntimeError, StopIteration:
        return b'{"error":{"kind":"artifact"}}'
    restrict()
    try:
        fn = load(request, archive)
    except MemoryError:
        raise
    except BaseException:  # noqa: BLE001  导入失败不可返回制品内部信息
        return b'{"error":{"kind":"artifact"}}'
    reply = calculate(fn, request)
    return reply if len(reply) <= MAX_REPLY else b'{"error":{"kind":"size"}}'


if __name__ == "__main__":
    limits()
    channel = os.dup(1)
    os.dup2(2, 1)
    try:
        result = execute()
    except MemoryError:
        result = b'{"error":{"kind":"memory"}}'
    with os.fdopen(channel, "wb") as stream:
        stream.write(result)
