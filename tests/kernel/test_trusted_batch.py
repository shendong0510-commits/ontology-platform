"""验证内核在临时档案中的行为。"""

import subprocess
import time
from dataclasses import replace
from textwrap import dedent

import pytest

from server.kernel.functions.trusted_registry import (
    MAX_IO_BYTES,
    MAX_ROWS_INPUT_BYTES,
    REGISTRY,
    measure_trusted_digest,
    resolve_trusted,
    run_trusted,
    run_trusted_batch,
)
from server.kernel.storage.errors import DomainError
from tests.fixtures.trusted import BRANCH_BUNDLES


def test_trusted_page_uses_one_worker_and_preserves_each_row(tmp_path, monkeypatch):
    package = tmp_path / "registered.py"
    package.write_text(
        dedent("""
            calls = 0

            def run(inputs):
                global calls
                calls += 1
                value = inputs["pagesRead"]
                if value == "large":
                    return "x" * 65537
                return int(value) + calls - 1
        """),
        encoding="utf-8",
    )
    reg = replace(BRANCH_BUNDLES, id="local.batch-probe", package=package)
    reg = replace(reg, pinned_digest=measure_trusted_digest(reg))
    monkeypatch.setitem(REGISTRY, (reg.id, reg.version), reg)
    impl = resolve_trusted(
        {
            "trustedImplementation": {"id": reg.id, "digest": reg.pinned_digest},
            "implementationVersion": reg.version,
            "signatureVersion": reg.signature_version,
            "parameters": reg.parameters,
            "returns": reg.returns,
        }
    )
    commands = []
    run = subprocess.run

    def record(*args, **kwargs):
        commands.append(args[0])
        return run(*args, **kwargs)

    monkeypatch.setattr(subprocess, "run", record)
    deadline = time.monotonic() + 5
    assert run_trusted_batch(impl, [], deadline) == []
    results = run_trusted_batch(
        impl,
        [
            {"pagesRead": "2"},
            {"wrongKey": 0},
            {"pagesRead": "bad"},
            {"pagesRead": "large"},
            {"pagesRead": "x" * MAX_IO_BYTES},
            {"pagesRead": "7"},
        ],
        deadline,
    )
    assert [item.code if isinstance(item, DomainError) else item for item in results] == [
        2,
        "FUNCTION_TYPE_MISMATCH",
        "FUNCTION_EXECUTION_FAILED",
        "FUNCTION_BUDGET_EXCEEDED",
        "FUNCTION_BUDGET_EXCEEDED",
        7,
    ]
    assert len(commands) == 1 and commands[0][-1] == "--batch"
    with pytest.raises(DomainError) as expired:
        run_trusted_batch(impl, [{"pagesRead": "1"}], time.monotonic() - 1)
    assert expired.value.code == "FUNCTION_TIMEOUT" and len(commands) == 1


def test_rows_worker_only_receives_projected_data(tmp_path, monkeypatch):
    from tests.fixtures.rows_registration import ALLOCATION

    private = tmp_path / "private.txt"
    private.write_text("临时档案私有值", encoding="utf-8")
    package = tmp_path / "restricted.py"
    package.write_text(
        "import statistics\n"
        "def run(inputs):\n"
        "    if inputs['rows']:\n"
        "        return 'x' * 65537\n"
        "    try:\n"
        f"        open({str(private)!r}).close()\n"
        "    except PermissionError:\n"
        "        return statistics.median([1, 2, 3])\n"
        "    return 0\n",
        encoding="utf-8",
    )
    reg = replace(ALLOCATION, package=package, inputs={"rows": ALLOCATION.inputs["queue"]})
    reg = replace(reg, pinned_digest=measure_trusted_digest(reg))
    monkeypatch.setitem(REGISTRY, (reg.id, reg.version), reg)
    impl = resolve_trusted(
        {
            "trustedImplementation": {"id": reg.id, "digest": reg.pinned_digest},
            "implementationVersion": reg.version,
            "parameters": reg.parameters,
            "returns": reg.returns,
            "signatureVersion": reg.signature_version,
        }
    )
    packet = {"items": [], "fieldTypes": {"name": {"base": "string", "array": False}}}
    assert run_trusted(impl, {"rows": packet}, time.monotonic() + 2) == 2
    for length in (1, MAX_ROWS_INPUT_BYTES):
        packet["items"] = [{"primaryKey": 1, "properties": {"name": "a" * length}}]
        with pytest.raises(DomainError) as exc:
            run_trusted(impl, {"rows": packet}, time.monotonic() + 2)
        assert exc.value.code == "FUNCTION_BUDGET_EXCEEDED"
