"""验证HTTP 接口在临时档案中的行为。"""

import sqlite3

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.actions import action_execution
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_requests import action_definition
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch


def install_action(profile):
    store = profile.host.manager.open(profile.name)
    obj, binding, catalog = typed_catalog()
    obj["editsEnabled"] = True
    load_assets(store, catalog)
    profile.publish(draft([obj, binding, action_definition()]))
    return store


def submitted_request(profile, key, quantity):
    params = {"item": {"objectType": "SampleRecord", "primaryKey": key}, "quantity": quantity}
    path = "/actions/AdjustUnits"
    preview = success(profile.req("POST", path + "/preview", json={"parameters": params}))
    return success(
        profile.req(
            "POST",
            path + "/proposals",
            json={
                "previewId": preview["previewId"],
                "digest": preview["digest"],
            },
        ),
        201,
    )


def approved_request(profile, *, key=1, quantity=8):
    request = submitted_request(profile, key, quantity)
    return success(
        profile.req(
            "POST",
            "/action-proposals/" + request["id"] + "/review",
            role="reviewer",
            json={"decision": "approve", "digest": request["digest"]},
        )
    )


def command(profile, proposal, verb, key, **kwargs):
    return profile.req(
        "POST",
        f"/action-proposals/{proposal['id']}/{verb}",
        headers={"Idempotency-Key": key},
        json={"digest": proposal["digest"]},
        **kwargs,
    )


def test_property_action_execution_and_compensation(tmp_path, monkeypatch):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = install_action(profile)
        source = store.assets_path.read_bytes()
        before = success(profile.req("GET", "/objects/SampleRecord/1"))
        pending = submitted_request(profile, 1, 6)
        error(command(profile, pending, "execute", "pending"), 409, "ACTION_STATE_INVALID")

        approved = approved_request(profile)
        path = "/action-proposals/" + approved["id"]
        error(
            profile.req("POST", path + "/execute", json={"digest": approved["digest"]}),
            422,
            "IDEMPOTENCY_KEY_REQUIRED",
        )
        error(
            command(profile, approved, "execute", "first", role="reviewer"),
            403,
            "OPERATION_FORBIDDEN",
        )
        # The edit and its receipt must both roll back if persisting the request fails.
        append = action_execution.add_log

        def fail_after_receipt(*args):
            append(*args)
            raise DomainError("TEST_LOG_FAILURE", "事务故障注入", 500)

        with monkeypatch.context() as injected:
            injected.setattr(action_execution, "add_log", fail_after_receipt)
            error(command(profile, approved, "execute", "first"), 500, "TEST_LOG_FAILURE")
        assert success(profile.req("GET", path))["status"] == "approved"
        assert success(profile.req("GET", path + "/logs"))["items"] == []
        assert (
            success(profile.req("GET", "/objects/SampleRecord/1"))["properties"]
            == before["properties"]
        )
        executed = success(command(profile, approved, "execute", "first"))
        assert executed["status"] == "executed" and executed["undoEligibility"]["allowed"]
        log = executed["execution"]
        assert log["actorId"] == approved["proposedBy"] and log["requestId"] == approved["id"]
        assert log["createdAt"] and log["changes"] == approved["changes"]
        assert success(command(profile, approved, "execute", "first"))["execution"] == log
        assert success(profile.req("GET", path))["status"] == "executed"
        assert success(profile.req("GET", path + "/logs", role="reviewer"))["items"] == [log]
        assert success(profile.req("GET", "/objects/SampleRecord/1"))["properties"]["units"] == 8
        assert store.assets_path.read_bytes() == source
        for table in ("action_logs", "object_property_edits"):
            with (
                pytest.raises(sqlite3.IntegrityError, match="append only"),
                store.transaction() as db,
            ):
                db.execute(f"DELETE FROM {table} WHERE batch_id=?", (log["batchId"],))
        found = success(
            profile.req(
                "POST",
                "/objects/SampleRecord/search",
                json={
                    "filter": {"property": "units", "op": "eq", "value": 8},
                },
            )
        )
        assert 1 in [item["primaryKey"] for item in found["items"]]

        other = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "operator",
                    "operations": ["actions:undo", "actions:propose", "instances:read"],
                },
            ),
            201,
        )
        denied = host.req(
            "POST",
            f"/api/v1/profiles/{profile.name}{path}/undo",
            token=other["token"],
            headers={"Idempotency-Key": "not-mine"},
            json={"digest": approved["digest"]},
        )
        error(denied, 404, "ACTION_REQUEST_NOT_FOUND")
        undone = success(command(profile, approved, "undo", "reverse"))
        assert undone["status"] == "undone" and not undone["undoEligibility"]["allowed"]
        assert undone["undo"]["batchId"] != log["batchId"]
        assert success(command(profile, approved, "undo", "reverse"))["undo"] == undone["undo"]
        assert success(profile.req("GET", path + "/logs"))["items"] == [log, undone["undo"]]
        for after, original in zip(undone["undo"]["changes"], log["changes"], strict=True):
            assert (after["before"], after["after"]) == (original["after"], original["before"])
        restored = success(profile.req("GET", "/objects/SampleRecord/1"))
        assert restored["properties"] == before["properties"]
        assert restored["provenance"] == before["provenance"]
        assert store.assets_path.read_bytes() == source


def test_changed_objects_block_execution_and_undo(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = install_action(profile)
        old = approved_request(profile)
        first = approved_request(profile, quantity=6)
        success(command(profile, first, "execute", "edit-1"))
        stale = error(command(profile, old, "execute", "stale"), 409, "ACTION_PREVIEW_STALE")
        assert stale["details"][0]["code"] == "ACTION_OBJECT_CHANGED"
        assert success(profile.req("GET", "/action-proposals/" + old["id"]))["status"] == "expired"
        second = approved_request(profile, key=2, quantity=7)
        # Reusing the same manual decision key for another request cannot write a second batch.
        error(command(profile, second, "execute", "edit-1"), 409, "IDEMPOTENCY_CONFLICT")
        success(command(profile, second, "execute", "edit-2"))
        first_path = "/action-proposals/" + first["id"]
        assert not success(profile.req("GET", first_path))["undoEligibility"]["allowed"]
        error(command(profile, first, "undo", "older"), 409, "ACTION_UNDO_NOT_LATEST")

        ctx = AuthContext(profile.operator)
        editor = ObjectEditService(store)
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "SampleRecord", 2, {"name": "新名称"})],
            idempotency_key="edit-different-field",
        )
        error(command(profile, second, "undo", "after-other-field"), 409, "ACTION_UNDO_LATER_EDIT")
        prop = success(profile.req("GET", "/objects/SampleRecord/2"))["properties"]
        assert prop["name"] == "新名称" and prop["units"] == 7
        logs = success(profile.req("GET", "/action-proposals/" + second["id"] + "/logs"))
        assert len(logs["items"]) == 1
