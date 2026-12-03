"""验证提交信息和生成主键绑定预览，以及可选关系的跳过记录。"""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta

from server.kernel import AuthContext
from server.kernel.actions.action_definitions import action_visible
from server.kernel.objects.object_edits import ObjectEditService
from server.kernel.storage.token_records import insert_token
from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft, object_doc, property_doc
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_execution import command
from tests.rest.actions.test_relation_actions import action, approve
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.objects.test_relation_edits import prepared


def test_context_and_generated_keys_across_submission(tmp_path):
    with profile_host(tmp_path) as host:
        now = datetime.now(UTC).replace(microsecond=0)
        host.manager.clock = lambda: now
        profile = host.archive()
        store = host.manager.open(profile.name)
        source, binding, catalog = typed_catalog()
        source["editsEnabled"] = True
        load_assets(store, catalog)
        target = object_doc("Note")
        target.update(editOnly=True, editsEnabled=True, icon="clipboard")
        target["properties"] += [property_doc(n, "Note") for n in ("by", "at")]
        target["properties"][-1]["dataType"]["base"] = "timestamp"
        create = action(
            "CreateNote",
            {"note": "Note", "item": "SampleRecord"},
            [
                {
                    "kind": "createObject",
                    "targetParameter": "note",
                    "generatedPrimaryKey": {"prefix": "N-"},
                    "set": {
                        "by": {"context": "actorId"},
                        "at": {"context": "submittedAt"},
                        "name": {"objectProperty": {"parameter": "item", "property": "name"}},
                    },
                }
            ],
        )
        create["submissionCriteria"] = {
            "all": [
                {
                    "op": "lte",
                    "left": {"context": "submittedAt"},
                    "right": {
                        "literal": (now + timedelta(seconds=120)).isoformat().replace("+00:00", "Z")
                    },
                    "failureMessage": "超过决定期限",
                },
                {
                    "op": "gte",
                    "left": {
                        "literal": (now + timedelta(seconds=150)).isoformat().replace("+00:00", "Z")
                    },
                    "right": {"context": "submittedAt"},
                    "failureMessage": "超过有效时间",
                },
            ]
        }
        scope = consumer_scope([source, target])
        scope["actionTypes"] = ["CreateNote"]
        assert action_visible(create, scope)
        scope["properties"]["SampleRecord"].remove("name")
        assert not action_visible(create, scope)
        profile.publish(draft([source, binding, target, create]))
        params = {"item": {"objectType": "SampleRecord", "primaryKey": 1}}
        path = "/actions/CreateNote"

        def preview():
            return success(profile.req("POST", path + "/preview", json={"parameters": params}))

        def submit(plan):
            return profile.req(
                "POST",
                path + "/proposals",
                json={"digest": plan["digest"], "previewId": plan["previewId"]},
            )

        error(
            profile.req(
                "POST",
                path + "/preview",
                json={
                    "parameters": {
                        **params,
                        "note": {"objectType": "Note", "primaryKey": "manual"},
                    }
                },
            ),
            422,
            "ACTION_PARAMETER_INVALID",
        )
        with ThreadPoolExecutor(2) as pool:
            a, b = list(pool.map(lambda _: preview(), range(2)))
        assert a["parameters"]["note"] != b["parameters"]["note"]
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "SampleRecord", 1, {"name": "已改名"})],
            idempotency_key="rename",
        )
        error(submit(a), 409, "ACTION_PREVIEW_STALE")
        plan, late_plan = preview(), preview()
        key = plan["parameters"]["note"]["primaryKey"]
        submit_time = now + timedelta(seconds=90)
        host.manager.clock = lambda: submit_time
        proposal = success(submit(plan), 201)
        submitted_at = submit_time.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        assert proposal["submittedAt"] == submitted_at
        assert proposal["submissionContext"]["submittedAt"] == submitted_at
        preview_at = plan["submissionContext"]["submittedAt"]
        assert preview_at != submitted_at and plan["changes"][0]["set"]["at"] == preview_at
        assert proposal["changes"][0]["set"]["at"] == submitted_at
        assert proposal["digest"] == plan["digest"] and key.startswith("N-")

        host.manager.clock = lambda: now + timedelta(seconds=180)
        refusal = error(submit(late_plan), 409, "ACTION_CRITERIA_CHANGED")
        assert refusal["details"] == [
            {"index": 0, "passed": False, "reason": "超过决定期限"},
            {"index": 1, "passed": False, "reason": "超过有效时间"},
        ]
        assert success(submit(plan), 201)["id"] == proposal["id"]
        assert success(profile.req("GET", "/action-proposals"))["total"] == 1
        approved = success(
            profile.req(
                "POST",
                f"/action-proposals/{proposal['id']}/review",
                role="reviewer",
                json={"decision": "approve", "digest": plan["digest"]},
            )
        )
        assert approved["status"] == "approved" and approved["submittedAt"] == submitted_at
        with store.transaction() as db:
            grant = insert_token(
                db,
                host.manager.clock,
                profile.name,
                "second-operator",
                "operator",
                {"actions:execute", "instances:read"},
                "human",
            )
        result = success(
            host.req(
                "POST",
                f"/api/v1/profiles/{profile.name}/action-proposals/{approved['id']}/execute",
                token=grant.secret,
                headers={"Idempotency-Key": "apply"},
                json={"digest": plan["digest"]},
            )
        )
        assert result["execution"]["actorId"] == "second-operator"
        row = success(profile.req("GET", "/objects/Note/" + key))["properties"]
        assert row == {
            "id": key,
            "name": "已改名",
            "by": plan["submissionContext"]["actorId"],
            "at": submitted_at,
        }
        assert row["by"] != result["execution"]["actorId"]
        assert "generatedPrimaryKey" in success(profile.req("GET", "/exports"))["yaml"]


def test_timed_preview_digest_binds_parameters_without_clock(tmp_path):
    with profile_host(tmp_path) as host:
        now = datetime.now(UTC).replace(microsecond=0)
        host.manager.clock = lambda: now
        profile = host.archive()
        note = object_doc("Note")
        note.update(editOnly=True, editsEnabled=True)
        recorded_at = property_doc("recordedAt", "Note")
        recorded_at["dataType"]["base"] = "timestamp"
        note["properties"].append(recorded_at)
        create = action(
            "CreateNote",
            {"note": "Note"},
            [
                {
                    "kind": "createObject",
                    "targetParameter": "note",
                    "set": {
                        "name": {"literal": "手动备注"},
                        "recordedAt": {"context": "submittedAt"},
                    },
                }
            ],
        )
        profile.publish(draft([note, create]))

        def preview(key):
            return success(
                profile.req(
                    "POST",
                    "/actions/CreateNote/preview",
                    json={"parameters": {"note": {"objectType": "Note", "primaryKey": key}}},
                )
            )

        initial = preview("N-1")
        host.manager.clock = lambda: now + timedelta(seconds=10)
        later = preview("N-1")
        assert initial["submissionContext"] != later["submissionContext"]
        assert initial["changes"] != later["changes"]
        assert initial["digest"] == later["digest"] != preview("N-2")["digest"]


def test_optional_relation_only_action_skips_without_clearing(tmp_path):
    with profile_host(tmp_path) as host:
        profile, _, _, _ = prepared(host)
        definition = action(
            "OptionalLinks",
            {"loan": "LoanRecord", "shelf": "Shelf", "branch": "LibraryBranch"},
            [
                {
                    "kind": "setForeignKey",
                    "linkType": "BranchLoans",
                    "ownerParameter": "loan",
                    "targetParameter": "branch",
                },
                {
                    "kind": "addLink",
                    "linkType": "LoanShelves",
                    "sourceParameter": "loan",
                    "targetParameter": "shelf",
                },
            ],
        )
        for param in definition["parameters"][1:]:
            param["required"] = False
        profile.publish(draft([definition], base=1))
        path = "/objects/LoanRecord/LN-100"
        before = success(profile.req("GET", path))["properties"]
        plan = success(
            profile.req(
                "POST",
                "/actions/OptionalLinks/preview",
                json={
                    "parameters": {
                        "loan": {"objectType": "LoanRecord", "primaryKey": "LN-100"},
                    }
                },
            )
        )
        assert plan["changes"] == [] and [s["index"] for s in plan["skippedRules"]] == [0, 1]
        approved = approve(profile, plan)
        assert success(command(profile, approved, "execute", "apply"))["status"] == "executed"
        assert success(command(profile, approved, "undo", "undo"))["status"] == "undone"
        assert success(profile.req("GET", path))["properties"] == before
