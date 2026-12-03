"""验证HTTP 接口在临时档案中的行为。"""

import json

from server.kernel import AuthContext
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_execution import command
from tests.rest.actions.test_function_rule_actions import approve, library_documents, preview
from tests.rest.functions.test_derived_properties import fixture as derived_fixture
from tests.rest.functions.test_function_relations import CUTOFF
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch


def test_failed_publication_blocks_function_action_until_recovery(tmp_path):
    name = "ReviewReadingAlert"
    docs = library_documents("ReadingAlert", name, "PagesExceedLimit")
    binding = next(doc for doc in docs if doc["kind"] == "binding")
    binding["readMode"] = "materialized"
    params = {"alert": {"objectType": "ReadingAlert", "primaryKey": "AL-001"}}
    model = "/read-models/ReadingAlert"
    detail = "/objects/ReadingAlert/AL-001"
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        profile.publish(draft(docs))
        initial = success(profile.req("POST", model + "/build", json={}))
        approved = approve(profile, preview(profile, name, **params))
        logs = f"/action-proposals/{approved['id']}/logs"

        change_source(
            store, binding["assetId"], "duplicate-key", column=binding["primaryKey"]["column"]
        )
        error(profile.req("POST", model + "/refresh", json={}), 409, "READ_MODEL_REFRESH_FAILED")
        blocked = error(profile.req("GET", detail), 409, "READ_MODEL_REFRESH_FAILED")
        for response in (
            profile.req("POST", f"/actions/{name}/preview", json={"parameters": params}),
            command(profile, approved, "execute", "try-old"),
        ):
            assert error(response, 409, "READ_MODEL_REFRESH_FAILED") == blocked
        assert success(profile.req("GET", logs))["items"] == []

        change_source(store, binding["assetId"], "reset-table")
        error(command(profile, approved, "execute", "try-old"), 409, "READ_MODEL_REFRESH_FAILED")
        restored = success(profile.req("POST", model + "/refresh", json={}))
        assert restored["readable"] and restored["version"] != initial["version"]
        error(command(profile, approved, "execute", "try-old"), 409, "ACTION_PREVIEW_STALE")
        assert success(profile.req("GET", logs))["items"] == []
        assert success(profile.req("GET", detail))["properties"]["status"] == "open"
        fresh = approve(profile, preview(profile, name, **params))
        done = success(command(profile, fresh, "execute", "triage"))
        assert done["execution"]["function"]["result"] is True
        assert success(profile.req("GET", detail))["properties"]["status"] == "escalated"


def test_derived_value_recomputes_from_materialized_relation_edits(tmp_path, monkeypatch):
    docs, bindings, fn, scope, catalog = derived_fixture()
    for binding in bindings:
        binding["readMode"] = "materialized"
    deliveries = next(t["rows"] for t in catalog["tables"] if t["assetId"] == "deliveries")
    deliveries.append({**deliveries[0], "id": "D-2", "book": "BK-2"})
    # Count and sum each read BK-1's one edge. Edits must not charge the unrelated BK-2 edge.
    monkeypatch.setattr("server.kernel.functions.function_relations.MAX_RELATION_FILTER_PAIRS", 2)
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([*docs, *bindings, fn, scope]))
        model = "/read-models/BookItem"
        detail = "/objects/BookItem/BK-1"
        initial = success(profile.req("POST", model + "/build", json={}))
        assert success(profile.req("GET", detail))["derived"]["alert"]["value"] == "100"
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_patches(
            ctx, [patch(editor, ctx, "Delivery", "D-1", {"eta": CUTOFF})], idempotency_key="arrive"
        )
        assert success(profile.req("GET", detail))["properties"]["alert"] == "20"
        refreshed = success(profile.req("POST", model + "/refresh", json={}))
        assert refreshed["version"] != initial["version"]
        proof = success(profile.req("GET", detail))["derived"]["alert"]
        assert proof["value"] == "20"
        assert proof["implementation"]["implementationVersion"] == "1.0.0"
        with store.read() as db:
            rows = list(
                db.execute(
                    "SELECT values_json FROM read_model_objects WHERE binding_rid=?",
                    (next(b["rid"] for b in bindings if b["target"] == "BookItem"),),
                )
            )
        assert rows and all("alert" not in json.loads(row[0]) for row in rows)
