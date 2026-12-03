"""验证HTTP 接口在临时档案中的行为。"""

from tests.fixtures.definitions import common, draft
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_execution import command
from tests.rest.in_process import profile_host
from tests.rest.objects.test_relation_edits import association, prepared


def test_relation_touch_expires_approval_and_neighbor_reads_new_execution(tmp_path):
    with profile_host(tmp_path) as host:
        profile, _, editor, ctx = prepared(host)
        action = {
            **common("actionType", "ConfirmLoanRecord"),
            "parameters": [
                {
                    "apiName": "order",
                    "required": True,
                    "dataType": {
                        "base": "objectRef",
                        "array": False,
                        "objectType": "LoanRecord",
                    },
                }
            ],
            "rules": [
                {
                    "kind": "modifyObject",
                    "targetParameter": "order",
                    "set": {"status": {"literal": "已核对"}},
                }
            ],
            "submissionCriteria": {"all": []},
        }
        profile.publish(draft([action], base=1))
        params = {"order": {"objectType": "LoanRecord", "primaryKey": "LN-100"}}

        def approve():
            path = "/actions/ConfirmLoanRecord"
            preview = success(profile.req("POST", path + "/preview", json={"parameters": params}))
            submitted = success(
                profile.req(
                    "POST",
                    path + "/proposals",
                    json={"previewId": preview["previewId"], "digest": preview["digest"]},
                ),
                201,
            )
            return success(
                profile.req(
                    "POST",
                    f"/action-proposals/{submitted['id']}/review",
                    role="reviewer",
                    json={"digest": submitted["digest"], "decision": "approve"},
                )
            )

        approved = approve()
        link = association(editor, ctx, "LN-100", "SH-200", "addLink")
        editor.apply_edits(ctx, [link], idempotency_key="add-shelf")
        stale = error(command(profile, approved, "execute", "old"), 409, "ACTION_PREVIEW_STALE")
        assert stale["details"][0]["code"] == "ACTION_OBJECT_CHANGED"

        success(command(profile, approve(), "execute", "fresh"))
        graph = success(profile.req("GET", "/objects/Shelf/SH-200/neighbors?depth=1"))
        order = next(n for n in graph["nodes"] if n["primaryKey"] == "LN-100")
        assert order["properties"]["status"] == "已核对"
