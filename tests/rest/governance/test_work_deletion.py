"""验证工作记录的删除条件、依赖提示、幂等回放和审计留存。"""

from concurrent.futures import ThreadPoolExecutor

from tests.fixtures.bindings import object_map
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success
from tests.fixtures.warehouse import warehouse_models
from tests.mcp_integration.test_protocol import issue
from tests.rest.actions.test_action_execution import (
    approved_request,
    command,
    install_action,
    submitted_request,
)
from tests.rest.binding.test_warehouse import registered


def test_changeset_deletion_and_batch_replay(live):
    profile = live.archive()
    store = live.manager.open(profile.name)

    def create(name, version=0):
        return success(
            profile.req("POST", "/changesets", json=draft([object_doc(name)], version)), 201
        )

    merged = profile.publish(draft([object_doc("Book")]))
    rejected = create("Shelf", 1)
    report = success(
        profile.req(
            "POST",
            f"/changesets/{rejected['id']}/validate",
            json={"base_version": 1, "revision": 1},
        )
    )
    proposal = success(
        profile.req(
            "POST",
            f"/changesets/{rejected['id']}/submit",
            json={"base_version": 1, "revision": 1, "digest": report["digest"]},
        ),
        201,
    )
    headers = {"Idempotency-Key": "remove"}
    path = "/changesets/" + rejected["id"]
    error(profile.req("DELETE", path, headers=headers), 409, "CHANGESET_DELETE_FORBIDDEN")
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/reviews",
            role="reviewer",
            json={
                "base_version": 1,
                "digest": report["digest"],
                "decision": "reject",
                "comment": "请改稿",
            },
        )
    )
    error(profile.req("DELETE", path), 422, "IDEMPOTENCY_KEY_REQUIRED")
    grant = issue(profile, "modelerMcp", ["models:propose"])
    response = live.req(
        "DELETE", f"/api/v1/profiles/{profile.name}" + path, token=grant["token"], headers=headers
    )
    error(response, 403, "OPERATION_FORBIDDEN")
    other = create("Bookmark", 1)
    ids = [rejected["id"], merged["changeSetId"], other["id"], "missing"]
    bulk = "/changesets/batch-delete"
    error(profile.req("POST", bulk, headers=headers, json={"ids": ids * 26}), 422, "SCHEMA_INVALID")
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(
            pool.map(
                lambda _: success(profile.req("POST", bulk, headers=headers, json={"ids": ids})),
                range(2),
            )
        )
    assert results[0] == results[1]
    assert [r["deleted"] for r in results[0]["items"]] == [True, False, True, False]
    assert results[0]["items"][1]["error"]["code"] == "CHANGESET_DELETE_FORBIDDEN"
    live.stop()
    live.start()
    error(profile.req("GET", path), 404, "RESOURCE_NOT_FOUND")
    error(profile.req("GET", f"/validations/{report['id']}"), 404, "RESOURCE_NOT_FOUND")
    assert success(profile.req("GET", "/changesets/" + merged["changeSetId"]))["state"] == "merged"
    with store.read() as db:
        assert (
            db.execute(
                "SELECT count(*) FROM audit_events WHERE operation='changeSetDeleted'"
            ).fetchone()[0]
            == 2
        )
        assert (
            db.execute(
                "SELECT count(*) FROM reviews WHERE proposal_id=?", (proposal["id"],)
            ).fetchone()[0]
            == 0
        )


def test_registered_source_usage_and_action_receipts(live, tmp_path):
    profile = live.archive()
    external = tmp_path / "reading.duckdb"
    source, assets = registered(profile, external)
    original = external.read_bytes()
    docs = warehouse_models(assets)
    path = "/sources/" + source["sourceId"]
    key = {"Idempotency-Key": "remove"}
    binding = object_map("UnpublishedBook", assets[0]["assetId"], {"id": "id", "name": "name"})
    pending = success(profile.req("POST", "/changesets", json=draft([binding])), 201)
    uses = error(profile.req("DELETE", path, headers=key), 409, "SOURCE_IN_USE")["details"]
    assert any(
        u["changeSetId"] == pending["id"] and u["bindingRid"] == binding["rid"] for u in uses
    )
    success(profile.req("DELETE", "/changesets/" + pending["id"], headers=key))
    profile.publish(draft(docs))
    denial = error(profile.req("DELETE", path, headers=key), 409, "SOURCE_IN_USE")
    uses = [item["bindingRid"] for item in denial["details"]]
    assert set(uses) == {d["rid"] for d in docs if d["kind"] == "binding"}
    ops = [
        {
            "opId": rid,
            "op": "deleteResource",
            "resourceKind": "binding",
            "targetRid": rid,
            "rationale": "解除挂接",
            "expectedResourceVersion": 1,
            "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
        }
        for rid in uses
    ]
    profile.publish({"base_version": 1, "summary": "解除挂接", "operations": ops})
    success(profile.req("DELETE", path, headers=key))
    assert success(profile.req("DELETE", path, headers=key))["deleted"]
    assert (
        not success(profile.req("GET", "/sources"))["items"] and external.read_bytes() == original
    )
    actions = live.archive("copy")
    install_action(actions)
    pending = submitted_request(actions, 1, 8)
    path = "/action-proposals/" + pending["id"]
    error(actions.req("DELETE", path, headers=key, role="reviewer"), 403, "OPERATION_FORBIDDEN")
    assert success(actions.req("DELETE", path, headers=key))["deleted"]
    approved = approved_request(actions)
    success(command(actions, approved, "execute", "act"))
    success(command(actions, approved, "undo", "undo"))
    live.stop()
    live.start()
    error(
        actions.req("DELETE", "/action-proposals/" + approved["id"], headers=key),
        409,
        "ACTION_ALREADY_EXECUTED",
    )
    error(actions.req("GET", path), 404, "ACTION_REQUEST_NOT_FOUND")
