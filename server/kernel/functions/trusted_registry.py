"""按稳定 ID、精确版本和摘要加载、校验与执行可信实现。"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .trusted_worker import package_bytes

if TYPE_CHECKING:
    from server.kernel.storage.errors import DomainError

type Document = dict[str, Any]
MAX_IO_BYTES = 64 * 1024
# 200 行 × 32 列 × 每格约 160 字节（含键名和 JSON 开销），向上取整到 1 MiB。
MAX_STRUCT_BYTES = 1024 * 1024
# 500–1000 行的有类型输入投影可超过 64 KiB。
MAX_ROWS_INPUT_BYTES = 1024 * 1024
WORKER = Path(__file__).with_name("trusted_worker.py").resolve()


@dataclass(frozen=True)
class Registration:
    id: str
    version: str
    signature_version: str
    parameters: list[Document]
    returns: Document
    inputs: dict[str, Document]
    package: Path
    pinned_digest: str
    shared: tuple[Path, ...] = ()

    def contract(self) -> Document:
        return {
            "id": self.id,
            "signatureVersion": self.signature_version,
            "implementationVersion": self.version,
            "parameters": self.parameters,
            "returns": self.returns,
            "inputs": self.inputs,
        }


# 开发者在此登记经审核的实现。空工作区仍可定义和执行表达式函数。
REGISTRY: dict[tuple[str, str], Registration] = {}


@dataclass(frozen=True)
class TrustedImplementation:
    registration: Registration
    code_sha: str
    digest: str

    @property
    def inputs(self) -> dict[str, Document]:
        return self.registration.inputs


def _error(code: str, message: str, status: int = 422) -> DomainError:
    # The kernel also consumes the registry while initializing the service.
    from server.kernel.storage.errors import DomainError

    return DomainError(code, message, status)


def _load(registration: Registration) -> TrustedImplementation:
    try:
        _, _, sha = package_bytes(registration.package, registration.shared)
    except OSError:
        raise _error("FUNCTION_IMPLEMENTATION_UNAVAILABLE", "本机可信代码包不可用", 409) from None
    manifest = {**registration.contract(), "codeSha256": sha}
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode("ascii")
    return TrustedImplementation(registration, sha, hashlib.sha256(canonical).hexdigest())


def _registrations() -> dict[tuple[str, str], Registration]:
    from .trusted_discovery import installed

    packages, _ = installed()
    return {**packages, **REGISTRY}


def trusted_catalog() -> Document:
    from server.kernel.storage.errors import DomainError

    from .trusted_discovery import installed

    _, failed = installed()
    rejected = list(failed)
    items = []
    for reg in sorted(_registrations().values(), key=lambda r: (r.id, r.version)):
        try:
            impl = _load(reg)
            if impl.digest != reg.pinned_digest:
                raise _error("FUNCTION_IMPLEMENTATION_CHANGED", "代码或登记契约摘要不符", 409)
        except DomainError as exc:
            rejected.append(
                {"id": reg.id, "implementationVersion": reg.version, "reason": exc.message}
            )
        else:
            items.append({**reg.contract(), "digest": impl.digest, "codeSha256": impl.code_sha})
    return {"items": items, "total": len(items), "rejected": rejected}


def list_trusted() -> list[Document]:
    items: list[Document] = trusted_catalog()["items"]
    return items


def measure_trusted_digest(registration: Registration) -> str:
    """Calculate a build digest for developer review before pinning a new version."""
    return _load(registration).digest


def get_trusted_digest(id: str, version: str) -> str | None:
    from server.kernel.storage.errors import DomainError

    reg = _registrations().get((id, version))
    if reg is None:
        return None
    try:
        measured = measure_trusted_digest(reg)
    except DomainError:
        return None
    return measured if measured == reg.pinned_digest else None


def resolve_trusted(release: Document) -> TrustedImplementation:
    from .function_definitions import signature_contract

    reference = release.get("trustedImplementation")
    if not isinstance(reference, dict) or set(reference) not in (
        {"id", "digest"},
        {"id", "digest", "inputs"},
    ):
        raise _error("FUNCTION_REFERENCE_INVALID", "请选择登记的可信实现和摘要")
    reg = _registrations().get((reference["id"], release.get("implementationVersion", "")))
    if reg is None:
        raise _error("FUNCTION_IMPLEMENTATION_UNAVAILABLE", "本机未登记此精确实现版本", 409)
    impl = _load(reg)
    if impl.digest != reg.pinned_digest or impl.digest != reference["digest"]:
        raise _error("FUNCTION_IMPLEMENTATION_CHANGED", "可信代码包或登记契约的摘要已变化", 409)
    if "inputs" in reference and reference["inputs"] != reg.inputs:
        raise _error("FUNCTION_IMPLEMENTATION_CHANGED", "读取声明与可信登记的摘要不一致", 409)
    if (
        release.get("signatureVersion") != reg.signature_version
        or "parameters" not in release
        or "returns" not in release
        or signature_contract(release["parameters"], release["returns"])
        != signature_contract(reg.parameters, reg.returns)
    ):
        raise _error("FUNCTION_TYPE_MISMATCH", "函数签名与可信实现登记的契约不一致")
    return impl


def _encode_inputs(impl: TrustedImplementation, inputs: Document) -> bytes:
    if inputs.keys() != impl.inputs.keys():
        raise _error("FUNCTION_TYPE_MISMATCH", "计算输入与登记的读取声明不一致")
    try:
        payload = json.dumps(inputs, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError, RecursionError):
        raise _error("FUNCTION_TYPE_MISMATCH", "可信计算输入无法表示为 JSON") from None
    has_rows = any(v.get("op") == "rows" for v in impl.inputs.values())
    limit = MAX_ROWS_INPUT_BYTES if has_rows else MAX_IO_BYTES
    if len(payload) > limit:
        raise _error("FUNCTION_BUDGET_EXCEEDED", f"可信计算输入超过 {limit // 1024} KiB")
    return payload


def _worker_error(code: int, limit: int = MAX_IO_BYTES) -> DomainError:
    if code == 2:
        return _error("FUNCTION_IMPLEMENTATION_CHANGED", "执行前可信代码包已变化", 409)
    if code == 3:
        return _error("FUNCTION_BUDGET_EXCEEDED", f"可信计算结果超过 {limit // 1024} KiB")
    if code == 4:
        return _error("FUNCTION_TYPE_MISMATCH", "可信函数返回值无法表示为 JSON")
    return _error("FUNCTION_EXECUTION_FAILED", "可信函数执行失败")


def _output_limit(impl: TrustedImplementation) -> int:
    return MAX_STRUCT_BYTES if impl.registration.returns["base"] == "struct" else MAX_IO_BYTES


def _run_worker(
    impl: TrustedImplementation, payload: bytes, deadline: float, *, batch: bool = False
) -> Any:
    # The base executable avoids the Windows venv redirector. Killing this child
    # on timeout therefore stops the interpreter running the package itself.
    python = getattr(sys, "_base_executable", None) or sys.executable
    command = [
        python,
        "-I",
        "-S",
        "-B",
        str(WORKER),
        str(impl.registration.package),
        impl.code_sha,
        str(_output_limit(impl)),
    ]
    row_aliases = [k for k, v in impl.inputs.items() if v.get("op") == "rows"]
    if row_aliases:
        command.extend(["--row-inputs", json.dumps(row_aliases)])
    if impl.registration.shared:
        command.extend(["--shared", json.dumps([str(p) for p in impl.registration.shared])])
    if batch:
        command.append("--batch")
    environment = {"SystemRoot": os.environ["SystemRoot"]} if os.name == "nt" else {}
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise _error("FUNCTION_TIMEOUT", "函数读取或计算超过时间预算", 408)
    try:
        result = subprocess.run(
            command,
            input=payload,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=environment,
            cwd=WORKER.parent,
            close_fds=True,
            timeout=remaining,
            check=False,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except subprocess.TimeoutExpired:
        raise _error("FUNCTION_TIMEOUT", "可信函数超过时间预算，子进程已终止", 408) from None
    except OSError:
        raise _error("FUNCTION_EXECUTION_FAILED", "无法启动可信函数进程") from None
    if result.returncode:
        raise _worker_error(result.returncode, _output_limit(impl))
    try:
        return json.loads(result.stdout)
    except (ValueError, RecursionError):
        raise _error("FUNCTION_EXECUTION_FAILED", "可信函数未返回有效结果") from None


def run_trusted(impl: TrustedImplementation, inputs: Document, deadline: float) -> Any:
    return _run_worker(impl, _encode_inputs(impl, inputs), deadline)


def run_trusted_batch(
    impl: TrustedImplementation, inputs: list[Document], deadline: float
) -> list[Any | DomainError]:
    """Evaluate one page of authorized inputs in one process, preserving input order."""
    from server.kernel.storage.errors import DomainError
    from server.kernel.storage.read_limits import MAX_PAGE_SIZE

    if len(inputs) > MAX_PAGE_SIZE:
        raise _error("FUNCTION_BUDGET_EXCEEDED", "单次可信批量计算超过最大分页条数")
    values: list[Any | DomainError] = [None] * len(inputs)
    payloads: list[bytes] = []
    positions = []
    for index, item in enumerate(inputs):
        try:
            payloads.append(_encode_inputs(impl, item))
            positions.append(index)
        except DomainError as exc:
            values[index] = exc
    if not payloads:
        return values
    frames = _run_worker(impl, b"[" + b",".join(payloads) + b"]", deadline, batch=True)
    if not isinstance(frames, list) or len(frames) != len(positions):
        raise _worker_error(1)
    for index, frame in zip(positions, frames, strict=True):
        if not isinstance(frame, list) or not frame or type(frame[0]) is not int:
            raise _worker_error(1)
        if frame[0] == 0 and len(frame) == 2:
            values[index] = frame[1]
        elif frame[0] in (1, 3, 4) and len(frame) == 1:
            values[index] = _worker_error(frame[0], _output_limit(impl))
        else:
            raise _worker_error(1)
    return values
