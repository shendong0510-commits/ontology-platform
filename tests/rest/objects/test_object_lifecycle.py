"""验证HTTP 接口在临时档案中的行为。"""

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.objects.object_edits import CreateObject, DeleteObject, ObjectEditService
from server.mcp.contracts import ObjectData
from tests.fixtures.bindings import consumer_scope, foreign_map, object_map
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import (
    AS_OF,
    NOTICE,
    draft,
    link_doc,
    object_doc,
    property_doc,
    replace_op,
)
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume, recheck
from tests.rest.objects.test_object_property_edits import patch


def test_http_object_generations_validate_legacy_edit_upgrade(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    ctx = AuthContext(profile.operator)
    name, ref_type = "LifecycleItem", "RelatedItem"
    item = {**object_doc(name, title="col1"), "editsEnabled": True}
    for field in ("col2", "col3"):
        item["properties"].append(property_doc(field, name))
    for prop in item["properties"]:
        prop["required"] = prop["apiName"] == "id"
    ref = object_doc(ref_type)
    ref["properties"].append(property_doc("itemId", ref_type))
    link = link_doc("ItemReferences", name, ref_type, "references", "item")
    link["sourceToTarget"]["cardinality"] = "MANY"
    link["targetToSource"]["cardinality"] = "ONE"
    item_bind = object_map(
        name, "items", {field: field for field in ("id", "col1", "col2", "col3")}, title="col1"
    )
    ref_bind = object_map(ref_type, "refs", {"id": "id", "name": "name", "itemId": "item_id"})
    link_bind = foreign_map("ItemReferences", ref_type, "itemId")
    source_row = {"id": "pk1", "col1": "newVal1", "col2": "val2", "col3": None}

    def asset(asset_id, row):
        return {
            "assetId": asset_id,
            "displayName": "示意来源",
            "description": NOTICE,
            "schemaVersion": 1,
            "dataVersion": 1,
            "updatedAt": AS_OF,
            "columns": [
                {
                    "name": field,
                    "dataType": {"base": "string", "array": False},
                    "nullable": field.startswith("col"),
                }
                for field in row
            ],
            "rows": [row],
        }

    load_assets(
        store,
        {
            "formatVersion": "1.0",
            "catalogId": "lifecycle-sample",
            "asOf": AS_OF,
            "notice": NOTICE,
            "tables": [
                asset("items", source_row),
                asset("refs", {"id": "ref1", "name": "示意引用", "item_id": "pk1"}),
            ],
        },
    )
    profile.publish(draft([item, ref, link, item_bind, ref_bind, link_bind]))
    invalid = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 1,
                "summary": "尝试把已启用来源的类型设为仅编辑",
                "operations": [replace_op({**item, "editOnly": True})],
            },
        ),
        201,
    )
    rejected = error(
        profile.req(
            "POST",
            f"/changesets/{invalid['id']}/validate",
            json={"base_version": 1, "revision": invalid["revision"]},
        ),
        422,
        "VALIDATION_FAILED",
    )
    rule = next(r for r in rejected["details"][0]["ledger"] if r["id"] == "BIND_TARGET_EXISTS")
    assert rule["status"] == "failed"
    assert "仅编辑类型不能同时启用来源挂接" in rule["findings"][0]["message"]
    detail_path = f"/objects/{name}/pk1"
    link_path = f"/objects/{ref_type}/ref1/links/item"
    editor = ObjectEditService(store)

    def observe(expected, generation=None):
        result = success(profile.req("GET", detail_path))
        assert result["properties"] == {"id": "pk1", **expected}
        assert result.get("generation") == generation
        return result

    def missing():
        error(profile.req("GET", detail_path), 404, "OBJECT_NOT_FOUND")

    def delete(service):
        return DeleteObject(
            objectType=name, primaryKey="pk1", expectedVersion=service.version(ctx, name, "pk1")
        )

    # Predecessor's source patch and identical idempotency receipt in its v1 table layout.
    old_patch = patch(editor, ctx, name, "pk1", {"col2": "newVal2"})
    receipt = editor.apply_patches(ctx, [old_patch], idempotency_key="legacy-patch")
    with store.transaction() as db:
        db.execute("ALTER TABLE object_property_edits DROP COLUMN state")
        db.execute("ALTER TABLE object_property_edits DROP COLUMN generation")
        db.execute(
            "UPDATE profile_meta SET value='object-edits.1' WHERE key='objectEditFormatVersion'"
        )
    before_delete = {"col1": "newVal1", "col2": "newVal2", "col3": None}
    observe(before_delete)
    assert editor.apply_patches(ctx, [old_patch], idempotency_key="legacy-patch") == receipt
    first_delete = delete(editor)

    def fail(point):
        if point == "after_object_patch":
            raise RuntimeError("首次迁移后截断")

    faulty = ObjectEditService(store, fault_injector=fail)
    with pytest.raises(RuntimeError, match="首次迁移后截断"):
        faulty.apply_edits(ctx, [first_delete], idempotency_key="t7")
    observe(before_delete)
    with store.read() as db:
        assert (
            db.execute(
                "SELECT value FROM profile_meta WHERE key='objectEditFormatVersion'"
            ).fetchone()[0]
            == "object-edits.1"
        )
        columns = {
            column["name"] for column in db.execute("PRAGMA table_info(object_property_edits)")
        }
        assert {"state", "generation"}.isdisjoint(columns)

    # T7: delete an edited source row. Both the idempotency entry and migration commit once.
    asset_bytes = store.assets_path.read_bytes()
    tombstone = editor.apply_edits(ctx, [first_delete], idempotency_key="t7")
    assert editor.apply_edits(ctx, [first_delete], idempotency_key="t7") == tombstone
    missing()
    assert success(profile.req("GET", link_path))["total"] == 0
    assert store.assets_path.read_bytes() == asset_bytes

    # T8: a source update does not reinstate a tombstoned object.
    change_source(store, "items", "set-value", column="col1", value="sourceChanged")
    assert recheck(profile, item_bind)["valid"]
    assert recheck(profile, link_bind)["valid"]
    missing()

    # T9: recreate from the new request only, with a new generation.
    create = CreateObject(
        objectType=name,
        primaryKey="pk1",
        expectedVersion=editor.version(ctx, name, "pk1", expect_absent=True),
        properties={"col3": "val3"},
    )
    editor.apply_edits(ctx, [create], idempotency_key="t9")
    result = observe({"col1": None, "col2": None, "col3": "val3"}, 1)
    assert result["provenance"] == {"editedProperties": ["col3"]}
    related = success(profile.req("GET", link_path))["items"][0]
    result.pop("readContext")
    assert related == result
    search = success(profile.req("POST", f"/objects/{name}/search", json={}))
    assert search["items"] == [result] and search["total"] == 1

    # T10: later source values have no effect on user-created state.
    change_source(store, "items", "set-value", column="col2", value="sourceCol2")
    change_source(store, "items", "set-value", column="col3", value="sourceCol3")
    assert recheck(profile, item_bind)["valid"]
    observe({"col1": None, "col2": None, "col3": "val3"}, 1)

    # T11: edit a property in the current generation without inheriting old fields.
    editor.apply_patches(
        ctx, [patch(editor, ctx, name, "pk1", {"col2": "newVal22"})], idempotency_key="t11"
    )
    after_patch = {"col1": None, "col2": "newVal22", "col3": "val3"}
    observe(after_patch, 1)
    assert editor.apply_patches(ctx, [old_patch], idempotency_key="legacy-patch") == receipt

    # T12: the source row can disappear and the current generation still reads after restart.
    change_source(store, "items", "clear-table")
    assert recheck(profile, item_bind)["state"] == "empty"
    live.stop()
    live.start()
    observe(after_patch, 1)

    # T13–T14: delete after source return. A stale patch cannot revive the object.
    change_source(store, "items", "append-row", value=source_row)
    assert recheck(profile, item_bind)["valid"]
    current_editor = ObjectEditService(live.manager.open(profile.name))
    not_allowed = patch(current_editor, ctx, name, "pk1", {"col2": "another"})
    current_editor.apply_edits(ctx, [delete(current_editor)], idempotency_key="t13")
    missing()
    with pytest.raises(DomainError) as absent:
        current_editor.apply_patches(ctx, [not_allowed], idempotency_key="t14")
    assert absent.value.code == "OBJECT_NOT_FOUND"
    missing()
    with store.read() as db:
        assert (
            db.execute(
                "SELECT generation FROM object_property_edits "
                "WHERE state='deleted' ORDER BY batch_id"
            ).fetchall()[-1][0]
            == 1
        )


def test_http_explicit_edit_only_objects_and_unbound_types_stay_distinct(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    ctx = AuthContext(profile.operator)
    owned = {**object_doc("OwnedItem"), "editsEnabled": True, "editOnly": True}
    unbound = {**object_doc("UnboundItem"), "editsEnabled": True}
    scope = consumer_scope([owned])
    scope["properties"]["OwnedItem"] = ["id"]
    profile.publish(draft([owned, unbound, scope]))
    editor = ObjectEditService(store)
    path = "/objects/OwnedItem/search"
    detail_path = "/objects/OwnedItem/created"
    empty = success(profile.req("POST", path, json={}))
    assert empty["items"] == [] and empty["total"] == 0 and not empty["bound"]
    assert empty["sourceState"] == {"state": "empty", "bound": False, "mode": "editOnly"}
    assert empty["readContext"]["assets"] == []
    error(profile.req("POST", "/objects/UnboundItem/search", json={}), 409, "OBJECT_TYPE_UNBOUND")
    with pytest.raises(DomainError) as unbound_write:
        editor.apply_edits(
            ctx,
            [
                CreateObject(
                    objectType="UnboundItem",
                    primaryKey="denied",
                    expectedVersion="0" * 64,
                    properties={"name": "No source"},
                )
            ],
            idempotency_key="unbound",
        )
    assert unbound_write.value.code == "OBJECT_TYPE_UNBOUND"

    new = CreateObject(
        objectType="OwnedItem",
        primaryKey="created",
        expectedVersion=editor.version(ctx, "OwnedItem", "created", expect_absent=True),
    )
    with pytest.raises(DomainError) as mandatory:
        editor.apply_edits(ctx, [new], idempotency_key="create")
    assert mandatory.value.code == "OBJECT_EDIT_REQUIRED"
    new = new.model_copy(update={"properties": {"name": "只写本体的名称"}})
    baseline_source = store.assets_path.read_bytes()
    editor.apply_edits(ctx, [new], idempotency_key="create")
    page = success(profile.req("POST", path, json={}))
    record = success(profile.req("GET", detail_path))
    context = record.pop("readContext")
    assert page["items"] == [record] and page["total"] == 1
    assert context["assets"] == []
    assert record["sourceState"] == {"state": "healthy", "bound": False, "mode": "editOnly"}
    assert record["generation"] == 1 and record["properties"]["name"] == "只写本体的名称"

    token = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "operations": ["instances:read"],
                "scopeRid": scope["rid"],
            },
        ),
        201,
    )
    visible = success(consume(profile, token, "GET", detail_path))
    assert visible["title"] == "created" and visible["properties"] == {"id": "created"}
    assert visible["generation"] == 1 and "provenance" not in visible
    assert ObjectData.model_validate(visible).generation == 1
    assert "bindingVersions" not in visible["readContext"]
    assert store.assets_path.read_bytes() == baseline_source

    # Switching the flag off is governed and retains the already stored object.
    profile.publish(
        {
            "base_version": 1,
            "summary": "只读方式保留仅编辑类型",
            "operations": [replace_op({**owned, "editsEnabled": False})],
        }
    )
    with pytest.raises(DomainError) as disabled:
        editor.apply_edits(ctx, [new], idempotency_key="closed")
    assert disabled.value.code == "OBJECT_EDITS_DISABLED"
    assert success(consume(profile, token, "GET", detail_path))["generation"] == 1
