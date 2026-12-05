"""用 HTTP 读回每轮页面答复，覆盖换标签、重启、停止、过期和隔离。"""

import asyncio
from uuid import uuid4

import httpx
import pytest

from server.agent import sessions
from server.agent.history import prune_profiles
from server.app import create_app
from server.kernel import DomainError
from tests.fixtures.definitions import draft, object_doc

from .test_agent_chat import chat_profile as chat_profile


def auth(token):
    return {"Authorization": "Bearer " + token}


@pytest.mark.asyncio
async def test_history_lifecycle(chat_profile, live, monkeypatch):
    profile, service, _, calls, _, send, client = chat_profile
    base = f"/api/v1/profiles/{profile.name}/agent"
    original = {"question": "仓库上午实际收到了多少套？"}
    own = auth(profile.operator)
    async with client:
        first = (await send(original, "first")).json()["data"]
        assert "basis" not in first and "details" not in first
        identity = first["conversationId"]
        detail = base + "/conversations/" + identity
        older = (await send({"question": "第二段会话"})).json()["data"]
        live.advance(5)
        follow = {"conversationId": identity, "question": "其中有几笔？"}
        second = (await send(follow)).json()["data"]
        page = (await client.get(base + "/conversations?pageSize=1", headers=own)).json()["data"]
        assert page["total"] == 2 and page["items"][0]["title"] == original["question"]
        assert page["items"][0]["updatedAt"] > page["items"][0]["createdAt"]
        next_page = (
            await client.get(
                base + "/conversations",
                headers=own,
                params={"pageSize": 1, "cursor": page["nextCursor"]},
            )
        ).json()["data"]
        assert next_page["items"][0]["conversationId"] == older["conversationId"]
        assert next_page["nextCursor"] is None
        assert (
            await client.get(base + "/conversations?cursor=bad", headers=own)
        ).status_code == 422
        stranger = auth(profile.reviewer)
        assert (await client.get(base + "/conversations", headers=stranger)).json()["data"][
            "items"
        ] == []
        assert (await client.get(detail, headers=stranger)).status_code == 404
        assert (await client.delete(detail, headers=stranger)).status_code == 404
        reopened = auth(service.open_local_session("reopen")["operator"].secret)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=create_app(live.manager)),
            base_url=client.base_url,
            headers=reopened,
        ) as fresh:
            saved = (await fresh.get(detail)).json()["data"]
            assert saved["turnCount"] == 2
            assert [t["reply"] for t in saved["turns"]] == [first, second]
            assert all(
                t["receiptId"] == t["requestId"] == t["reply"]["receiptId"]
                and t["status"] == "answered"
                and t["durationMs"] >= 0
                for t in saved["turns"]
            )
            replay = await fresh.post(
                base + "/chat", json=original, headers={"Idempotency-Key": "first"}
            )
            assert replay.json()["data"] == first
            third = await fresh.post(
                base + "/chat", json=follow, headers={"Idempotency-Key": str(uuid4())}
            )
            assert third.status_code == 200 and calls[-1][1]["memory"] == {
                "verified": follow["question"]
            }
            profile.publish(draft([object_doc("Warehouse")], base=1))
            reset = await fresh.post(
                base + "/chat", json=follow, headers={"Idempotency-Key": str(uuid4())}
            )
            assert reset.json()["data"]["contextReset"] is True
            payload = calls[-1][1]
            assert payload["question"] == follow["question"] and payload["memory"] is None
            assert original["question"] in payload["conversationText"]
            assert (
                "核实了" in payload["conversationText"]
                and "c3/0" not in payload["conversationText"]
            )
            assert (await fresh.delete(detail)).json()["data"]["deleted"]
        assert (await client.get(detail, headers=own)).status_code == 404
        assert (await send(follow)).status_code == 404
        assert (await client.delete(detail, headers=own)).status_code == 404


@pytest.mark.asyncio
async def test_history_failed_and_stopped(chat_profile, monkeypatch):
    profile, _, _, _, _, send, client = chat_profile
    url = f"/api/v1/profiles/{profile.name}/agent/conversations"
    async with client:
        for failure in [
            DomainError("AGENT_TIMEOUT", "本次问答超时", 504),
            asyncio.CancelledError(),
        ]:

            async def fail(*args, error=failure, **kwargs):
                raise error

            monkeypatch.setattr(sessions, "run_worker", fail)
            if isinstance(failure, asyncio.CancelledError):
                with pytest.raises(asyncio.CancelledError):
                    await send({"question": "停止测试"})
            else:
                assert (await send({"question": "超时测试"})).status_code == 504
        items = (await client.get(url, headers=auth(profile.operator))).json()["data"]["items"]
        seen = {}
        for item in items:
            turns = (
                await client.get(url + "/" + item["conversationId"], headers=auth(profile.operator))
            ).json()["data"]["turns"]
            (turn,) = turns
            assert turn["receiptId"] == turn["requestId"] and turn["reply"] is None
            seen[turn["status"]] = turn["error"]["code"]
        assert seen == {"failed": "AGENT_TIMEOUT", "stopped": "AGENT_CANCELLED"}


@pytest.mark.asyncio
async def test_expiration_and_zero_retention(chat_profile, monkeypatch, live):
    profile, service, _, _, _, send, client = chat_profile
    url = f"/api/v1/profiles/{profile.name}/agent/conversations"
    async with client:
        first = (await send({"question": "留多久？"})).json()["data"]
        with service.store.transaction() as db:
            db.execute("UPDATE agent_conversations SET updated_at='2000-01-01T00:00:00.000000Z'")
        prune_profiles(live.manager)
        with service.store.read() as db:
            assert db.execute("SELECT count(*) FROM agent_history_turns").fetchone()[0] == 0
        assert (
            await send({"conversationId": first["conversationId"], "question": "还有吗？"})
        ).status_code == 404
        monkeypatch.setenv("ONTOLOGY_AGENT_HISTORY_DAYS", "0")
        off = (await send({"question": "临时会话"})).json()["data"]
        assert (
            await send({"question": "追问", "conversationId": off["conversationId"]})
        ).status_code == 200
        assert (await client.get(url, headers=auth(profile.operator))).json()["data"]["items"] == []
        assert (
            await client.get(url + "/" + off["conversationId"], headers=auth(profile.operator))
        ).status_code == 404
