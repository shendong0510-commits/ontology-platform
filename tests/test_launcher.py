import json
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path
from tempfile import gettempdir

import httpx
import pytest
from fastapi.testclient import TestClient

import dev
from server.app import create_app
from server.kernel.functions import trusted_discovery
from server.local.ports import resolve_ports
from server.local.processes import ROOT
from server.local.workspace import prepare_workspace


@pytest.fixture
def launcher_ports(monkeypatch):
    # Vite 的代理和端口预检必须使用固定端口对。同一组启动器试验互斥。
    monkeypatch.setenv("ONTOLOGY_PORT_OFFSET", os.environ.get("ONTOLOGY_PORT_OFFSET", "600"))
    ports = resolve_ports()
    if {ports.backend, ports.vite} & {8015, 8025, 8035}:
        monkeypatch.setenv("ONTOLOGY_PORT_OFFSET", "600")
        ports = resolve_ports()
    lock_path = Path(gettempdir()) / f"ontology-launcher-{ports.backend}-{ports.vite}.lock"
    with lock_path.open("a+b") as lock:
        if os.name == "nt":
            import msvcrt

            deadline = time.monotonic() + 120
            while True:
                lock.seek(0)
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.1)
        else:
            import fcntl

            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield ports


def owned_listener(port: int) -> socket.socket:
    sock = socket.socket()
    if os.name == "nt":
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        sock.bind(("127.0.0.1", port))
        sock.listen()
    except OSError:
        sock.close()
        pytest.fail(f"测试端口 {port} 被其他服务占用，未停止该服务")
    return sock


def wait_health(process: subprocess.Popen[str], url: str) -> None:
    deadline = time.monotonic() + 30
    with httpx.Client(trust_env=False, timeout=0.5) as client:
        while time.monotonic() < deadline:
            assert process.poll() is None, "启动器提前退出"
            try:
                response = client.get(url)
                if response.status_code == 200:
                    return
            except httpx.TransportError:
                pass
            time.sleep(0.05)
    pytest.fail("启动器未在 30 秒内就绪")


def assert_port_released(port: int) -> None:
    deadline = time.monotonic() + 10
    while True:
        try:
            sock = dev.bind_backend(port)
            sock.close()
            return
        except RuntimeError:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.05)


@pytest.mark.parametrize("dev_mode", [False, True])
def test_8015_conflict_does_not_take_over_listener(
    dev_mode: bool, launcher_ports, static_launcher, tmp_path
) -> None:
    ports = launcher_ports
    blocker = owned_listener(ports.backend)
    try:
        result = subprocess.run(
            [
                sys.executable,
                "-B",
                str(static_launcher / "dev.py"),
                "--data-root",
                str(tmp_path),
                *(["--dev"] if dev_mode else []),
            ],
            cwd=ROOT.parent,
            capture_output=True,
            encoding="utf-8",
            timeout=35,
            env={**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
        )
        assert result.returncode == 1
        assert str(ports.backend) in result.stderr and "绑定失败" in result.stderr
        assert blocker.getsockname()[1] == ports.backend
        assert_port_released(ports.vite)
    finally:
        blocker.close()


def test_5185_conflict_closes_backend_and_owned_children(
    tmp_path, launcher_ports, static_launcher
) -> None:
    ports = launcher_ports
    blocker = owned_listener(ports.vite)
    try:
        result = subprocess.run(
            [
                sys.executable,
                "-B",
                str(static_launcher / "dev.py"),
                "--dev",
                "--data-root",
                str(tmp_path),
            ],
            cwd=ROOT,
            capture_output=True,
            encoding="utf-8",
            timeout=35,
            env={**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
        )
        assert result.returncode == 1
        assert str(ports.vite) in result.stdout + result.stderr
        assert "Vite 启动失败" in result.stderr
        assert blocker.getsockname()[1] == ports.vite
        assert_port_released(ports.backend)
    finally:
        blocker.close()


@pytest.mark.parametrize("dev_mode", [False, True])
def test_foreign_cwd_startup_and_abrupt_parent_cleanup(
    dev_mode: bool, tmp_path, launcher_ports, static_launcher
) -> None:
    ports = launcher_ports
    process = subprocess.Popen(
        [
            sys.executable,
            "-B",
            str(static_launcher / "dev.py"),
            "--data-root",
            str(tmp_path),
            *(["--dev"] if dev_mode else []),
        ],
        cwd=ROOT.parent,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.STDOUT,
        text=True,
        env={**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
    )
    try:
        wait_health(process, f"http://127.0.0.1:{ports.backend}/api/health")
        if dev_mode:
            origin = f"http://127.0.0.1:{ports.vite}"
            wait_health(process, origin + "/api/health")
            with httpx.Client(trust_env=False) as client:
                session = client.post(
                    origin + "/api/local/session", headers={"Origin": origin}, json={}
                )
                assert session.status_code == 200
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=15)
    assert_port_released(ports.backend)
    assert_port_released(ports.vite)


def test_backend_failure_after_vite_ready_cleans_child_tree(
    monkeypatch, tmp_path, launcher_ports, static_launcher
) -> None:
    ports = launcher_ports

    def fail(self, sockets):
        raise RuntimeError("controlled backend failure")

    monkeypatch.setattr(dev, "ROOT", static_launcher)
    monkeypatch.setattr(dev.uvicorn.Server, "run", fail)
    assert dev.run(dev_mode=True, data_root=tmp_path) == 1
    assert_port_released(ports.backend)
    assert_port_released(ports.vite)


def test_missing_local_venv_has_setup_hint(tmp_path) -> None:
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    shutil.copyfile(ROOT / "dev.py", tmp_path / "dev.py")
    shutil.copyfile(ROOT / "scripts/ports.mjs", scripts / "ports.mjs")
    for command in ([sys.executable, "dev.py"], ["node", "scripts/ports.mjs"]):
        result = subprocess.run(
            command,
            cwd=tmp_path,
            capture_output=True,
            encoding="utf-8",
            env={**os.environ, "PYTHONUTF8": "0"},
            timeout=15,
        )
        assert result.returncode != 0
        assert "缺少项目虚拟环境 .venv" in result.stderr
        assert "ENOENT" not in result.stderr


def test_content_configuration_is_per_app_and_explicit_paths_win(monkeypatch, tmp_path) -> None:
    config = tmp_path / "content.json"
    config.write_text(json.dumps(["configured-missing"]), encoding="utf-8")
    monkeypatch.setattr(trusted_discovery, "ROOT", tmp_path)
    monkeypatch.setattr(trusted_discovery, "CONTENT_CONFIG", config)
    trusted_discovery._configured_content.cache_clear()
    try:
        malformed = tmp_path / "malformed"
        malformed.mkdir()
        (malformed / "content.yaml").write_text("name: []\n", encoding="utf-8")
        manager = prepare_workspace(tmp_path / "profiles", "workspace", set())
        ports = resolve_ports()
        origin = ports.backend_url

        def make_client(content=None):
            return TestClient(
                create_app(
                    manager,
                    local_profiles=("workspace",),
                    local_ports=(ports.backend,),
                    content=content,
                ),
                base_url=origin,
                client=("127.0.0.1", 42001),
            )

        def catalog(client):
            session = client.post("/api/local/session", headers={"Origin": origin}, json={})
            token = session.json()["data"]["grants"]["operator"]["token"]
            response = client.get(
                "/api/v1/profiles/workspace/functions/trusted-implementations",
                headers={"Authorization": "Bearer " + token},
            )
            assert response.status_code == 200
            return response.json()["data"]

        with make_client() as configured, make_client([malformed]) as explicit:
            assert catalog(configured)["rejected"] == [
                {
                    "id": str(tmp_path / "configured-missing"),
                    "implementationVersion": None,
                    "reason": "内容目录不存在",
                }
            ]
            assert "content.yaml" in catalog(explicit)["rejected"][0]["reason"]
            assert catalog(configured)["rejected"][0]["reason"] == "内容目录不存在"
        with make_client([]) as empty:
            assert catalog(empty) == {"items": [], "total": 0, "rejected": []}
    finally:
        trusted_discovery._configured_content.cache_clear()


def test_content_duplicates_and_redirects_are_rejected(tmp_path) -> None:
    roots = [tmp_path / "first", tmp_path / "second"]
    for root in roots:
        (root / "ontology").mkdir(parents=True)
        (root / "content.yaml").write_text(
            "name: samples\ndisplayName: 示例\nontology: ontology\n",
            encoding="utf-8",
        )
    link = tmp_path / "linked"
    if os.name == "nt":
        subprocess.run(
            [
                "node",
                "-e",
                "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')",
                str(roots[0]),
                str(link),
            ],
            check=True,
            timeout=15,
        )
    else:
        link.symlink_to(roots[0], target_is_directory=True)
    try:
        available, rejected = trusted_discovery.discover([*roots, "//server/share/package", link])
        assert not available
        assert len(rejected) == 4
        assert sum("登记名重复" in item["reason"] for item in rejected) == 2
        assert sum("不接受网络路径" in item["reason"] for item in rejected) == 1
        assert sum("符号链接或目录联接" in item["reason"] for item in rejected) == 1
    finally:
        if os.name == "nt":
            link.rmdir()
        else:
            link.unlink()
