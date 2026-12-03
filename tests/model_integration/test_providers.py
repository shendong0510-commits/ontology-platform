"""验证建模任务在临时档案中的行为。"""

import json
import secrets
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from server.assist.contracts import MAX_OUTPUT_BYTES, output_schema
from tests.fixtures.http_host import error, success

from .test_jobs import await_job, job_body, start_job


class OwnedFakeServer(ThreadingHTTPServer):
    allow_reuse_address = False

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


@pytest.fixture
def fake_provider():
    state = {"mode": "valid", "requests": 0, "headersOk": False, "schemaOk": False, "secret": ""}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            state["requests"] += 1
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state["headersOk"] = self.headers.get("Authorization") == "Bearer " + state["secret"]
            state["schemaOk"] = request["outputSchema"] == output_schema()
            assert request["purpose"] == "test" and request["adapterVersion"] == "http-json-v1"
            if state["mode"] == "slow":
                time.sleep(1.5)
            status = (
                502 if state["mode"] == "error" else 302 if state["mode"] == "redirect" else 200
            )
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            if state["mode"] == "compressed":
                self.send_header("Content-Encoding", "gzip")
            if status == 302:
                self.send_header("Location", "https://must-never-be-contacted.invalid/")
            self.end_headers()
            payload = {"adapterVersion": "http-json-v1", "status": "ok"}
            if state["mode"] in {"extra", "error"}:
                payload["echoedAuthorization"] = state["secret"]
            data = (
                b"x" * (MAX_OUTPUT_BYTES + 1)
                if state["mode"] == "large"
                else json.dumps(payload).encode()
            )
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    server = OwnedFakeServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
    )
    thread.start()
    state["url"] = f"http://127.0.0.1:{server.server_port}/protocol"
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)
        assert not thread.is_alive()


def config(url="https://example.invalid/model", **changes):
    return {
        "id": "generic",
        "kind": "httpJson",
        "base_url": url,
        "model": "unverified-model",
        "api_key_env": "MODEL_S5B_TEST_KEY",
        "parameters": {"temperature": 0.2, "max_output_tokens": 1000},
        "adapterVersion": "http-json-v1",
        **changes,
    }


def test_fake_provider_refuses_occupied_local_port():
    with socket.socket() as occupied:
        occupied.bind(("127.0.0.1", 0))
        occupied.listen()
        with pytest.raises(OSError):
            OwnedFakeServer(occupied.getsockname(), BaseHTTPRequestHandler)


def test_model_providers_masked_protocol_and_explicit_network(
    model_live, fake_provider, monkeypatch
):
    live = model_live
    profile = live.archive()
    secret = "test-only-" + secrets.token_hex(24)
    fake_provider["secret"] = secret
    live.secrets.append(secret)
    live.stop()
    monkeypatch.setenv("MODEL_S5B_TEST_KEY", secret)
    # Ambient proxies must not become a route around loopback-only verification.
    monkeypatch.setenv("HTTP_PROXY", "http://must-never-be-contacted.invalid/")
    live.start()
    listing = success(profile.req("GET", "/model-providers"))
    assert listing["total"] == 1 and listing["items"][0]["kind"] == "mock"
    assert listing["items"][0]["secretStatus"] == "not-used"
    mock = success(profile.req("POST", "/model-providers/mock/test", json={}))
    assert mock["networkUsed"] is False and "固定样例" in mock["notice"]
    assert not (live.root.parent / "secret-reads.json").exists()
    data = config(fake_provider["url"])
    put = profile.req("PUT", "/model-providers/generic", json=data)
    saved = success(put)
    assert saved["api_key_env"] == "***" and saved["secretStatus"] == "configured"
    assert saved["timeoutSeconds"] == 60 and saved["generationEnabled"] is False
    assert fake_provider["requests"] == 0
    get = profile.req("GET", "/model-providers/generic")
    assert success(get) == saved
    error(
        profile.req("POST", "/model-providers/generic/test", json={}),
        409,
        "MODEL_NETWORK_CONFIRMATION_REQUIRED",
    )
    assert fake_provider["requests"] == 0
    passed = success(
        profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True})
    )
    assert passed["networkUsed"] and fake_provider["requests"] == 1
    assert fake_provider["headersOk"] and fake_provider["schemaOk"]
    assert "未核实" in passed["notice"]
    no_generation = await_job(profile, start_job(profile, job_body(provider="generic"))["id"])
    assert (
        no_generation["state"] == "failed"
        and no_generation["error"]["code"] == "PROVIDER_GENERATION_DISABLED"
    )
    assert fake_provider["requests"] == 1
    failures = []
    for mode, status, code in (
        ("extra", 502, "MODEL_PROVIDER_PROTOCOL"),
        ("error", 502, "MODEL_PROVIDER_UNAVAILABLE"),
        ("redirect", 502, "MODEL_PROVIDER_UNAVAILABLE"),
        ("large", 502, "MODEL_OUTPUT_LIMIT"),
        ("compressed", 502, "MODEL_PROVIDER_PROTOCOL"),
    ):
        fake_provider["mode"] = mode
        response = profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True})
        error(response, status, code)
        assert secret not in response.text
        failures.append({"mode": mode, "error": code})
    fake_provider["mode"] = "slow"
    success(profile.req("PUT", "/model-providers/generic", json={**data, "timeoutSeconds": 1}))
    error(
        profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True}),
        504,
        "MODEL_PROVIDER_TIMEOUT",
    )
    exported = profile.req("GET", "/exports")
    success(exported)
    for response in (
        put,
        get,
        exported,
        profile.req("GET", "/model-providers"),
        profile.req("GET", "/history"),
    ):
        assert secret not in response.text and "MODEL_S5B_TEST_KEY" not in response.text
    with live.manager.open(profile.name).read() as db:
        dump = "\n".join(db.iterdump())
        assert secret not in dump and "Authorization" not in dump
        assert "MODEL_S5B_TEST_KEY" in dump
    live.stop()
    assert secret not in live.log_file.read_text(encoding="utf-8")
    live.start()
    assert success(profile.req("GET", "/model-providers/generic"))["timeoutSeconds"] == 1


def test_model_provider_invalid_config_and_local_secret_references(model_live, fake_provider):
    live = model_live
    profile = live.archive()
    invalid = [
        {"timeoutSeconds": 181},
        {"timeoutSeconds": 0},
        {"timeoutSeconds": True},
        {"parameters": {"arbitraryHeaders": {"Authorization": "forbidden"}}},
        {"parameters": {"temperature": 4}},
        {"parameters": {"max_output_tokens": "100"}},
        {"api_key": "must-not-store"},
        {"local_secret_ref": "secret.json#key"},
        {"base_url": "http://public.invalid/path"},
        {"base_url": "https://user:secret@host.invalid/"},
        {"base_url": "https://host.invalid/?key=secret"},
        {"base_url": "file:///secret"},
        {"adapterVersion": "vendor-compatible"},
        {"id": "different"},
    ]
    for changes in invalid:
        error(
            profile.req("PUT", "/model-providers/generic", json=config(**changes)),
            422,
            "SCHEMA_INVALID",
        )
    assert fake_provider["requests"] == 0
    error(
        profile.req(
            "PUT",
            "/model-providers/mock",
            json={"id": "mock", "kind": "mock", "model": "fixed", "adapterVersion": "mock-v1"},
        ),
        409,
        "MODEL_PROVIDER_BUILTIN",
    )
    missing = config(fake_provider["url"], api_key_env="MODEL_S5B_DELIBERATELY_ABSENT")
    success(profile.req("PUT", "/model-providers/generic", json=missing))
    error(
        profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True}),
        409,
        "MODEL_SECRET_UNAVAILABLE",
    )
    assert fake_provider["requests"] == 0
    local = config(fake_provider["url"])
    del local["api_key_env"]
    local["local_secret_ref"] = "credentials.json#key"
    saved = success(profile.req("PUT", "/model-providers/generic", json=local))
    assert saved["local_secret_ref"] == "***" and saved["api_key_env"] is None
    error(
        profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True}),
        409,
        "MODEL_SECRET_UNAVAILABLE",
    )
    for reference in ("../outside.json#key", "C:/outside.json#key", "a.json#key/../../bad"):
        error(
            profile.req(
                "PUT", "/model-providers/generic", json={**local, "local_secret_ref": reference}
            ),
            422,
            "SCHEMA_INVALID",
        )
    directory = live.manager.open(profile.name).directory / "secrets"
    directory.mkdir()
    secret = "test-file-only-" + secrets.token_hex(20)
    live.secrets.append(secret)
    (directory / "credentials.json").write_text(json.dumps({"key": secret}))
    fake_provider["secret"] = secret
    success(profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True}))
    assert fake_provider["headersOk"] and fake_provider["requests"] == 1
    (directory / "credentials.json").write_text(json.dumps({"key": "ｆｕｌｌｗｉｄｔｈ"}))
    error(
        profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True}),
        409,
        "MODEL_SECRET_UNAVAILABLE",
    )
    (directory / "credentials.json").write_text('{"key":"first","key":"second"}')
    error(
        profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True}),
        409,
        "MODEL_SECRET_UNAVAILABLE",
    )
    (directory / "credentials.json").write_text("[" * 1500 + "0" + "]" * 1500)
    error(
        profile.req("POST", "/model-providers/generic/test", json={"allowNetwork": True}),
        409,
        "MODEL_SECRET_UNAVAILABLE",
    )
    assert fake_provider["requests"] == 1
    with live.manager.open(profile.name).read() as db:
        assert secret not in "\n".join(db.iterdump())
    error(
        profile.req("GET", "/model-providers/generic", role="reviewer"), 403, "OPERATION_FORBIDDEN"
    )
