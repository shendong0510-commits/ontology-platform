"""加载本机明确配置的内容包。命令行按精确版本封存可信实现和签名。"""

import argparse
import json
import re
import sys
import tempfile
from collections import Counter
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from functools import cache
from io import TextIOWrapper
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from server.kernel.ontology.models import FunctionRelease
from server.kernel.ontology.value_types import VERSION_PATTERN
from server.kernel.ontology.yaml_codec import loads
from server.kernel.storage.errors import DomainError

from .trusted_registry import Registration, measure_trusted_digest
from .trusted_worker import local_path, package_bytes

ROOT = Path(__file__).resolve().parents[3]
CONTENT_CONFIG = ROOT / "data" / "content.json"
CONTENT_NAME = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
CONTENT_PARTS = ("ontology", "dataAssets", "evaluation", "tests")
type Doc = dict[str, Any]
type Entries = dict[tuple[str, str], Registration]
type Catalog = tuple[Entries, list[Doc]]
type ContentPaths = Sequence[str | Path]

_content: ContextVar[Catalog | None] = ContextVar("trusted_content", default=None)


def _directory(path: Path) -> Path:
    path = local_path(path)
    if not path.is_dir():
        raise ValueError("路径须为本机目录")
    return path


def _relative_directory(root: Path, value: Any) -> Path:
    if not isinstance(value, str) or not value.strip() or ":" in value:
        raise ValueError("清单中的位置须为内容目录内的相对路径")
    relative = Path(value.replace("\\", "/"))
    if relative.anchor or ".." in relative.parts:
        raise ValueError("清单中的位置须为内容目录内的相对路径")
    return _directory(root / relative)


def _manifest(content: str | Path) -> tuple[str, Path]:
    if not str(content).strip():
        raise ValueError("内容目录为空")
    try:
        root = _directory(Path(content))
    except FileNotFoundError:
        raise ValueError("内容目录不存在") from None
    try:
        path = local_path(root / "content.yaml")
    except FileNotFoundError:
        raise ValueError("内容目录缺少 content.yaml") from None
    if not path.is_file():
        raise ValueError("content.yaml 须为文件")
    try:
        with path.open(encoding="utf-8") as handle:
            text = handle.read(65537)
        if len(text) > 65536:
            raise ValueError("content.yaml 超过 65536 字符")
        manifest = loads(text, metadata_aliases=False)
    except DomainError as exc:
        raise ValueError(f"content.yaml 无效：{exc.message}") from exc
    name = manifest.get("name")
    label = manifest.get("displayName")
    if (
        not isinstance(name, str)
        or not CONTENT_NAME.fullmatch(name)
        or len(name) > 80
        or not isinstance(label, str)
        or not label.strip()
        or "ontology" not in manifest
        or manifest.keys() - {"name", "displayName", *CONTENT_PARTS}
    ):
        raise ValueError("content.yaml 须含有效的 name、displayName 和 ontology")
    parts = {}
    for key in CONTENT_PARTS:
        if key not in manifest:
            continue
        try:
            parts[key] = _relative_directory(root, manifest[key])
        except FileNotFoundError:
            raise ValueError(f"content.yaml 的 {key} 目录不存在") from None
    return name, parts["ontology"] / "functions"


def _module(directory: Path, name: str) -> Path:
    if not re.fullmatch(r"[a-z][a-z0-9_]*\.py", name):
        raise ValueError("模块须为本目录的 Python 文件")
    path = local_path(directory / name)
    if not path.is_file():
        raise ValueError("登记模块缺失或指向目录外")
    return path


def _parse(domain: str, directory: Path, entry: Doc) -> Registration:
    name = entry["name"]
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*", name):
        raise ValueError("函数登记名无效")
    for key in ("implementationVersion", "signatureVersion"):
        if not re.fullmatch(VERSION_PATTERN, entry[key]):
            raise ValueError("版本必须为精确版本")
    ref = f"{domain}.{name}"
    if len(ref) > 100:
        raise ValueError("带目录前缀的登记名过长")
    release = FunctionRelease.model_validate(
        {
            "parameters": entry["parameters"],
            "returns": entry["returns"],
            "signatureVersion": entry["signatureVersion"],
            "implementationVersion": entry["implementationVersion"],
            "implementationState": "trusted",
            "trustedImplementation": {"id": ref, "digest": "0" * 64, "inputs": entry["inputs"]},
        }
    ).model_dump()
    package = _module(directory, entry["module"])
    shared = tuple(_module(directory, n) for n in entry.get("shared", []))
    if len(set((package, *shared))) != 1 + len(shared) or any(
        p.stem in sys.stdlib_module_names for p in shared
    ):
        raise ValueError("公共模块重名")
    return Registration(
        ref,
        entry["implementationVersion"],
        entry["signatureVersion"],
        release["parameters"],
        release["returns"],
        entry["inputs"],
        package,
        entry.get("digest", ""),
        shared,
    )


def _entries(directory: Path) -> list[Doc]:
    manifest = local_path(directory / "registry.json")
    if not manifest.is_file():
        raise ValueError("登记文件须为本机文件")
    entries = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(entries, list) or not all(isinstance(e, dict) for e in entries):
        raise ValueError("登记文件须为条目列表")
    return entries


def _rejection(id: str, reason: str, version: str | None = None) -> Doc:
    return {"id": id, "implementationVersion": version, "reason": reason}


def discover(paths: ContentPaths) -> Catalog:
    available: Entries = {}
    rejected: list[Doc] = []
    manifests = []
    for path in paths:
        try:
            domain, directory = _manifest(path)
        except (OSError, ValueError) as exc:
            rejected.append(_rejection(str(path), str(exc)))
        else:
            manifests.append((path, domain, directory))
    names = Counter(domain for _, domain, _ in manifests)
    for path, domain, directory in manifests:
        if names[domain] > 1:
            rejected.append(_rejection(domain, f"内容登记名重复：{path}"))
            continue
        try:
            _directory(directory)
        except FileNotFoundError:
            # 没有可信实现的内容包也可以连接到平台。
            continue
        except (OSError, ValueError) as exc:
            rejected.append(_rejection(domain, str(exc)))
            continue
        try:
            entries = _entries(directory)
        except (OSError, ValueError, RecursionError) as exc:
            rejected.append(_rejection(domain, f"无法读取 functions/registry.json：{exc}"))
            continue
        keys = Counter((str(e.get("name")), str(e.get("implementationVersion"))) for e in entries)
        for entry in entries:
            name, version = str(entry.get("name", "?")), str(entry.get("implementationVersion", ""))
            try:
                if keys[name, version] > 1:
                    raise ValueError("同名同版本重复登记")
                reg = _parse(domain, directory, entry)
                _, _, sha = package_bytes(reg.package, reg.shared)
                if (
                    sha != entry["codeSha256"]
                    or measure_trusted_digest(reg) != reg.pinned_digest
                    or entry["pinnedVersion"] != reg.version
                ):
                    raise ValueError("代码、版本或登记契约摘要不符")
                available[reg.id, reg.version] = reg
            except (KeyError, TypeError, OSError, ValueError, DomainError) as exc:
                reason = (
                    str(exc) if type(exc) in (ValueError, OSError) else "登记字段或实现文件无效"
                )
                rejected.append(_rejection(f"{domain}.{name}", reason, version))
    return available, rejected


@cache
def _configured_content() -> Catalog:
    try:
        config = local_path(CONTENT_CONFIG)
        paths = json.loads(config.read_text(encoding="utf-8"))
        if not isinstance(paths, list) or not all(isinstance(path, str) for path in paths):
            raise ValueError("须为内容目录路径列表")
        return discover([ROOT / path if path else path for path in paths])
    except FileNotFoundError:
        return {}, []
    except (OSError, ValueError, RecursionError) as exc:
        return {}, [_rejection(str(CONTENT_CONFIG), f"无法读取本机内容配置：{exc}")]


def installed() -> Catalog:
    catalog = _content.get()
    return _configured_content() if catalog is None else catalog


@contextmanager
def use_content(catalog: Catalog) -> Iterator[None]:
    token = _content.set(catalog)
    try:
        yield
    finally:
        _content.reset(token)


def pin(content: str | Path) -> None:
    domain, directory = _manifest(content)
    entries = _entries(directory)
    seen = set()
    changed = False
    for entry in entries:
        reg = _parse(domain, directory, entry)
        key = reg.id, reg.version
        if key in seen:
            raise ValueError(f"{reg.id} {reg.version} 重复登记")
        seen.add(key)
        digest = measure_trusted_digest(reg)
        if entry.get("digest") and digest != reg.pinned_digest:
            old = entry["pinnedVersion"]
            if tuple(map(int, reg.version.split("."))) <= tuple(map(int, old.split("."))):
                raise ValueError(f"{reg.id} 代码或契约已改变，请先升 implementationVersion")
        _, _, sha = package_bytes(reg.package, reg.shared)
        pinned = {"codeSha256": sha, "digest": digest, "pinnedVersion": reg.version}
        if any(entry.get(key) != value for key, value in pinned.items()):
            entry.update(pinned)
            changed = True
    if not changed:
        return
    path = directory / "registry.json"
    handle = tempfile.NamedTemporaryFile(
        mode="w", dir=directory, encoding="utf-8", newline="\n", delete=False
    )
    temp = Path(handle.name)
    try:
        with handle:
            json.dump(entries, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, TextIOWrapper):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="封存本体可信函数的实现版本、代码摘要和契约摘要")
    parser.add_argument("content", help="包含 content.yaml 的本机内容目录")
    args = parser.parse_args()
    try:
        pin(args.content)
    except (OSError, KeyError, TypeError, ValueError, DomainError, ValidationError) as error:
        parser.exit(1, f"{error}\n")
