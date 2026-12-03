"""验证HTTP 接口在临时档案中的行为。"""

import subprocess
from dataclasses import replace
from textwrap import dedent

from server.kernel.functions.trusted_registry import (
    REGISTRY,
    get_trusted_digest,
    list_trusted,
    measure_trusted_digest,
)
from tests.fixtures.bindings import library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.trusted import BRANCH_BUNDLES
from tests.rest.in_process import profile_host


def test_trusted_runtime_and_approval_bind_local_package(tmp_path, monkeypatch):
    package = tmp_path / "probe.py"
    package.write_text(
        dedent("""
            import os
            import time

            def run(inputs):
                mode = inputs["mode"]
                if mode == "slow":
                    time.sleep(30)
                if mode == "badType":
                    return "one"
                if mode == "large":
                    return "x" * 65537
                if mode == "fail":
                    print("private-fixture-detail")
                    raise RuntimeError("private-fixture-detail")
                return int("FUNCTION_TEST_SECRET" in os.environ)
        """),
        encoding="utf-8",
    )
    reg = replace(
        BRANCH_BUNDLES,
        id="local.test-probe",
        package=package,
        parameters=[
            *BRANCH_BUNDLES.parameters,
            {"apiName": "mode", "required": True, "dataType": {"base": "string", "array": False}},
        ],
        inputs={"mode": {"op": "parameter", "name": "mode"}},
    )
    monkeypatch.setenv("FUNCTION_TEST_SECRET", "test-process-only")
    digest = measure_trusted_digest(reg)
    reg = replace(reg, pinned_digest=digest)
    monkeypatch.setitem(REGISTRY, (reg.id, reg.version), reg)
    with monkeypatch.context() as patch:
        patch.setitem(REGISTRY, (reg.id, reg.version), replace(reg, pinned_digest="0" * 64))
        assert get_trusted_digest(reg.id, reg.version) is None
        assert reg.id not in {row["id"] for row in list_trusted()}
    doc = {
        **common("functionSignature", "RuntimeProbe"),
        "parameters": reg.parameters,
        "returns": reg.returns,
        "signatureVersion": reg.signature_version,
        "implementationState": "trusted",
        "implementationVersion": reg.version,
        "trustedImplementation": {"id": reg.id, "digest": digest},
    }
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        definitions, bindings = library_bindings()
        profile.publish(draft([*definitions, *bindings, doc]))
        ref = {"objectType": "LibraryBranch", "primaryKey": "BR-A"}

        def call(mode, **extra):
            return profile.req(
                "POST",
                "/functions/RuntimeProbe/run",
                json={
                    "implementationVersion": "1.0.0",
                    "parameters": {"branch": ref, "mode": mode},
                    **extra,
                },
            )

        result = success(call("checkEnvironment"))
        assert result["result"] == 0
        assert result["inputs"]["parameters"] == {"branch": ref, "mode": "checkEnvironment"}
        for mode, code in [
            (False, "FUNCTION_TYPE_MISMATCH"),
            ("badType", "FUNCTION_TYPE_MISMATCH"),
            ("large", "FUNCTION_BUDGET_EXCEEDED"),
            ("fail", "FUNCTION_EXECUTION_FAILED"),
        ]:
            response = call(mode)
            error(response, 422, code)
            assert "private-fixture-detail" not in response.text
        assert call("noop", code="return 42").status_code == 422
        children = []
        popen = subprocess.Popen

        def record_process(*args, **kwargs):
            proc = popen(*args, **kwargs)
            children.append(proc)
            return proc

        with monkeypatch.context() as patch:
            patch.setattr(subprocess, "Popen", record_process)
            error(call("slow"), 408, "FUNCTION_TIMEOUT")
            assert len(children) == 1 and children[0].poll() is not None

        draft_body = {
            "base_version": 1,
            "summary": "补充函数说明",
            "operations": [replace_op({**doc, "description": "更新说明"})],
        }
        cs = success(profile.req("POST", "/changesets", json=draft_body), 201)
        proposal, validation = profile.approve(cs)
        copy = host.archive("copy")
        load_assets(host.manager.open(copy.name))
        payload = {"base_version": 0, "yaml": success(profile.req("GET", "/exports"))["yaml"]}
        preview = success(copy.req("POST", "/imports/preview", json=payload))
        assert preview["validation"]["valid"]
        projected = next(d for d in preview["validation"]["candidate"] if d["rid"] == doc["rid"])
        assert projected["trustedImplementation"]["inputs"] == reg.inputs
        with package.open("a", encoding="utf-8") as source:
            source.write("\n# new developer build\n")
        assert measure_trusted_digest(reg) != digest
        assert get_trusted_digest(reg.id, reg.version) is None
        error(
            copy.req("POST", "/imports", json={**payload, "previewHash": preview["previewHash"]}),
            409,
            "IMPORT_PREVIEW_STALE",
        )
        error(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 1, "digest": validation["digest"]},
            ),
            409,
            "APPROVAL_STALE",
        )
        error(call("checkEnvironment"), 409, "FUNCTION_IMPLEMENTATION_CHANGED")
