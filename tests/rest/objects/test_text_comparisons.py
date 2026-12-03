"""同一套查询规则用于普通对象、关联目标、接口和已保存的对象集。"""

import duckdb
import pytest

from server.kernel.objects.query_dsl import compile_filter
from tests.fixtures.bindings import foreign_map, object_map
from tests.fixtures.definitions import draft, link_doc, object_doc, property_doc
from tests.fixtures.http_host import success
from tests.rest.in_process import profile_host
from tests.rest.objects.test_interface_queries import implements, interface, slot
from tests.rest.objects.test_relation_filters import equals, relation


@pytest.mark.parametrize(
    ("array", "operator", "expected", "probe"),
    [
        (False, "eq", True, "名称(一),甲"),
        (False, "ne", False, "名称(一),甲"),
        (False, "contains", True, "(一)"),
        (False, "startsWith", True, "名称(一)"),
        (False, "in", True, ["别的名称", "名称(一),甲"]),
        (True, "eq", True, ["名称(一),甲"]),
        (True, "contains", True, "名称(一),甲"),
    ],
)
def test_compatibility_characters_compare_on_both_sides(array, operator, expected, probe):
    stored = "名称（一），甲"
    value = [stored] if array else stored
    properties = {"name": {"dataType": {"base": "string", "array": array}}}
    predicate = compile_filter({"op": operator, "property": "name", "value": probe}, properties)
    row = {"name": value}
    assert predicate(row) is expected
    assert row["name"] == value


def test_unicode_comparisons_on_related_interfaces_saved_sets_and_groups(tmp_path):
    path = tmp_path / "comparisons.duckdb"
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE subjects (id VARCHAR, name VARCHAR)")
        db.executemany(
            "INSERT INTO subjects VALUES (?, ?)",
            [("1", "名称（一），甲"), ("2", "名称(一),甲"), ("3", "乙：全角")],
        )
        db.execute("CREATE TABLE references_log AS SELECT 'R' id, '指向名称' name, '1' subject")
    with profile_host(tmp_path) as host:
        profile = host.archive()
        success(
            profile.req("POST", "/sources", json={"displayName": "来源", "path": str(path)}), 201
        )
        assets = success(profile.req("GET", "/assets"))["items"]
        assets = {item["locator"]["table"]: item["assetId"] for item in assets}
        subject, reference = object_doc("Subject"), object_doc("Reference")
        reference["properties"].append(property_doc("subjectId", "Reference"))
        subject["implements"] = [implements("SubjectLabel", {"caption": "name"})]
        link = link_doc("ReferenceSubject", "Reference", "Subject", "subject", "references")
        profile.publish(
            draft(
                [
                    subject,
                    reference,
                    interface("SubjectLabel", [slot("caption")]),
                    link,
                    foreign_map("ReferenceSubject", "Reference", "subjectId"),
                    object_map("Subject", assets["subjects"], {"id": "id", "name": "name"}),
                    object_map(
                        "Reference",
                        assets["references_log"],
                        {
                            "id": "id",
                            "name": "name",
                            "subjectId": "subject",
                        },
                    ),
                ]
            )
        )

        def search(endpoint, condition):
            return success(profile.req("POST", endpoint, json={"filter": condition}))["items"]

        refs = search(
            "/objects/Reference/search", relation("subject", equals("name", "名称(一),甲"))
        )
        assert [row["primaryKey"] for row in refs] == ["R"]
        projected = search("/interfaces/SubjectLabel/search", equals("caption", "乙:全角"))
        assert [row["properties"]["caption"] for row in projected] == ["乙：全角"]

        saved_body = {
            "objectType": "Subject",
            "name": "按名称",
            "query": {"filter": equals("name", "名称（一），甲")},
        }
        saved = success(
            profile.req(
                "POST",
                "/saved-object-sets",
                json=saved_body,
                headers={
                    "Idempotency-Key": "saved-name",
                },
            ),
            201,
        )
        loaded = success(profile.req("GET", f"/saved-object-sets/{saved['id']}"))
        assert (
            loaded["status"] == "ready"
            and loaded["query"]["filter"] == saved_body["query"]["filter"]
        )
        matched = search("/objects/Subject/search", loaded["query"]["filter"])
        assert [row["primaryKey"] for row in matched] == ["1", "2"]
        route = "/objects/Subject/search"
        first = success(profile.req("POST", route, json={**loaded["query"], "pageSize": 1}))
        second = success(
            profile.req(
                "POST",
                route,
                json={
                    "filter": equals("name", "名称(一),甲"),
                    "pageSize": 1,
                    "cursor": first["nextCursor"],
                },
            )
        )
        assert [result["items"][0]["primaryKey"] for result in (first, second)] == ["1", "2"]

        grouping = {
            "groupBy": ["name"],
            "metrics": [
                {"op": "count"},
                {"op": "countDistinct", "property": "name"},
            ],
        }
        groups = success(profile.req("POST", "/objects/Subject/aggregate", json=grouping))["groups"]
        assert groups[0]["key"] == ["乙：全角"] and groups[0]["values"] == [1, 1]
        assert groups[1]["key"] in (["名称（一），甲"], ["名称(一),甲"])
        assert groups[1]["values"] == [2, 1]
