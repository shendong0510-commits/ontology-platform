"""管理测试专用的 HTTP 服务、档案和响应断言。"""

import json
import os
import socket
import subprocess
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx

from server.kernel import ProfileManager

ROOT = Path(__file__).resolve().parents[2]


def success(response: httpx.Response, status: int = 200) -> Any:
    assert response.status_code == status, response.text[:1600]
    payload = response.json()
    assert set(payload) == {"data", "readContext", "warnings", "requestId"}
    assert payload["requestId"] == response.headers["x-request-id"]
    assert "no-store" in response.headers["cache-control"]
    return payload["data"]


def error(response: httpx.Response, status: int, code: str) -> dict[str, Any]:
    assert response.status_code == status, response.text[:1600]
    payload = response.json()
    assert payload["error"]["code"] == code, payload
    assert payload["requestId"] == response.headers["x-request-id"]
    assert "Traceback" not in response.text
    return payload["error"]


@dataclass
class Profile:
    host: "LiveServer"
    name: str
    operator: str = field(repr=False)
    reviewer: str = field(repr=False)

    def req(self, method: str, suffix: str, *, role: str = "operator", **kwargs) -> httpx.Response:
        return self.host.req(
            method,
            "/api/v1/profiles/" + self.name + suffix,
            token=getattr(self, role),
            **kwargs,
        )

    def approve(
        self, cs: dict[str, Any], *, comment: str = ""
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        base = cs["base_version"]
        report = success(
            self.req(
                "POST",
                f"/changesets/{cs['id']}/validate",
                json={
                    "base_version": base,
                    "revision": cs["revision"],
                },
            )
        )
        assert report["valid"]
        proposal = success(
            self.req(
                "POST",
                f"/changesets/{cs['id']}/submit",
                json={
                    "base_version": base,
                    "revision": cs["revision"],
                    "digest": report["digest"],
                },
            ),
            201,
        )
        success(
            self.req(
                "POST",
                f"/proposals/{proposal['id']}/reviews",
                role="reviewer",
                json={
                    "base_version": base,
                    "decision": "approve",
                    "comment": comment,
                    "digest": report["digest"],
                    "acknowledgedWarnings": [
                        r["id"]
                        for r in report["ledger"]
                        if r["severity"] == "Warning" and r["status"] == "failed"
                    ],
                    "actorId": "forged",
                    "reviewerId": "forged",
                    "source": "llm",
                },
            )
        )
        return proposal, report

    def publish(self, body: dict[str, Any]) -> dict[str, Any]:
        cs = success(self.req("POST", "/changesets", json=body), 201)
        proposal, report = self.approve(cs)
        return success(
            self.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": cs["base_version"], "digest": report["digest"]},
            )
        )


@dataclass
class LiveServer:
    root: Path
    clock_file: Path
    log_file: Path
    port: int
    manager: ProfileManager
    owner_secret: str = field(repr=False)
    process: subprocess.Popen | None = field(default=None, repr=False)
    client: httpx.Client | None = field(default=None, repr=False)
    secrets: list[str] = field(default_factory=list, repr=False)
    owner: Profile | None = field(default=None, repr=False)

    def clock(self) -> datetime:
        return datetime.fromisoformat(self.clock_file.read_text(encoding="utf-8"))

    def advance(self, seconds: int) -> None:
        self.clock_file.write_text(
            (self.clock() + timedelta(seconds=seconds)).isoformat(), encoding="utf-8"
        )

    def start(self) -> None:
        self.start_owned("tests/rest/live_server.py")

    def start_owned(self, script: str) -> None:
        directory = self.root.parent
        stop = directory / "stop-owned-service"
        ready = directory / "service-ready.json"
        stop.unlink(missing_ok=True)
        ready.unlink(missing_ok=True)
        startup_id = uuid4().hex
        with self.log_file.open("ab") as log:
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-B",
                    str(ROOT / script),
                    "--root",
                    str(self.root),
                    "--clock",
                    str(self.clock_file),
                    "--startup-id",
                    startup_id,
                ],
                cwd=ROOT,
                env={**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
                stdout=log,
                stderr=log,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        self.process = process
        try:
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    raise AssertionError(f"测试服务在就绪前退出，见 {self.log_file}")
                if ready.is_file():
                    owner = json.loads(ready.read_text(encoding="utf-8"))
                    if owner["startupId"] == startup_id:
                        self.port = owner["port"]
                        self.client = httpx.Client(
                            base_url=f"http://127.0.0.1:{self.port}",
                            # CI 上几组测试并行，和测试服务争用 CPU 和磁盘，读响应多等一会。
                            timeout=httpx.Timeout(15, read=60),
                            trust_env=False,
                        )
                        return
                time.sleep(0.05)
            raise AssertionError(f"测试服务在规定时间内未就绪，见 {self.log_file}")
        except BaseException:
            stop.touch()
            if process.poll() is None:
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.terminate()
                    process.wait(timeout=10)
            self.process = None
            raise

    def stop(self) -> None:
        self.stop_owned()

    def stop_owned(self, *, sentinel: bool = False) -> None:
        if self.client is not None:
            self.client.close()
            self.client = None
        if self.process is None:
            return
        process = self.process
        (self.root.parent / "stop-owned-service").touch()
        try:
            code = process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait(timeout=10)
            raise AssertionError(f"测试服务未正常停止，见 {self.log_file}") from None
        finally:
            self.process = None
        assert code == 0
        if sentinel:
            path = self.root.parent / "outbound-sentinel.json"
            assert json.loads(path.read_text(encoding="utf-8")) == {
                "externalAttempts": 0,
                "gracefulExit": True,
            }
            with socket.socket() as available:
                if os.name == "nt":
                    available.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                available.bind(("127.0.0.1", self.port))

    def req(self, method: str, path: str, *, token: str | None = None, **kwargs) -> httpx.Response:
        headers = dict(kwargs.pop("headers", {}))
        if token is not None:
            headers["Authorization"] = "Bearer " + token
            self.secrets.append(token)
        assert self.client is not None
        response = self.client.request(method, path, headers=headers, **kwargs)
        content_type = response.headers.get("content-type", "")
        if response.content and content_type.startswith("application/json"):
            self.remember(response.json())
        return response

    def remember(self, value: Any) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                if key in {"token", "bootstrapToken"} and isinstance(item, str):
                    self.secrets.append(item)
                else:
                    self.remember(item)
        elif isinstance(value, list):
            for item in value:
                self.remember(item)

    def exchange(self, name: str, bootstrap: str) -> Profile:
        grants = success(
            self.req(
                "POST", "/api/v1/bootstrap/exchange", token=bootstrap, json={"profileId": name}
            )
        )
        return Profile(self, name, grants["operator"]["token"], grants["reviewer"]["token"])

    def archive(self, name: str = "library") -> Profile:
        assert self.owner is not None
        created = success(
            self.req(
                "POST",
                "/api/v1/profiles",
                token=self.owner.operator,
                headers={"X-Profile-Id": "owner"},
                json={"profileId": name},
            ),
            201,
        )
        return self.exchange(name, created["bootstrapToken"])

    def assert_no_secrets(self) -> None:
        log = self.log_file.read_text(encoding="utf-8", errors="replace")
        assert "operation=" in log
        assert "Traceback" not in log
        for secret in set(self.secrets + [self.owner_secret]):
            assert secret not in log, "credential leaked to actual process log"
