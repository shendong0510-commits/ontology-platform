"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel import AuthContext
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import foreign_map, library_bindings, object_map
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import AS_OF, NOTICE, draft, link_doc, object_doc, property_doc
from tests.fixtures.http_host import error, success
from tests.rest.objects.test_object_property_edits import patch


def test_http_relation_cursor_uses_both_effective_endpoints_and_only_related_dependencies(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    load_assets(store)
    change_source(store, "loan_records", "set-value", row=1, column="branch_id", value="BR-A")
    definitions, bindings = library_bindings()
    for definition in definitions:
        if definition["apiName"] in {"LoanRecord", "BookItem"}:
            definition["editsEnabled"] = True
    profile.publish(draft(definitions + bindings))
    editor = ObjectEditService(store)
    ctx = AuthContext(profile.operator)
    path = "/objects/LibraryBranch/BR-A/links/loans"

    def traverse(**params):
        return profile.req("GET", path, params=params)

    def asset_ids(data):
        return {asset["assetId"] for asset in data["readContext"]["assets"]}

    first = success(traverse(pageSize=1))
    assert [row["primaryKey"] for row in first["items"]] == ["LN-100"]
    assert first["total"] == 2 and first["nextCursor"]
    assert asset_ids(first) == {"branches", "loan_records"}
    assert set(first["readContext"]["bindingVersions"]) == {
        binding["rid"]
        for binding in bindings
        if binding["target"] in {"LibraryBranch", "LoanRecord", "BranchLoans"}
    }

    profile.publish(draft([object_doc("IndependentRecord")], 1))
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "BookItem", "BK-001", {"name": "与订单关系无关的编辑"})],
        idempotency_key="unrelated-edit",
    )
    change_source(store, "books", "set-value", column="name", value="另一来源已变化")
    second = success(traverse(pageSize=1, cursor=first["nextCursor"]))
    assert [row["primaryKey"] for row in second["items"]] == ["LN-200"]
    assert second["total"] == 2 and second["nextCursor"] is None
    assert second["readContext"]["ontologyVersion"] == 2
    assert (
        second["readContext"]["dependencyFingerprint"]
        == (first["readContext"]["dependencyFingerprint"])
    )

    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "LoanRecord", "LN-200", {"name": "关系结果中的当前订单名称"})],
        idempotency_key="related-edit",
    )
    error(traverse(pageSize=1, cursor=first["nextCursor"]), 409, "CURSOR_STALE")
    refreshed = success(traverse())
    related_row = refreshed["items"][1]
    object_detail = success(profile.req("GET", "/objects/LoanRecord/LN-200"))
    object_detail.pop("readContext")
    assert related_row == object_detail and related_row["title"] == "关系结果中的当前订单名称"

    # A two-step graph can reach the stale BookItem binding, a one-step graph cannot.
    graph = "/objects/LibraryBranch/BR-A/neighbors"
    one_step = success(profile.req("GET", graph, params={"depth": 1}))
    assert asset_ids(one_step) == {"branches", "loan_records"}
    assert one_step["skippedCount"] == 0
    two_steps = success(profile.req("GET", graph, params={"depth": 2}))
    assert asset_ids(two_steps) == {"branches", "loan_records", "books"}
    assert {node["primaryKey"] for node in two_steps["nodes"]} == {"BR-A", "LN-100", "LN-200"}
    assert [(item["apiName"], item["state"]) for item in two_steps["skippedSides"]] == [
        ("book", "stale")
    ]
    empty = success(profile.req("GET", "/objects/LibraryBranch/BR-B/links/loans"))
    assert empty["total"] == 0 and empty["items"] == []


def test_http_self_link_uses_cardinality_to_resolve_the_direction(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    kind = "Department"
    department = object_doc(kind)
    parent = property_doc("parentId", kind)
    parent["required"] = False
    department["properties"].append(parent)
    relation = link_doc("DepartmentHierarchy", kind, kind, "children", "parent")
    relation["sourceToTarget"]["cardinality"] = "MANY"
    relation["targetToSource"]["cardinality"] = "ONE"
    objects = object_map(kind, "departments", {"id": "id", "name": "name", "parentId": "parent_id"})
    edges = foreign_map("DepartmentHierarchy", kind, "parentId")
    table = {
        "assetId": "departments",
        "displayName": "示意部门",
        "description": NOTICE,
        "schemaVersion": 1,
        "dataVersion": 1,
        "updatedAt": AS_OF,
        "columns": [
            {
                "name": name,
                "dataType": {"base": "string", "array": False},
                "nullable": name == "parent_id",
            }
            for name in ("id", "name", "parent_id")
        ],
        "rows": [
            {"id": "HEAD", "name": "示意上级", "parent_id": None},
            {"id": "CHILD", "name": "示意下级", "parent_id": "HEAD"},
        ],
    }
    load_assets(
        store,
        {
            "formatVersion": "1.0",
            "catalogId": "self-link",
            "asOf": AS_OF,
            "notice": NOTICE,
            "tables": [table],
        },
    )
    profile.publish(draft([department, relation, objects, edges]))

    def traverse(key, side):
        return success(profile.req("GET", f"/objects/{kind}/{key}/links/{side}"))

    assert [row["primaryKey"] for row in traverse("HEAD", "children")["items"]] == ["CHILD"]
    assert [row["primaryKey"] for row in traverse("CHILD", "parent")["items"]] == ["HEAD"]
    assert traverse("HEAD", "parent")["total"] == 0
