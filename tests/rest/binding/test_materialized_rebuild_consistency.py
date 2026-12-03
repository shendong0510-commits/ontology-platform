"""验证HTTP 接口在临时档案中的行为。"""

import json

from server.kernel import AuthContext
from server.kernel.binding.materialization import MaterializationService
from server.kernel.objects.object_edits import CreateObject, DeleteObject, ObjectEditService
from tests.fixtures.associations import examples
from tests.fixtures.bindings import object_map, typed_catalog
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.mcp_integration.test_protocol import issue
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.functions.test_derived_properties import fixture
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.objects.test_relation_edits import association, detail, keys, prepared, related
from tests.rest.ontology.test_column_sources import add_source, column_source


def test_format_two_ready_and_invalidated_publications_survive_upgrade(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        obj, binding, catalog = typed_catalog()
        binding["readMode"] = "materialized"
        other = object_doc("IndependentRecord")
        other["properties"][0]["dataType"]["base"] = "integer"
        other_map = object_map("IndependentRecord", "independent", {"id": "id", "name": "name"})
        other_map["readMode"] = "materialized"
        catalog["tables"].append({**catalog["tables"][0], "assetId": "independent"})
        load_assets(store, catalog)
        profile.publish(draft([obj, binding, other, other_map]))
        path = "/read-models/SampleRecord"
        original = success(profile.req("POST", path + "/build", json={}))
        untouched = success(profile.req("POST", "/read-models/IndependentRecord/build", json={}))
        change_source(store, "sample_records", "set-value", row=1, column="units", value=321)
        success(profile.req("GET", "/assets/sample_records/preview"))

        # inside each member or a per-row origin table.
        with store.transaction() as db:
            for row in db.execute("SELECT rowid,assets_json FROM read_model_members").fetchall():
                assets = json.loads(row["assets_json"])
                for asset in assets:
                    del asset["observation"]
                db.execute(
                    "UPDATE read_model_members SET assets_json=? WHERE rowid=?",
                    (json.dumps(assets), row["rowid"]),
                )
            db.execute("DROP TABLE read_model_origins")
            db.execute("DROP TABLE read_model_sync")
            for table in ("read_model_objects", "read_model_pairs"):
                db.execute(f"ALTER TABLE {table} DROP COLUMN end_generation")
            db.execute(
                "UPDATE profile_meta SET value='read-models.2' WHERE key='readModelFormatVersion'"
            )
        healthy = detail(profile, "IndependentRecord", 1)
        assert healthy["readContext"]["readModels"][0]["version"] == untouched["version"]
        status = success(profile.req("GET", path))
        assert not status["readable"] and status["lastSuccess"]["version"] == original["version"]
        error(profile.req("GET", "/objects/SampleRecord/1"), 409, "READ_MODEL_SOURCE_CHANGED")
        format_query = "SELECT value FROM profile_meta WHERE key='readModelFormatVersion'"
        with store.read() as db:
            assert db.execute(format_query).fetchone()[0] == "read-models.2"
        restored = success(profile.req("POST", path + "/refresh", json={}))
        assert restored["readable"] and restored["version"] != original["version"]
        assert detail(profile, "SampleRecord", 1)["properties"]["units"] == 321
        assert detail(profile, "IndependentRecord", 1)["title"] == healthy["title"]
        with store.read() as db:
            assert db.execute(format_query).fetchone()[0] == "read-models.4"


def test_refresh_replays_interleaved_edits_tombstones_generations_and_pairs(tmp_path):
    with profile_host(tmp_path) as host:
        profile, store, editor, ctx = prepared(host)
        order, shelf = "LoanRecord", "Shelf"
        editor.apply_edits(
            ctx,
            [
                DeleteObject(
                    objectType=name, primaryKey=key, expectedVersion=editor.version(ctx, name, key)
                )
                for name, key in [(order, "LN-200"), (shelf, "SH-200")]
            ],
            idempotency_key="delete-before-build",
        )
        editor.apply_edits(
            ctx,
            [
                CreateObject(
                    objectType=shelf,
                    primaryKey="SH-200",
                    expectedVersion=editor.version(ctx, shelf, "SH-200", expect_absent=True),
                    properties={"name": "新一代书架"},
                )
            ],
            idempotency_key="recreate-before-build",
        )
        profile.publish(
            {
                "base_version": 1,
                "summary": "整组关系切换到物化读取",
                "operations": [
                    replace_op({**b, "readMode": "materialized"})
                    for b in examples()["associationBindings"]
                ],
            }
        )
        path = "/read-models/" + order
        original = success(profile.req("POST", path + "/build", json={}))
        change_source(store, "loan_records", "set-value", column="status", value="来源已更新")
        source = store.assets_path.read_bytes()

        def edit_while_prepared(stage):
            assert stage == "read_model_candidate_prepared"
            editor.apply_edits(
                ctx,
                [
                    patch(editor, ctx, order, "LN-100", {"name": "候选构建后的编辑"}),
                    association(editor, ctx, "LN-100", "SH-100", "removeLink"),
                    association(editor, ctx, "LN-100", "SH-200", "addLink"),
                ],
                idempotency_key="write-between-prepare-and-publish",
            )
            assert detail(profile, order, "LN-100")["title"] == "候选构建后的编辑"
            assert keys(related(profile, order, "LN-100", "shelves")) == ["SH-200"]

        refreshed, _ = MaterializationService(store, fault_injector=edit_while_prepared).refresh(
            ctx, order
        )
        assert refreshed["version"] != original["version"]
        result = detail(profile, order, "LN-100")
        assert (result["title"], result["properties"]["status"]) == (
            "候选构建后的编辑",
            "来源已更新",
        )
        error(profile.req("GET", "/objects/LoanRecord/LN-200"), 404, "OBJECT_NOT_FOUND")
        [linked] = related(profile, order, "LN-100", "shelves")["items"]
        assert (linked["primaryKey"], linked["generation"], linked["title"]) == (
            "SH-200",
            1,
            "新一代书架",
        )
        assert keys(related(profile, shelf, "SH-200", "loans")) == ["LN-100"]
        assert store.assets_path.read_bytes() == source


def test_multisource_publication_retains_winners_times_and_edit_precedence(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, function, scope, catalog = fixture()
        low = column_source("forecast", "demand", "quantity", 1)
        high = column_source("confirmed", "demand", "confirmed_qty", 2)
        add_source(catalog, low, "decimal", [("BK-2", "200"), ("BK-1", "180")])
        add_source(catalog, high, "decimal", [("BK-2", None), ("BK-1", "220")])
        bindings[0]["columnSources"] = [high, low]
        for binding in bindings:
            binding["readMode"] = "materialized"
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([*docs, *bindings, function, scope]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        path = "/read-models/BookItem"
        initial = success(profile.req("POST", path + "/build", json={}))
        assert initial["asOf"] is None
        for key, quantity, winner in [("BK-1", "220", "confirmed"), ("BK-2", "200", "forecast")]:
            url = f"/objects/BookItem/{key}"
            public = success(consume(profile, grant, "GET", url, params={"select": "demand"}))
            assert public["properties"] == {"demand": quantity}
            context = public["readContext"]
            assert context["asOf"] is None and context["asOfBasis"] == "per_source"
            origin = public["provenance"]["propertySources"]["demand"]
            observations = {s["sourceRef"]: s for s in context["sourceObservations"]}
            assert set(origin) == {"kind", "sourceRef"}
            observed = observations[origin["sourceRef"]]
            assert observed["sourceUpdatedAt"] == "2026-10-19T09:00:00Z"
            assert observed["asOf"] == catalog["asOf"] and "assetId" not in observed
            internal = success(profile.req("GET", url, params={"select": "demand"}))
            assert internal["provenance"]["propertySources"]["demand"]["assetId"] == winner
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "BookItem", "BK-2", {"demand": "300"})],
            idempotency_key="override-supplement",
        )
        change_source(store, "confirmed", "set-value", row=0, column="confirmed_qty", value="400")
        change_source(store, "confirmed", "set-value", row=1, column="confirmed_qty", value="280")
        refreshed = success(profile.req("POST", path + "/refresh", json={}))
        assert refreshed["version"] != initial["version"]
        first = detail(profile, "BookItem", "BK-1")
        assert first["properties"]["demand"] == "280"
        assert first["provenance"]["propertySources"]["demand"]["assetId"] == "confirmed"
        second = detail(profile, "BookItem", "BK-2")
        assert second["properties"]["demand"] == "300"
        assert second["provenance"]["propertySources"]["demand"] == {"kind": "edit"}
