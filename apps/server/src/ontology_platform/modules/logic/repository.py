"""批准目录以包和版本定位。预检成功后只从按原始字节摘要存放的登记库回读。"""

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

from ...infra import canonical
from ...infra.errors import DomainError, validate_input
from ...infra.idempotency import Data
from .artifacts import MAX_ARTIFACT, build_zip, inspect_zip, python_source, reject
from .expressions import check_entry
from .measure_binding import check_measure

_SCHEMA = json.loads(
    (Path(__file__).parents[2] / "generated/manifest.json").read_text(encoding="utf-8")
)
_MAX_MANIFEST = 2 * 1024 * 1024


def _unique(pairs: list[tuple[str, object]]) -> Data:
    result: Data = {}
    for key, value in pairs:
        if key in result or "\x00" in key:
            reject("清单字段重复或名称无效。")
        result[key] = value
    return result


def _load(raw: bytes) -> Data:
    """同一个字段只能有一种解释，原始字节用于计算清单摘要。"""
    try:
        result = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
        if not isinstance(result, dict) or b"\\u0000" in canonical.encode(result):
            reject("请检查清单内容。")
        return result
    except ValueError, RecursionError:
        reject("请检查清单的 UTF-8 编码和 JSON 格式。")


def _validate(doc: Data) -> None:
    try:
        validate_input(_SCHEMA, doc)
    except DomainError, RecursionError:
        reject("请核对只读声明、版本、入口和输入输出格式。")
    entries: set[str] = set()
    for entry in doc["entries"]:
        if entry["entry"] in entries:
            reject("同一版本不能有重名的入口。")
        entries.add(entry["entry"])
        if entry["implementation"] in {"expression", "python"}:
            check_entry(entry)
        elif "measure" in entry:
            check_measure(entry["measure"], entry)


def _read(path: Path, limit: int) -> bytes:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        reject("文件不存在、不是普通文件或过大。")
    with path.open("rb") as handle:
        raw = handle.read(limit + 1)
    if len(raw) > limit:
        reject("文件过大。")
    return raw


def _location(root: Path, package: str, version: str) -> Path:
    """同样检查目录枚举和直接选择，禁止经符号链接、目录联接或父路径离开批准目录。"""
    for segment in (package, version):
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", segment) or segment.endswith("."):
            reject("请从发布目录中选择包和版本。")
        root = root / segment
        if root.is_symlink() or root.is_junction():
            reject("发布目录不允许使用链接。")
    return root


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _retain(root: Path, raw: bytes, suffix: str) -> None:
    """同卷临时文件写完再原子建名。并发登记不覆盖已有内容，已有文件也核对一次。"""
    target = root / (_sha(raw) + suffix)
    if not target.exists():
        with NamedTemporaryFile(dir=root, delete_on_close=False) as handle:
            handle.write(raw)
            handle.close()
            try:
                target.hardlink_to(handle.name)
            except FileExistsError:
                pass
    if _read(target, len(raw)) != raw:
        reject("登记库中的同名文件与摘要不符。")


@dataclass(frozen=True)
class Package:
    manifest: Data
    raw: bytes
    artifact: bytes | None

    def entry(self, name: str) -> Data:
        entries: list[Data] = self.manifest["entries"]
        for entry in entries:
            if entry["entry"] == name:
                return entry
        reject("所选版本中没有这个入口。")

    def implementation(self, entry: Data) -> Data:
        doc = self.manifest
        return {
            "kind": entry["implementation"],
            "entry": entry["entry"],
            "manifest": _sha(self.raw),
            **{k: doc[k] for k in ("package", "version", "dependencies")},
            **{k: entry[k] for k in ("module", "function") if k in entry},
            **(
                {"artifact": doc["artifact"]["sha256"]}
                if self.artifact is not None and entry["implementation"] in {"expression", "python"}
                else {}
            ),
        }


@dataclass(frozen=True)
class Repository:
    source: str | None
    artifacts: str | None

    def _root(self) -> Path:
        if not self.source or not Path(self.source).is_dir():
            raise DomainError("dependency_unavailable", "请配置可读的函数发布目录。")
        return Path(self.source).resolve()

    def list_entries(self) -> list[Data]:
        """目录只提供选择项。一个未完整同步的版本不影响选择其他版本。"""
        root = self._root()
        items = []
        for package in root.iterdir():
            if not package.is_dir() or package.is_symlink() or package.is_junction():
                continue
            for folder in package.iterdir():
                try:
                    path = _location(root, package.name, folder.name)
                    doc = _load(_read(path / "manifest.json", _MAX_MANIFEST))
                    if doc.get("package") != package.name or doc.get("version") != folder.name:
                        continue
                    validate_input(_SCHEMA, doc)
                except DomainError, OSError, RecursionError:
                    continue
                for entry in doc["entries"]:
                    items.append(
                        {
                            "package": package.name,
                            "version": folder.name,
                            "entry": entry["entry"],
                            "implementation": entry["implementation"],
                        }
                    )
        return sorted(items, key=lambda item: (item["package"], item["version"], item["entry"]))

    def retain(self, package: Package) -> None:
        if not self.artifacts:
            raise DomainError("dependency_unavailable", "请先配置函数登记库。")
        root = Path(self.artifacts).resolve()
        if root.is_relative_to(self._root()):
            raise DomainError("dependency_unavailable", "登记库应独立于只读发布目录。")
        try:
            root.mkdir(exist_ok=True, parents=True)
            if package.artifact is not None:
                _retain(root, package.artifact, ".zip")
            _retain(root, package.raw, ".json")
        except OSError:
            raise DomainError(
                "dependency_unavailable", "无法保留登记文件，请检查登记库。"
            ) from None

    def preview_source(self, implementation: Data) -> Data:
        """只读已登记的精确版本，预览范围由定义和已核验清单共同确定。"""
        package = self.read(
            implementation["package"], implementation["version"], implementation["manifest"]
        )
        entry = package.entry(implementation["entry"])
        if package.implementation(entry) != implementation:
            reject("已登记的入口与此版本不一致。")
        if entry["implementation"] == "python" and package.artifact is not None:
            path, first, source = python_source(package.artifact, entry)
        elif entry["implementation"] == "expression":
            path, first = "manifest.json", 1
            outputs = {k: {"cases": v["cases"]} for k, v in entry["outputs"].items()}
            source = json.dumps({"outputs": outputs}, indent=2, ensure_ascii=False)
        else:
            raise DomainError("not_found")
        snippet = "\n".join(source[:65536].split("\n", 400)[:400])
        return {
            **{k: implementation[k] for k in ("kind", "package", "version", "entry", "manifest")},
            "path": path,
            "startLine": first,
            "source": snippet,
            "truncated": source != snippet,
        }

    def read(self, package: str, version: str, digest: str | None = None) -> Package:
        """预检从批准目录读。草稿、送审和发布只认登记库，不回退到同名文件。"""
        try:
            if digest is None:
                folder = _location(self._root(), package, version)
                path = folder / "manifest.json"
            else:
                if not self.artifacts or not re.fullmatch("[a-f0-9]{64}", digest):
                    reject("无法定位已登记的清单。")
                folder = Path(self.artifacts)
                path = folder / (digest + ".json")
            raw = _read(path, _MAX_MANIFEST)
            if digest is not None and _sha(raw) != digest:
                reject("登记清单摘要不符。")
            doc = _load(raw)
            _validate(doc)
            if doc["package"] != package or doc["version"] != version:
                reject("包或版本和清单不符。")
            data = None
            if artifact := doc.get("artifact"):
                filename = artifact["file"] if digest is None else artifact["sha256"] + ".zip"
                data = _read(folder / filename, MAX_ARTIFACT)
                if _sha(data) != artifact["sha256"]:
                    reject("制品摘要和清单不符。")
                if inspect_zip(data, doc["entries"]) != sorted(
                    doc["dependencies"], key=lambda d: d["name"]
                ):
                    reject("制品内的依赖名称或版本与清单不同。")
            return Package(doc, raw, data)
        except OSError, ValueError, RecursionError:
            reject("无法核对登记文件，请检查目录及内容。")


def pack(source: Path, destination: Path) -> Path:
    """从 functions.json 和本地源码打包。版本目录整体写入，已有版本不替换。"""
    doc = _load(_read(source / "functions.json", _MAX_MANIFEST))
    if "artifact" in doc or "dependencies" in doc:
        reject("制品和依赖清单由打包命令生成。")
    entries = doc.get("entries")
    if not isinstance(entries, list) or not all(isinstance(e, dict) for e in entries):
        reject("请提供入口列表。")
    python = any(e.get("implementation") == "python" for e in entries)
    doc["dependencies"] = []
    if python:
        doc.setdefault("python", "3.15")
        doc["artifact"] = {"file": "source.zip", "sha256": "0" * 64}
    _validate(doc)
    path = _location(destination, doc["package"], doc["version"])
    if path.exists():
        raise DomainError("state_conflict", "这个包的版本已经发布。")
    if python:
        data = build_zip(source)
        doc["artifact"] = {"file": f"{doc['package']}-{doc['version']}.zip", "sha256": _sha(data)}
        doc["dependencies"] = inspect_zip(data, entries)
        _validate(doc)
    raw = canonical.encode(doc)
    if len(raw) > _MAX_MANIFEST:
        reject("清单不能超过 2 MiB。")
    path.parent.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory(dir=path.parent) as stage:
        temp = Path(stage) / "release"
        temp.mkdir()
        if python:
            (temp / doc["artifact"]["file"]).write_bytes(data)
        (temp / "manifest.json").write_bytes(raw)
        try:
            temp.rename(path)
        except OSError:
            if path.exists():
                raise DomainError("state_conflict", "这个包的版本已经发布。") from None
            raise
    return path
