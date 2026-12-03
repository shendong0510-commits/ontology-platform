"""验证HTTP 接口在临时档案中的行为。"""

import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

from server.kernel import DomainError, ProfileManager
from server.local.runtime import load_manager
from tests.fixtures.http_host import ROOT, error, success


def test_owner_cli_and_dev_profile_never_log_bootstrap(tmp_path: Path, static_launcher):
    root = tmp_path / "本机所有者 中文目录"
    env = {**os.environ, "PYTHONUTF8": "1"}
    env.pop("ONTOLOGY_BOOTSTRAP_TOKEN", None)
    command = [
        sys.executable,
        str(static_launcher / "dev.py"),
        "profiles",
        "create",
        "owner",
        "--data-root",
        str(root),
        "--allow-profile",
        "library",
    ]
    missing = subprocess.run(
        command,
        cwd=ROOT.parent,
        env=env,
        capture_output=True,
        encoding="utf-8",
        timeout=15,
    )
    assert missing.returncode == 1 and not (root / "owner").exists()
    secret = secrets.token_urlsafe(48)
    created = subprocess.run(
        command,
        cwd=ROOT.parent,
        env={**env, "ONTOLOGY_BOOTSTRAP_TOKEN": secret},
        capture_output=True,
        encoding="utf-8",
        timeout=15,
    )
    assert created.returncode == 0
    assert secret not in created.stdout + created.stderr
    manager = load_manager(root)
    assert manager.allowed_profiles == {"owner", "library"}
    with manager.open("owner").read() as db:
        assert secret not in "\n".join(db.iterdump())
    log_path = tmp_path / "dev-process.log"
    with log_path.open("wb") as log:
        process = subprocess.Popen(
            [
                sys.executable,
                str(static_launcher / "dev.py"),
                "--profile",
                "owner",
                "--data-root",
                str(root),
                "--port",
                "0",
            ],
            cwd=ROOT.parent,
            env=env,
            stdout=log,
            stderr=log,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    tokens = [secret]
    try:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            assert process.poll() is None, log_path.read_text(encoding="utf-8")
            match = re.search(
                r"Ontology Platform · http://127\.0\.0\.1:(\d+)",
                log_path.read_text(encoding="utf-8"),
            )
            if match:
                break
            time.sleep(0.05)
        else:
            pytest.fail("dev.py did not report its owned port")
        port = int(match.group(1))
        with httpx.Client(
            base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=1
        ) as client:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                assert process.poll() is None
                try:
                    if client.get("/api/health").status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                time.sleep(0.05)
            else:
                pytest.fail("dev.py did not become ready")
            grants = success(
                client.post(
                    "/api/v1/bootstrap/exchange",
                    headers={"Authorization": "Bearer " + secret},
                    json={"profileId": "owner"},
                )
            )
            tokens.extend(grant["token"] for grant in grants.values())
            error(
                client.post("/api/v1/profiles", json={"profileId": "library"}), 401, "TOKEN_INVALID"
            )
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=10)
    log_text = log_path.read_text(encoding="utf-8")
    assert all(token not in log_text for token in tokens)
    assert "Traceback" not in log_text


def test_owner_bootstrap_input_checked_before_creating_any_files(tmp_path: Path):
    manager = ProfileManager(tmp_path / "invalid", {"owner"})
    with pytest.raises(DomainError) as caught:
        manager.create_profile("owner", bootstrap_secret="not-safe")
    assert caught.value.code == "TOKEN_DELIVERY_INVALID"
    assert not manager.root.exists()
