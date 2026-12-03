"""验证HTTP 接口在临时档案中的行为。"""

from typing import Any

import pytest

from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.explorer import example
from tests.fixtures.http_host import error, success


@pytest.fixture
def search(live):
    fixture = example()
    profile = live.archive()
    load_assets(live.manager.open(profile.name), fixture["catalog"])
    profile.publish(draft(fixture["definitions"]))
    profile.publish(draft(fixture["bindings"], 1))

    def run(filter_tree):
        return profile.req(
            "POST",
            "/objects/LoanRequest/search",
            json={"filter": filter_tree, "select": ["id"], "pageSize": 50},
        )

    return run


def leaf(property_name: str, operator: str, value: Any) -> dict[str, Any]:
    return {"property": property_name, "op": operator, "value": value}


def test_nested_or_conditions_and_true_false_null_semantics(search):
    candidates = {
        "any": [
            leaf("id", "lte", 4),
            {
                "all": [
                    leaf("id", "gte", 8),
                    leaf("id", "lte", 10),
                    leaf("approved", "eq", True),
                ]
            },
        ]
    }
    results = [
        success(search({"all": [candidates, leaf("note", "isNull", is_null)]}))
        for is_null in (False, True)
    ]
    assert [[row["primaryKey"] for row in result["items"]] for result in results] == [
        [2, 4, 8, 10],
        [1, 3],
    ]
    assert [result["total"] for result in results] == [4, 2]
    assert all(result["nextCursor"] is None for result in results)


def test_public_filter_limits_reject_entire_query_instead_of_truncating(search):
    condition = leaf("id", "eq", 2)
    five_levels: dict[str, Any] = condition
    for operator in ("any", "all", "any", "all"):
        five_levels = {operator: [five_levels]}
    assert success(search(five_levels))["total"] == 1
    error(search({"any": [five_levels]}), 422, "QUERY_COMPLEXITY")

    conditions = [leaf("id", "eq", key) for key in range(1, 101)]
    assert success(search({"any": conditions[:-1]}))["total"] == 99
    error(search({"any": conditions}), 422, "QUERY_COMPLEXITY")

    error(search({"all": [condition, leaf("id", "gt", "invalid")]}), 422, "QUERY_VALUE_TYPE")
    error(search(leaf("note", "isNull", "false")), 422, "QUERY_VALUE_TYPE")
