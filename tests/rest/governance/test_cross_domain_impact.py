"""验证HTTP 接口在临时档案中的行为。"""

from tests.fixtures.bindings import consumer_scope
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, link_doc, object_doc
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_function_rule_actions import library_documents
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host
from tests.rest.objects.test_interface_queries import implements, interface, slot
from tests.rest.ontology.test_shared_properties import attach, code, shared_code
from tests.rest.ontology.test_value_types import pin, value_type


def test_cross_domain_impact_explains_repair_fields_and_groups(tmp_path):
    docs = library_documents("ReadingAlert", "PagesExceedLimit", "ReviewReadingAlert")
    alert = next(d for d in docs if d["kind"] == "objectType")
    common_code = value_type("BusinessCode", "string", {})
    shared = {**shared_code(), "valueType": pin(common_code)}
    prop = code(alert)
    prop.update(attach(prop, shared), valueType=pin(common_code))
    contract = interface("CodedRecord", [attach(slot("code"), shared)])
    contract["properties"][0]["valueType"] = pin(common_code)
    alert["implements"] = [implements("CodedRecord", {"code": "code"})]
    planner = object_doc("Planner")
    link = link_doc("ReadingPlanner", "ReadingAlert", "Planner", "planner", "events")
    groups = [
        {**common("typeGroup", name), "members": members, "color": "#123456", "displayOrder": i}
        for i, (name, members) in enumerate(
            [("Circulation", ["ReadingAlert", "Planner"]), ("Collections", ["ReadingAlert"])]
        )
    ]
    scope = consumer_scope([alert])
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        profile.publish(
            draft([*docs, *groups, common_code, shared, contract, planner, link, scope])
        )

        def impact(resource):
            return success(profile.req("GET", f"/metadata/resources/{resource['rid']}/impact"))

        result = impact(shared)
        nodes = {n["apiName"]: n for n in result["nodes"]}
        expected = sorted(g["rid"] for g in groups)
        for name in (
            "CommonBusinessCode",
            "CodedRecord",
            "ReadingAlert",
            "ReadingPlanner",
            "PagesExceedLimit",
            "ReviewReadingAlert",
        ):
            assert nodes[name]["domainRids"] == expected
        assert nodes["ReadingAlert"]["distance"] == 1
        assert nodes["ReviewReadingAlert"]["distance"] >= 2
        locations = {n["resourceRid"]: n for n in result["paths"]}
        current = nodes["ReviewReadingAlert"]["rid"]
        while current != shared["rid"]:
            step = locations[current]
            edge = result["edges"][step["edgeIndex"]]
            assert (edge["sourceRid"], edge["targetRid"]) == (current, step["nextRid"])
            if current == alert["rid"]:
                assert edge["fieldPath"] == f"/properties/{prop['rid']}/sharedPropertyType"
            current = step["nextRid"]
        assert any(e["fieldPath"] == "/rules/0/function" for e in result["edges"])
        assert any(e["targetVersion"] == "1.0.0" for e in impact(common_code)["edges"])
        gates = result["dataGates"]
        assert gates["metadata"]["bindingRids"] == []
        assert (
            next(d["rid"] for d in docs if d["kind"] == "binding")
            in (gates["structural"]["bindingRids"])
        )
        token = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "consumer",
                    "scopeRid": scope["rid"],
                    "operations": ["metadata:read"],
                },
            ),
            201,
        )
        error(
            consume(profile, token, "GET", f"/metadata/resources/{shared['rid']}/impact"),
            403,
            "OPERATION_FORBIDDEN",
        )
