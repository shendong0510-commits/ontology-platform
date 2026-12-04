from copy import deepcopy

from server.kernel.ontology.yaml_codec import loads
from tests.fixtures.definitions import draft, object_doc, replace_op
from tests.fixtures.http_host import success
from tests.rest.governance.test_history_restore import confirm, preview, selection
from tests.rest.in_process import profile_host


def test_semantic_role_round_trips_through_yaml_and_reviewed_history(tmp_path):
    with profile_host(tmp_path) as host:
        p = host.archive()
        obj = object_doc("Voucher")
        obj["properties"][1]["semanticRole"] = "sourceRecordId"
        p.publish(draft([obj]))
        exported = success(p.req("GET", "/exports"))
        restored = loads(exported["yaml"])["ontology"]["objectTypes"][0]
        assert restored["properties"][1]["semanticRole"] == "sourceRecordId"
        assert "semanticRole" not in restored["properties"][0]
        imported = success(
            p.req("POST", "/imports", json={"yaml": exported["yaml"], "base_version": 1}), 201
        )
        assert imported["noOp"]
        changed = deepcopy(obj)
        changed["properties"][1].pop("semanticRole")
        p.publish(
            {
                "base_version": 1,
                "summary": "取消原始记录号标注",
                "operations": [replace_op(changed)],
            }
        )
        plan = success(preview(p, selection(obj)))
        assert plan["valid"] and not plan["noOp"]
        cs = success(confirm(p, plan), 201)["changeSet"]
        proposal, report = p.approve(cs)
        success(
            p.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 2, "digest": report["digest"]},
            )
        )
        current = success(p.req("GET", "/metadata/resources/" + obj["rid"]))
        assert current["version"] == 3
        assert current["properties"][1]["semanticRole"] == "sourceRecordId"


def test_editor_can_map_publication_findings_to_the_exact_property(tmp_path):
    with profile_host(tmp_path) as host:
        p = host.archive()
        obj = object_doc("Voucher")
        obj["properties"][1]["semanticRole"] = "knowledgeTime"
        cs = success(p.req("POST", "/changesets", json=draft([obj])), 201)
        response = p.req(
            "POST",
            f"/changesets/{cs['id']}/validate",
            json={"base_version": 0, "revision": cs["revision"]},
        )
        assert response.status_code == 422
        error = response.json()["error"]
        assert error["code"] == "VALIDATION_FAILED"
        ledger = error["details"][0]["ledger"]
        rule = next(item for item in ledger if item["id"] == "TYPE_SUPPORTED")
        (issue,) = rule["findings"]
        assert (issue["resourceRid"], issue["path"], issue["message"]) == (
            obj["rid"],
            "/properties/1/semanticRole",
            "语义角色 knowledgeTime 需要 timestamp 属性",
        )
