import pytest

from server.kernel.governance.rules import semantic_role_findings
from tests.fixtures.definitions import object_doc, property_doc


@pytest.mark.parametrize(
    ("role", "base"),
    [
        ("sourceSystem", "string"),
        ("sourceRecordId", "string"),
        ("knowledgeTime", "timestamp"),
        ("occurredAt", "timestamp"),
        ("plannedAt", "date"),
        ("plannedAt", "timestamp"),
    ],
)
def test_role_requires_a_non_array_property_of_the_declared_type(role, base):
    obj = object_doc("Voucher")
    prop = obj["properties"][1]
    prop.update(semanticRole=role, dataType={"base": base, "array": False})
    assert semantic_role_findings(obj) == []
    for dtype in ({"base": base, "array": True}, {"base": "integer", "array": False}):
        prop["dataType"] = dtype
        (found,) = semantic_role_findings(obj)
        assert found["resourceRid"] == obj["rid"]
        assert found["path"] == "/properties/1/semanticRole"
        assert f"语义角色 {role} 需要" in found["message"]


def test_a_role_is_unique_per_type_and_knowledge_time_is_stored():
    obj = object_doc("Voucher")
    for name in ("logged", "later"):
        prop = property_doc(name, "Voucher")
        prop.update(semanticRole="knowledgeTime", dataType={"base": "timestamp", "array": False})
        obj["properties"].append(prop)
    obj["properties"][-1]["derived"] = {"function": "DerivedClock"}
    failures = semantic_role_findings(obj)
    assert {f["path"] for f in failures} == {"/properties/3/semanticRole"}
    assert {f["message"] for f in failures} == {
        "语义角色 knowledgeTime 在同一类型中只能指定一个属性",
        "同步时间不能由派生属性提供",
    }
