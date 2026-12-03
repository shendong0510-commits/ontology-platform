"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from server.kernel import AuthContext
from server.kernel.functions.trusted_registry import REGISTRY
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, replace_op
from tests.fixtures.functions import library_documents
from tests.fixtures.http_host import error, success
from tests.fixtures.trusted import BRANCH_BUNDLES
from tests.rest.actions.test_action_execution import command
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.ontology.test_shared_properties import reject_validation


def preview(profile, action, **parameters):
    return success(
        profile.req("POST", f"/actions/{action}/preview", json={"parameters": parameters})
    )


def submit(profile, plan):
    return profile.req(
        "POST",
        f"/actions/{plan['actionType']}/proposals",
        json={"previewId": plan["previewId"], "digest": plan["digest"]},
    )


def approve(profile, plan):
    proposal = success(submit(profile, plan), 201)
    return success(
        profile.req(
            "POST",
            f"/action-proposals/{proposal['id']}/review",
            role="reviewer",
            json={"decision": "approve", "digest": proposal["digest"]},
        )
    )


def test_function_action_plans_rechecks_and_compensates(tmp_path):
    name = "ReviewReadingAlert"
    docs = library_documents("ReadingAlert", name, "PagesExceedLimit")
    action = next(d for d in docs if d["kind"] == "actionType")
    function = next(d for d in docs if d["kind"] == "functionSignature")
    params = {"alert": {"objectType": "ReadingAlert", "primaryKey": "AL-001"}}
    path = "/objects/ReadingAlert/AL-001"
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        profile.publish(draft(docs))
        plan = preview(profile, name, **params)
        assert plan["function"]["result"] is True
        assert plan["function"]["implementation"]["implementationVersion"] == "1.0.0"
        assert plan["function"]["inputs"]["properties"] == {"pageCount": "100"}
        assert plan["changes"][0]["after"] == "escalated"
        other = preview(profile, name, threshold="100", **params)
        assert other["digest"] != plan["digest"] and other["changes"][0]["after"] == "monitoring"
        assert success(profile.req("GET", path))["properties"]["status"] == "open"
        approved = approve(profile, plan)
        done = success(command(profile, approved, "execute", "triage"))
        assert done["execution"]["function"] == plan["function"]
        assert success(profile.req("GET", path))["properties"]["status"] == "escalated"
        assert not preview(profile, name, **params)["submittable"]
        undone = success(command(profile, approved, "undo", "undo-triage"))
        assert undone["undo"]["changes"][0]["after"] == "open"
        assert success(profile.req("GET", path))["properties"]["status"] == "open"

        old = preview(profile, name, **params)
        waiting = approve(profile, preview(profile, name, **params))
        changed = {
            **function,
            "implementationVersion": "2.0.0",
            "expression": {"op": "literal", "base": "boolean", "value": False},
        }
        profile.publish(
            {
                "summary": "发布第二版阈值算法",
                "base_version": 1,
                "operations": [replace_op(changed)],
            }
        )
        error(submit(profile, old), 409, "ACTION_PREVIEW_STALE")
        error(command(profile, waiting, "execute", "stale-triage"), 409, "ACTION_PREVIEW_STALE")
        rebound = preview(profile, name, **params)["function"]
        assert rebound["implementation"]["implementationVersion"] == "1.0.0"
        assert rebound["result"] is True and rebound["activeImplementationVersion"] == "2.0.0"

        for rule_update, code in [
            (
                [*action["rules"], {"kind": "deleteObject", "targetParameter": "alert"}],
                "ACTION_RULE_INVALID",
            ),
            (
                [{**action["rules"][0], "implementationVersion": "4.0.0"}],
                "ACTION_REFERENCE_INVALID",
            ),
        ]:
            change = success(
                profile.req(
                    "POST",
                    "/changesets",
                    json={
                        "base_version": 2,
                        "summary": "检查无效行动",
                        "operations": [replace_op({**action, "rules": rule_update})],
                    },
                ),
                201,
            )
            assert reject_validation(profile, change, "ACTION_RULE_CONTRACT")[0]["code"] == code


def test_trusted_action_rechecks_related_inputs_and_installed_package(
    tmp_path, monkeypatch, registered_bundles
):
    docs = library_documents(
        "LibraryBranch", "LoanRecord", "BranchLoans", "WorkNote", "BranchOpenLoanBundles"
    )
    order = next(d for d in docs if d["apiName"] == "WorkNote")
    order["editsEnabled"] = True
    function = next(d for d in docs if d["kind"] == "functionSignature")
    action = {
        **common("actionType", "PlanPackingWork"),
        "parameters": [
            *deepcopy(function["parameters"]),
            {
                "apiName": "work",
                "required": True,
                "dataType": {"base": "objectRef", "objectType": "WorkNote", "array": False},
            },
        ],
        "rules": [
            {
                "kind": "function",
                "function": function["apiName"],
                "implementationVersion": "1.0.0",
                "arguments": {"branch": "branch"},
                "targetParameter": "work",
                "property": "plannedPages",
            }
        ],
        "submissionCriteria": {"all": []},
    }
    params = {
        "branch": {"objectType": "LibraryBranch", "primaryKey": "BR-A"},
        "work": {"objectType": "WorkNote", "primaryKey": "WN-100"},
    }
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        profile.publish(draft([*docs, action]))
        plan = preview(profile, action["apiName"], **params)
        assert plan["changes"][0]["after"] == 10
        assert plan["function"]["relationReads"][0]["matchedCount"] == 1
        approved = approve(profile, plan)
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "LoanRecord", "LN-100", {"pagesRead": "99"})],
            idempotency_key="update-function-input",
        )
        error(command(profile, approved, "execute", "old-input"), 409, "ACTION_PREVIEW_STALE")
        fresh = preview(profile, action["apiName"], **params)
        assert fresh["function"]["result"] == 10 and fresh["digest"] != plan["digest"]
        over_budget = approve(profile, fresh)
        with monkeypatch.context() as limited:
            limited.setattr(
                "server.kernel.functions.function_relations.MAX_FUNCTION_RELATED_OBJECTS", 0
            )
            listing = success(profile.req("GET", "/action-proposals"))
            expired = next(p for p in listing["items"] if p["id"] == over_budget["id"])
            assert expired["status"] == "expired"
            assert expired["staleReason"]["code"] == "FUNCTION_BUDGET_EXCEEDED"
        fresh = preview(profile, action["apiName"], **params)
        approved = approve(profile, fresh)
        monkeypatch.delitem(REGISTRY, (BRANCH_BUNDLES.id, BRANCH_BUNDLES.version))
        error(command(profile, approved, "execute", "missing-code"), 409, "ACTION_PREVIEW_STALE")
