"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel.objects.object_edits import CreateObject, DeleteObject
from tests.fixtures.associations import examples
from tests.fixtures.bindings import foreign_map, object_map
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft, link_doc, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_execution import command
from tests.rest.actions.test_relation_actions import action, approve, preview
from tests.rest.in_process import profile_host
from tests.rest.objects.test_relation_edits import association, detail, keys, prepared, related
from tests.rest.objects.test_relation_filters import equals, relation


def publish_reads(profile, virtual=()):
    mappings = examples()["associationBindings"]
    profile.publish(
        {
            "base_version": 1,
            "summary": "批准物化读取",
            "operations": [
                replace_op({**binding, "readMode": "materialized"})
                for binding in mappings
                if binding["target"] not in virtual
            ],
        }
    )
    return success(profile.req("POST", "/read-models/LoanRecord/build", json={}))


def test_action_changes_effective_objects_links_pages_aggregates_and_undo(tmp_path):
    with profile_host(tmp_path) as host:
        profile, store, _, _ = prepared(host)
        original = publish_reads(profile)
        source = store.assets_path.read_bytes()
        name = "LoanRecord"
        path = "/objects/LoanRecord/search"
        association_rule = {"linkType": "LoanShelves", "sourceParameter": "order"}
        move = action(
            "RerouteDelivery",
            {"order": name, "branch": "LibraryBranch", "old": "Shelf", "new": "Shelf"},
            [
                {
                    "kind": "modifyObject",
                    "targetParameter": "order",
                    "set": {"pagesRead": {"literal": "300"}},
                },
                {
                    "kind": "setForeignKey",
                    "linkType": "BranchLoans",
                    "ownerParameter": "order",
                    "targetParameter": "branch",
                },
                {"kind": "removeLink", **association_rule, "targetParameter": "old"},
                {"kind": "addLink", **association_rule, "targetParameter": "new"},
            ],
        )
        profile.publish(draft([move], base=2))
        page_query = {"pageSize": 1, "sort": [{"property": "pagesRead", "direction": "desc"}]}
        page = success(profile.req("POST", path, json=page_query))
        assert keys(page) == ["LN-200"]
        approved = approve(
            profile,
            success(
                preview(profile, move, order="LN-100", branch="BR-B", old="SH-100", new="SH-200")
            ),
        )
        receipt = success(command(profile, approved, "execute", "reroute"))
        assert receipt["status"] == "executed"
        item = detail(profile, name, "LN-100")
        assert item["properties"]["pagesRead"] == "300"
        assert item["provenance"]["editedProperties"] == ["branchId", "pagesRead"]
        assert item["readContext"]["readModels"][0]["version"] == original["version"]
        assert keys(related(profile, name, "LN-100", "shelves")) == ["SH-200"]
        assert keys(related(profile, "LibraryBranch", "BR-A", "loans")) == []
        error(
            profile.req("POST", path, json={**page_query, "cursor": page["nextCursor"]}),
            409,
            "CURSOR_STALE",
        )

        condition = relation("shelves", equals("id", "SH-200"))
        query = {**page_query, "filter": condition}
        first = success(profile.req("POST", path, json=query))
        second = success(profile.req("POST", path, json={**query, "cursor": first["nextCursor"]}))
        assert keys(first) + keys(second) == ["LN-100", "LN-200"] and first["total"] == 2
        aggregate = success(
            profile.req(
                "POST",
                "/objects/LoanRecord/aggregate",
                json={
                    "filter": condition,
                    "metrics": [{"op": "sum", "property": "pagesRead"}],
                },
            )
        )
        assert aggregate["groups"] == [{"key": [], "objectCount": 2, "values": ["500"]}]
        refreshed = success(profile.req("POST", "/read-models/LoanRecord/refresh", json={}))
        assert refreshed["version"] != original["version"]
        assert keys(related(profile, "Shelf", "SH-200", "loans")) == ["LN-100", "LN-200"]
        assert keys(related(profile, name, "LN-100", "branch")) == ["BR-B"]

        assert success(command(profile, approved, "undo", "restore"))["status"] == "undone"
        assert detail(profile, name, "LN-100")["properties"]["pagesRead"] == "100"
        assert keys(related(profile, name, "LN-100", "shelves")) == ["SH-100"]
        assert keys(related(profile, name, "LN-100", "branch")) == ["BR-A"]
        assert keys(success(profile.req("POST", path, json=query))) == ["LN-200"]
        assert store.assets_path.read_bytes() == source


def test_tombstone_and_next_generation_survive_refresh_with_virtual_link(tmp_path):
    with profile_host(tmp_path) as host:
        profile, store, editor, ctx = prepared(host)
        publish_reads(profile, virtual={"LoanShelves"})
        # This endpoint has a virtual association table and its own published object version.
        model = "/read-models/Shelf"
        success(profile.req("POST", model + "/build", json={}))
        key = "SH-100"
        add = association(editor, ctx, "LN-200", key, "addLink")
        editor.apply_edits(ctx, [add], idempotency_key="add-shelf")
        assert keys(related(profile, "Shelf", key, "loans")) == ["LN-100", "LN-200"]
        query = {"filter": relation("shelves", equals("id", key)), "pageSize": 1}
        path = "/objects/LoanRecord/search"
        page = success(profile.req("POST", path, json=query))
        assert page["total"] == 2
        target = {"objectType": "Shelf", "primaryKey": key}
        delete = DeleteObject(**target, expectedVersion=editor.version(ctx, "Shelf", key))
        editor.apply_edits(ctx, [delete], idempotency_key="delete")
        error(
            profile.req("POST", path, json={**query, "cursor": page["nextCursor"]}),
            409,
            "CURSOR_STALE",
        )
        assert keys(related(profile, "LoanRecord", "LN-100", "shelves")) == []
        change_source(store, "shelves", "set-value", row=0, column="name", value="来源已刷新")
        success(profile.req("POST", model + "/refresh", json={}))
        error(profile.req("GET", f"/objects/Shelf/{key}"), 404, "OBJECT_NOT_FOUND")
        create = CreateObject(
            **target,
            expectedVersion=editor.version(ctx, "Shelf", key, expect_absent=True),
            properties={"name": "重建的书架"},
        )
        editor.apply_edits(ctx, [create], idempotency_key="new-generation")
        success(profile.req("POST", model + "/refresh", json={}))
        created = detail(profile, "Shelf", key)
        assert created["generation"] == 1 and created["title"] == "重建的书架"
        # The source pair follows the key. The earlier edited pair addressed generation zero.
        assert keys(related(profile, "Shelf", key, "loans")) == ["LN-100"]


def test_recreated_primary_key_foreign_key_matches_reverse_filter(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        owner, target = "ShelfLabel", "Shelf"
        link = link_doc("LabelShelf", owner, target, "shelf", "labels")
        bindings = [
            object_map(name, "shelves", {"id": "id", "name": "name"}) for name in (owner, target)
        ] + [foreign_map(link["apiName"], owner, "id")]
        delete = action(
            "DeleteLabel",
            {"label": owner},
            [
                {"kind": "deleteObject", "targetParameter": "label"},
            ],
        )
        create = action(
            "CreateLabel",
            {"label": owner},
            [
                {
                    "kind": "createObject",
                    "targetParameter": "label",
                    "set": {"name": {"literal": "重建"}},
                },
            ],
        )
        profile.publish(
            draft(
                [
                    {**object_doc(owner), "editsEnabled": True},
                    object_doc(target),
                    link,
                    delete,
                    create,
                    *[{**binding, "readMode": "materialized"} for binding in bindings],
                ]
            )
        )
        success(profile.req("POST", "/read-models/Shelf/build", json={}))
        key = "SH-100"
        query = {"filter": relation("labels", equals("id", key))}
        for definition, expected in [(delete, []), (create, [key])]:
            plan = approve(profile, success(preview(profile, definition, label=key)))
            success(command(profile, plan, "execute", definition["apiName"]))
            assert keys(related(profile, target, key, "labels")) == expected
            assert (
                keys(success(profile.req("POST", "/objects/Shelf/search", json=query))) == expected
            )
