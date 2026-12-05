"""真实 HTTP 鉴权、会话与消费令牌。模型替身只替换耗时的 Node 调用。"""

import asyncio
import json
import shutil
from uuid import uuid4

import httpx
import pytest

from server.agent import sessions, worker
from server.app import create_app
from server.kernel import AuthContext, DomainError, OntologyService
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, object_doc


@pytest.fixture
def chat_profile(live, monkeypatch, tmp_path):
    profile = live.archive()
    obj = object_doc("Shipment")
    scope = consumer_scope([obj])
    profile.publish(draft([obj, scope]))
    service = OntologyService(live.manager.open(profile.name))
    calls = []
    monkeypatch.delenv("ONTOLOGY_AGENT_SCOPE", raising=False)
    monkeypatch.setenv("ONTOLOGY_AGENT_MODEL", "fake/fixture.mjs")
    monkeypatch.setenv("ONTOLOGY_AGENT_KEY_FILE", str(tmp_path / "agent.key"))
    monkeypatch.delenv("ONTOLOGY_AGENT_RUNS_DIR", raising=False)

    async def fake(
        origin, name, token, payload, disconnected, *, selection, on_progress=None, on_started=None
    ):
        if on_started is not None:
            on_started()
        principal = service.authorize(AuthContext(token), "instances:read")
        assert principal.role == "consumer" and name == profile.name
        assert set(principal.operations) <= {"metadata:read", "instances:read", "functions:run"}
        assert origin == "http://127.0.0.1:8015"
        calls.append((principal.token_id, payload))
        with service.store.read() as db:
            from server.kernel.storage.profile_store import head_version

            version = head_version(db)
        return {
            "modelId": selection.model_id,
            "reasoningEffort": payload.get("reasoningEffort"),
            "version": version,
            "scopeFingerprint": principal.scope_fingerprint,
            "reply": {
                "outcome": "verified",
                "message": "核实了 1 条记录 [c3/0]。",
                "evidence": [
                    {
                        "ref": "c3/0",
                        "title": "测试回执",
                        "record": "S1",
                        "sources": [{"system": "WMS", "recordId": "R1"}],
                    }
                ],
                "asOf": payload["asOf"],
                "timeZone": payload["timeZone"],
            },
            "memory": {"verified": payload["question"]},
        }

    monkeypatch.setattr(sessions, "run_worker", fake)
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(live.manager)),
        base_url="http://127.0.0.1:8015",
    )

    async def send(data, key=None, token=None):
        return await client.post(
            f"/api/v1/profiles/{profile.name}/agent/chat",
            json=data,
            headers={
                "Authorization": "Bearer " + (token or profile.operator),
                "Idempotency-Key": key or str(uuid4()),
                "Host": "unused.invalid",
            },
        )

    return profile, service, scope, calls, fake, send, client


@pytest.mark.asyncio
async def test_chat_pins_time_reuses_memory_and_rechecks_identity(chat_profile):
    profile, service, scope, calls, _, send, client = chat_profile
    async with client:
        first_body = {"question": "哪一批？"}
        first = await send(first_body, "origin")
        assert first.status_code == 200, first.text
        answer = first.json()["data"]
        identity = answer["conversationId"]
        assert answer["outcome"] == "verified" and answer["timeZone"] == "Asia/Shanghai"
        assert answer["receiptId"] == first.json()["requestId"]
        assert (
            first.json()["requestId"] and first.json()["readContext"]["profileId"] == profile.name
        )
        replay = (await send(first_body, "origin")).json()
        assert replay["data"] == answer and replay["requestId"] != answer["receiptId"]
        assert len(calls) == 1
        assert (await send({"question": "其他问题"}, "origin")).status_code == 409
        follow = {"conversationId": identity, "question": "后来呢？"}
        assert (await send(follow)).json()["data"]["asOf"] == answer["asOf"]
        assert calls[-1][1]["memory"] == {"verified": "哪一批？"}
        assert (await send({**follow, "asOf": "2026-12-02T09:45:00+08:00"})).status_code == 200
        assert calls[-1][1]["memory"] is None
        assert calls[-1][1]["asOf"] == "2026-12-02T01:45:00.000Z"
        assert (await send({**follow, "asOf": "2026-12-02T09:45:00"})).status_code == 422
        assert (await send(follow, token=profile.reviewer)).status_code == 403
        grant = service.issue_token(
            AuthContext(profile.operator),
            role="consumer",
            operations=set(scope["operations"]),
            scope_rid=scope["rid"],
        )
        assert (await send(follow, token=grant.secret)).status_code == 404
        assert (await send(first_body, token=grant.secret)).status_code == 200
        assert calls[-1][0] == grant.id
        with service.store.read() as db:
            for issued, _ in calls[:-1]:
                assert db.execute("SELECT revoked_at FROM tokens WHERE id=?", (issued,)).fetchone()[
                    0
                ]
        service.revoke_token(AuthContext(profile.operator), grant.id)
        assert (await send(first_body, token=grant.secret)).status_code == 401


@pytest.mark.asyncio
async def test_overlapping_questions_and_cancellation_do_not_advance_memory(
    chat_profile, monkeypatch
):
    _, _, _, calls, fake, send, client = chat_profile
    reached, release = asyncio.Event(), asyncio.Event()
    async with client:
        first = (await send({"question": "第一问"})).json()["data"]
        follow = {"question": "追问", "conversationId": first["conversationId"]}

        async def blocked(*args, **kwargs):
            reached.set()
            await release.wait()
            raise DomainError("AGENT_CANCELLED", "已停止", 409)

        monkeypatch.setattr(sessions, "run_worker", blocked)
        running = asyncio.create_task(send(follow, "pending"))
        await asyncio.wait_for(reached.wait(), timeout=5)
        try:
            assert (await send(follow, "pending")).status_code == 409
            assert (await send({**follow, "question": "另一问"})).status_code == 409
        finally:
            release.set()
        assert (await running).json()["error"]["code"] == "AGENT_CANCELLED"
        monkeypatch.setattr(sessions, "run_worker", fake)
        assert (await send(follow, "pending")).status_code == 200
        assert calls[-1][1]["memory"] == {"verified": "第一问"}


@pytest.mark.asyncio
@pytest.mark.skipif(not shutil.which("node"), reason="需要 Node.js")
async def test_late_evidence_returns_a_safe_service_error(tmp_path, monkeypatch):
    entry = tmp_path / "late.mjs"
    entry.write_text(
        'process.stdout.write(JSON.stringify({error: "AGENT_KNOWLEDGE_TIME_VIOLATION"}))',
        encoding="utf-8",
    )
    monkeypatch.setenv("ONTOLOGY_AGENT_ENTRY", str(entry))

    async def connected():
        return False

    with pytest.raises(DomainError) as err:
        await worker.run_worker(
            "http://127.0.0.1",
            "test",
            "test",
            {},
            connected,
            selection=worker.Selection("ref", "faux-1", "test", "test", "fake/fixture", "", ""),
        )
    assert (err.value.status, err.value.code, err.value.message) == (
        503,
        "AGENT_UNAVAILABLE",
        "平台返回了业务时点之后入库的记录",
    )


@pytest.mark.asyncio
@pytest.mark.skipif(not shutil.which("node"), reason="需要 Node.js")
@pytest.mark.parametrize("payload", [{}, {"protocol": 2}])
async def test_disconnect_reaps_the_running_node_worker(tmp_path, monkeypatch, payload):
    entry = tmp_path / "running.mjs"
    entry.write_text(
        'import { writeFileSync } from "node:fs";\n'
        'writeFileSync("started", "ready");\n'
        "setInterval(() => {}, 1000);\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("ONTOLOGY_AGENT_ENTRY", str(entry))
    monkeypatch.setenv("ONTOLOGY_AGENT_ABLATE", "prefetch")
    children = []
    spawn = worker.subprocess.Popen

    def track_child(*args, **kwargs):
        assert "ONTOLOGY_AGENT_ABLATE" not in kwargs["env"]
        child = spawn(*args, **kwargs)
        children.append(child)
        return child

    async def disconnected():
        return (tmp_path / "started").is_file()

    monkeypatch.setattr(worker.subprocess, "Popen", track_child)
    with pytest.raises(DomainError) as error:
        await asyncio.wait_for(
            worker.run_worker(
                "http://127.0.0.1",
                "test",
                "test",
                payload,
                disconnected,
                selection=worker.Selection("ref", "faux-1", "test", "test", "fake/fixture", "", ""),
            ),
            timeout=8,
        )
    assert error.value.code == "AGENT_CANCELLED"
    assert len(children) == 1 and children[0].poll() is not None


@pytest.mark.asyncio
async def test_model_settings_permissions_revision_and_conversation_switch(
    chat_profile, monkeypatch, tmp_path
):
    profile, service, scope, calls, fake, send, client = chat_profile
    base = f"/api/v1/profiles/{profile.name}/agent"
    admin = {"Authorization": "Bearer " + profile.operator}
    grant = service.issue_token(
        AuthContext(profile.operator),
        role="consumer",
        operations=set(scope["operations"]),
        scope_rid=scope["rid"],
    )
    consumer = {"Authorization": "Bearer " + grant.secret}
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.delenv("ONTOLOGY_AGENT_MODEL")
    monkeypatch.setenv("ONTOLOGY_AGENT_RUNS_DIR", str(tmp_path / "runs"))
    url = "https://gateway.example.test/v1"
    key = "local-unit-credential"
    provider = {"kind": "openaiCompatible", "baseUrl": url, "apiKey": key}
    rows = [{"modelId": name, "label": name.upper(), "enabled": True} for name in ("model/a", "b")]
    rows[0]["reasoning"] = {"levels": ["low", "medium"], "defaultLevel": "low"}
    config = {"revision": 0, "provider": provider, "models": rows, "defaultModelId": "model/a"}

    def write_headers(value=None):
        return {**admin, "Idempotency-Key": value or str(uuid4())}

    async with client:
        assert (await client.get(base + "/model-settings", headers=consumer)).status_code == 403
        assert (
            await client.post(base + "/model-settings/test", headers=consumer, json={})
        ).status_code == 403
        assert (
            await client.put(base + "/model-settings", headers=consumer, json={})
        ).status_code == 403
        initial = (await client.get(base + "/model-settings", headers=admin)).json()["data"]
        assert initial["revision"] == 0 and initial["provider"] is None and initial["presets"]
        invalid_key = {**config, "provider": {**provider, "apiKey": "Ａbc"}}
        assert (
            await client.put(base + "/model-settings", headers=write_headers(), json=invalid_key)
        ).status_code == 422
        assert (await client.get(base + "/models", headers=consumer)).json()["data"]["models"] == []
        assert (await send({"question": "第一问"})).json()["error"][
            "code"
        ] == "AGENT_MODEL_NOT_CONFIGURED"
        result = await client.put(
            base + "/model-settings", headers=write_headers("install"), json=config
        )
        assert result.status_code == 200, result.text
        saved = result.json()["data"]
        assert (
            saved["revision"] == 1
            and saved["provider"]["apiKeyConfigured"]
            and key not in result.text
        )
        assert (
            await client.put(
                base + "/model-settings", headers=write_headers("install"), json=config
            )
        ).json()["data"] == saved
        assert (
            await client.put(base + "/model-settings", headers=write_headers(), json=config)
        ).json()["error"]["code"] == "AGENT_MODEL_SETTINGS_CONFLICT"
        assert (await client.get(base + "/model-settings", headers=admin)).json()["data"] == saved
        options = (await client.get(base + "/models", headers=consumer)).json()["data"]
        a, b = (m["ref"] for m in options["models"])
        assert options["models"][0]["reasoning"] == rows[0]["reasoning"]
        assert "reasoning" not in options["models"][1]
        assert (
            await send({"question": "你好", "modelRef": b, "reasoningEffort": "low"})
        ).status_code == 422
        custom = (
            await send({"question": "你好", "modelRef": a, "reasoningEffort": "medium"})
        ).json()["data"]
        assert custom["effectiveModel"]["reasoningEffort"] == "medium"
        assert options["defaultModelRef"] == a and "baseUrl" not in str(options)
        without_key = {
            "kind": "openaiCompatible",
            "baseUrl": url.upper().replace("/V1", "/v1") + "/",
        }
        config.update(revision=1, provider=without_key)
        for path, method, body in [
            ("/model-settings", "PUT", config),
            ("/model-settings/test", "POST", {"models": [{"modelId": "b"}]}),
        ]:
            changed = {**body, "provider": {**without_key, "baseUrl": "https://other.example.test"}}
            invalid = await client.request(
                method, base + path, headers=write_headers(), json=changed
            )
            assert (
                invalid.status_code == 400
                and invalid.json()["error"]["code"] == "AGENT_MODEL_KEY_REQUIRED"
            )
        assert (await send({"question": "指定一个不存在的模型", "modelRef": "missing"})).json()[
            "error"
        ]["code"] == "AGENT_MODEL_UNAVAILABLE"
        first = (await send({"question": "首问", "modelRef": b}, "query")).json()["data"]
        assert first["effectiveModel"] == {**options["models"][1], "modelId": "b"}
        follow = {"question": "追问", "conversationId": first["conversationId"]}
        assert (await send(follow)).json()["data"]["effectiveModel"] == first["effectiveModel"]

        async def failed(*args, selection, **kwargs):
            assert selection.ref == a and selection.secret == key
            raise DomainError("AGENT_MODEL_FAILED", "调用失败", 502)

        monkeypatch.setattr(sessions, "run_worker", failed)
        switch = {**follow, "question": "换模型继续查", "modelRef": a, "reasoningEffort": "medium"}
        assert (await send(switch, "retry")).json()["error"]["code"] == "AGENT_MODEL_FAILED"
        monkeypatch.setattr(sessions, "run_worker", fake)
        inherited = (await send({**follow, "question": "沿用原模型"})).json()["data"]
        assert inherited["effectiveModel"]["ref"] == b
        assert calls[-1][1]["memory"] == {"verified": "追问"}
        switched = (await send(switch, "retry")).json()["data"]
        assert switched["conversationId"] == first["conversationId"]
        assert switched["asOf"] == first["asOf"]
        assert switched["effectiveModel"]["ref"] == a
        assert switched["effectiveModel"]["reasoningEffort"] == "medium"
        assert calls[-1][1]["memory"] == {"verified": "沿用原模型"}
        assert (await send({**switch, "modelRef": b}, "retry")).status_code == 409
        assert (await send(follow)).json()["data"]["effectiveModel"]["ref"] == a
        assert calls[-1][1]["memory"] == {"verified": "换模型继续查"}
        back = (await send({**follow, "modelRef": b})).json()["data"]
        assert back["effectiveModel"]["ref"] == b
        call_count = len(calls)
        assert (await send(switch, "retry")).json()["data"] == switched
        assert len(calls) == call_count
        for bad in (
            dict(defaultModelId="unknown"),
            dict(models=[rows[0], rows[0]]),
            dict(models=[{**rows[0], "enabled": False}]),
        ):
            assert (
                await client.put(
                    base + "/model-settings", json={**config, **bad}, headers=write_headers()
                )
            ).status_code == 400
        rows[1]["enabled"] = False
        updated = await client.put(base + "/model-settings", headers=write_headers(), json=config)
        assert updated.json()["data"]["defaultModelRef"] == a
        assert (await send(follow)).json()["error"]["code"] == "AGENT_MODEL_UNAVAILABLE"
        recovered = (await send({**follow, "modelRef": a})).json()["data"]
        assert recovered["conversationId"] == first["conversationId"]
        assert recovered["effectiveModel"]["ref"] == a
        assert (await client.get(base + "/models", headers=consumer)).json()["data"][
            "models"
        ] == options["models"][:1]
        receipts = list((tmp_path / "runs").glob("web-*.json"))
        assert len(receipts) == len(calls)
        row = json.loads((tmp_path / "runs" / f"web-{switched['receiptId']}.json").read_bytes())
        assert row["reply"] == switched
        assert row["reply"]["evidence"][0]["sources"][0]["recordId"] == "R1"
        assert row["readContext"]["scopeFingerprint"] and row["requestId"]
        assert (tmp_path / "runs" / f"web-{row['requestId']}.json").is_file()
        assert key not in str(row) and key.encode() not in service.store.ontology_path.read_bytes()


@pytest.mark.asyncio
async def test_reasoning_is_checked_per_model_and_recorded_per_turn(chat_profile, monkeypatch):
    profile, _, _, calls, fake, send, client = chat_profile
    base = f"/api/v1/profiles/{profile.name}/agent"
    admin = {"Authorization": "Bearer " + profile.operator}
    monkeypatch.setenv("ONTOLOGY_AGENT_MODEL", "deepseek/deepseek-v4-flash")
    monkeypatch.setenv("DEEPSEEK_API_KEY", "local-test-only")
    async with client:
        models = (await client.get(base + "/models", headers=admin)).json()["data"]["models"]
        assert models[0]["reasoning"] == {
            "levels": ["off", "low", "high", "max"],
            "defaultLevel": "high",
        }
        first = (await send({"question": "你好"})).json()["data"]
        assert first["effectiveModel"]["reasoningEffort"] == "high"
        body = {
            "question": "追问",
            "conversationId": first["conversationId"],
            "reasoningEffort": "off",
        }
        reply = (await send(body, "select-off")).json()["data"]
        assert (
            reply["effectiveModel"]["reasoningEffort"] == calls[-1][1]["reasoningEffort"] == "off"
        )
        assert (await send({**body, "reasoningEffort": "max"}, "select-off")).status_code == 409
        before = len(calls)
        assert (await send({**body, "reasoningEffort": "medium"})).json()["error"][
            "code"
        ] == "AGENT_REASONING_UNSUPPORTED"
        assert len(calls) == before

        async def ignored(*args, **kwargs):
            return {**await fake(*args, **kwargs), "reasoningEffort": "high"}

        monkeypatch.setattr(sessions, "run_worker", ignored)
        assert (await send({**body, "reasoningEffort": "max"})).json()["error"][
            "code"
        ] == "AGENT_BAD_RESPONSE"


@pytest.mark.asyncio
async def test_verified_reply_requires_a_matching_receipt_and_actual_model(
    chat_profile, monkeypatch
):
    _, _, _, _, fake, send, client = chat_profile
    async with client:
        for change in (
            "message",
            "basis",
            "details",
            "uncited_conclusion",
            "uncited_basis",
            "uncited_details",
            "model",
            "conversation_with_evidence",
        ):

            async def invalid(*args, variant=change, **kwargs):
                result = await fake(*args, **kwargs)
                if variant in {"message", "basis", "details"}:
                    result["reply"][variant] = "异常引用 [c3/9]。"
                elif variant == "uncited_conclusion":
                    result["reply"].update(message="有一笔。", details="查询明细 [c3]。")
                elif variant.startswith("uncited_"):
                    result["reply"][variant.removeprefix("uncited_")] = "请看测试单。"
                elif variant == "conversation_with_evidence":
                    result["reply"]["outcome"] = "conversation"
                else:
                    result["modelId"] = "a-different-model"
                return result

            monkeypatch.setattr(sessions, "run_worker", invalid)
            assert (await send({"question": "核对"})).json()["error"][
                "code"
            ] == "AGENT_BAD_RESPONSE"

        async def alias(*args, **kwargs):
            result = await fake(*args, **kwargs)
            return {**result, "responseModel": "engine-2026"}

        monkeypatch.setattr(sessions, "run_worker", alias)
        result = await send({"question": "读取网关实际返回的模型"})
        assert result.json()["data"]["effectiveModel"]["modelId"] == "engine-2026"

        async def greeting(*args, **kwargs):
            result = await fake(*args, **kwargs)
            result["reply"].update(outcome="conversation", message="你好！", evidence=[])
            return result

        monkeypatch.setattr(sessions, "run_worker", greeting)
        response = await send({"question": "你好"})
        assert response.status_code == 200
        assert response.json()["data"]["outcome"] == "conversation"


@pytest.mark.asyncio
async def test_stream_delivers_steps_busy_and_cross_endpoint_replay(chat_profile, monkeypatch):
    from server.agent.worker_protocol import ProgressStep

    profile, _, _, calls, fake, send, client = chat_profile
    reached, release = asyncio.Event(), asyncio.Event()
    step = ProgressStep(label="查询对象", summary="查到 1 条记录", failed=False)
    headers = {"Authorization": f"Bearer {profile.operator}", "Idempotency-Key": "stream"}
    url = f"/api/v1/profiles/{profile.name}/agent/chat/stream"
    body = {"question": "核对记录"}

    async def reporting(*args, on_progress, on_started, **kwargs):
        assert args[3]["protocol"] == 2
        on_started()
        on_progress(step)
        reached.set()
        await release.wait()
        result = await fake(*args, **kwargs)
        result["reply"].update(basis="按测试单查 [c3/0]。", details="查询明细可查看测试回执 [c3]。")
        return result

    async def stream():
        response = await client.post(url, headers=headers, json=body)
        assert response.headers["content-type"].startswith("text/event-stream")
        return [
            (event.removeprefix("event: "), json.loads(data.removeprefix("data: ")))
            for event, data in (frame.splitlines() for frame in response.text.strip().split("\n\n"))
        ]

    monkeypatch.setattr(sessions, "run_worker", reporting)
    async with client:
        pending = asyncio.create_task(stream())
        await asyncio.wait_for(reached.wait(), 5)
        try:
            busy = await client.post(url, headers=headers, json=body)
            assert busy.status_code == 409 and busy.json()["error"]["code"] == "AGENT_BUSY"
        finally:
            release.set()
        progress, (event, reply) = await pending
        assert progress == ("progress", step.model_dump())
        assert event == "reply" and reply["receiptId"]
        assert reply["basis"] == "按测试单查 [c3/0]。" and "[c3]" in reply["details"]
        detail_url = (
            f"/api/v1/profiles/{profile.name}/agent/conversations/{reply['conversationId']}"
        )
        saved = (await client.get(detail_url, headers=headers)).json()["data"]["turns"][0]
        assert saved["reply"] == reply
        assert await stream() == [("reply", reply)]
        assert (await send(body, "stream")).json()["data"] == reply
        assert len(calls) == 1


@pytest.mark.asyncio
async def test_stream_preflight_returns_the_same_http_errors_as_chat(chat_profile, monkeypatch):
    profile, _, _, calls, _, send, client = chat_profile
    url = f"/api/v1/profiles/{profile.name}/agent/chat/stream"

    async def rejected(status, code, **changes):
        data = {"question": "查询进度", **changes}
        headers = {"Authorization": f"Bearer {profile.operator}", "Idempotency-Key": str(uuid4())}
        ordinary = await send(data)
        streamed = await client.post(url, headers=headers, json=data)
        assert ordinary.status_code == streamed.status_code == status
        assert streamed.headers["content-type"].startswith("application/json")
        assert ordinary.json()["error"]["code"] == streamed.json()["error"]["code"] == code

    async with client:
        monkeypatch.setenv("ONTOLOGY_AGENT_SCOPE", "no-published-scope")
        await rejected(403, "AGENT_SCOPE_REQUIRED")
        monkeypatch.delenv("ONTOLOGY_AGENT_SCOPE")
        await rejected(404, "AGENT_CONVERSATION_GONE", conversationId="conv-expired")
        await rejected(409, "AGENT_MODEL_UNAVAILABLE", modelRef="m-disabled")
        monkeypatch.setenv("ONTOLOGY_AGENT_MODEL", "deepseek/deepseek-flash")
        monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
        await rejected(503, "AGENT_MODEL_NOT_CONFIGURED")
    assert not calls


@pytest.mark.asyncio
async def test_stream_errors_after_start_have_the_ordinary_http_status(chat_profile, monkeypatch):
    profile, _, _, _, _, send, client = chat_profile
    url = f"/api/v1/profiles/{profile.name}/agent/chat/stream"
    data = {"question": "查询进度"}
    async with client:
        for failure in (
            DomainError("AGENT_BAD_RESPONSE", "答复无效", 502),
            RuntimeError("private"),
        ):

            async def fail(*args, failure=failure, on_started=None, **kwargs):
                if on_started is not None:
                    on_started()
                raise failure

            monkeypatch.setattr(sessions, "run_worker", fail)
            ordinary = await send(data)
            streamed = await client.post(
                url,
                json=data,
                headers={
                    "Authorization": f"Bearer {profile.operator}",
                    "Idempotency-Key": str(uuid4()),
                },
            )
            assert streamed.status_code == 200
            event, payload = streamed.text.strip().splitlines()
            assert event == "event: error"
            error = ordinary.json()["error"]
            assert json.loads(payload.removeprefix("data: ")) == {
                "code": error["code"],
                "message": error["message"],
                "status": ordinary.status_code,
            }


@pytest.mark.asyncio
@pytest.mark.parametrize("variant", ["bytes", "count", "after_terminal"])
async def test_invalid_worker_stream_is_bounded(tmp_path, monkeypatch, variant):
    if not shutil.which("node"):
        pytest.skip("需要 Node.js")
    frame = '{"type":"progress","step":{"label":"Q","summary":"1","failed":false}}\n'
    terminal = '{"type":"failure","error":"AGENT_UNAVAILABLE"}\n'
    scripts = {
        "bytes": 'process.stdout.write("x".repeat(1024 * 1024 + 1))',
        "count": f"process.stdout.write({json.dumps(frame)}.repeat(65))",
        "after_terminal": f"process.stdout.write({json.dumps(terminal + frame)})",
    }
    entry = tmp_path / "frames.mjs"
    entry.write_text(scripts[variant], encoding="utf-8")
    monkeypatch.setenv("ONTOLOGY_AGENT_ENTRY", str(entry))

    async def connected():
        return False

    with pytest.raises(DomainError) as err:
        await worker.run_worker(
            "http://127.0.0.1",
            "test",
            "test",
            {"protocol": 2},
            connected,
            selection=worker.Selection("ref", "faux-1", "test", "test", "fake/fixture", "", ""),
        )
    assert err.value.code == "AGENT_BAD_RESPONSE"


@pytest.mark.asyncio
async def test_chat_only_accepts_action_form_for_the_active_profile(chat_profile, monkeypatch):
    profile, _, _, _, fake, send, client = chat_profile
    href = f"/p/{profile.name}/actions?action=AdjustUnits&p.quantity=4"
    action = {
        "label": "调整数量",
        "actionType": "AdjustUnits",
        "href": href,
        "unprefilled": ["tags"],
    }

    async def preview(*args, **kwargs):
        result = await fake(*args, **kwargs)
        result["reply"]["action"] = action.copy()
        return result

    monkeypatch.setattr(sessions, "run_worker", preview)
    async with client:
        assert (await send({"question": "怎么处理？"})).json()["data"]["action"] == action
        for address in ("https://outside.example/actions", "/p/another/actions?action=AdjustUnits"):
            action["href"] = address
            response = await send({"question": "怎么处理？"})
            assert (
                response.status_code == 502
                and response.json()["error"]["code"] == "AGENT_BAD_RESPONSE"
            )
