"""验证说明提示的级别、图标枚举及升级前批准的摘要重验。"""

from server.kernel import OntologyService
from server.kernel.governance.rules import RuleRegistry
from server.kernel.ontology.models import ObjectType
from tests.fixtures.definitions import draft, object_doc
from tests.kernel.conftest import approve


def test_pre_upgrade_approval_and_advisory_only_properties(env):
    obj = object_doc("Record")
    obj["properties"][0]["description"] = ""
    cs = env.service.create_changeset(env.operator, draft([obj]))
    env.service.registry = RuleRegistry(legacy_quality=True)
    approved = approve(env, cs)
    assert {r["id"] for r in approved["ledger"] if r["status"] == "failed"} >= {
        "DOC_MISSING",
        "ISOLATED_TYPE",
    }
    restarted = OntologyService(env.manager.open("empty"))
    receipt = restarted.merge(env.reviewer, cs["id"], {"digest": approved["digest"]})
    assert receipt["digest"] == approved["digest"]
    new = object_doc("Volume")
    new["properties"][1]["description"] = ""
    cs = restarted.create_changeset(env.operator, draft([new], base=1))
    report = restarted.validate(env.operator, cs["id"], cs["revision"])
    failed = {r["id"]: r for r in report["ledger"] if r["status"] == "failed"}
    assert "DOC_MISSING" not in failed
    assert (
        failed["PROPERTY_DOC_MISSING"]["severity"]
        == failed["ISOLATED_TYPE"]["severity"]
        == "Advisory"
    )
    assert all(f["message"] == "缺少说明" for f in failed["PROPERTY_DOC_MISSING"]["findings"])
    assert "icon" not in ObjectType.model_validate(obj).model_dump()
    for icon in (
        "truck shop box map-marker route calendar time clipboard barcode timeline-events "
        "inbox endorsed predictive-analysis wrench issue flag"
    ).split():
        assert ObjectType.model_validate({**obj, "icon": icon}).model_dump()["icon"] == icon
