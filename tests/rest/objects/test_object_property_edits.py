"""验证HTTP 接口在临时档案中的行为。"""

from concurrent.futures import ThreadPoolExecutor

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.objects.object_edits import ObjectEditService, PropertyPatch
from tests.fixtures.bindings import object_map, typed_catalog
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume, prepare, recheck


def patch(editor, ctx, name, key, properties):
    return PropertyPatch(
        objectType=name,
        primaryKey=key,
        expectedVersion=editor.version(ctx, name, key),
        properties=properties,
    )


def test_http_property_edits_merge_before_filtering_and_follow_source_lifecycle(live):
    profile = live.archive()
    obj, binding, catalog = typed_catalog()
    obj["editsEnabled"] = True
    base_row = next(row for row in catalog["tables"][0]["rows"] if row["id"] == 2)
    base_row["name"] = "来源默认名称"
    other = object_doc("ReadOnlyRecord")
    other["properties"][0]["dataType"]["base"] = "integer"
    other_binding = object_map("ReadOnlyRecord", "sample_records", {"id": "id", "name": "name"})
    store = live.manager.open(profile.name)
    load_assets(store, catalog)
    profile.publish(draft([obj, other, binding, other_binding]))
    editor = ObjectEditService(store)
    ctx = AuthContext(profile.operator)
    asset_id = binding["assetId"]
    path = "/objects/SampleRecord/search"
    detail_path = "/objects/SampleRecord/2"
    query = {
        "filter": {"property": "name", "op": "eq", "value": "同名"},
        "sort": [{"property": "units", "direction": "asc"}],
        "pageSize": 1,
    }

    def detail():
        return success(profile.req("GET", detail_path))

    def update_source(action, **args):
        change_source(store, asset_id, action, **args)
        assert recheck(profile, binding)["state"] == "healthy"

    def read_pages(*expected_ids):
        request = query
        for index, key in enumerate(expected_ids):
            page = success(profile.req("POST", path, json=request))
            assert page["total"] == len(expected_ids)
            assert [row["primaryKey"] for row in page["items"]] == [key]
            assert bool(page["nextCursor"]) == (index < len(expected_ids) - 1)
            request = {**query, "cursor": page["nextCursor"]}

    # T0–T2: an unedited source row disappears, then returns with the original fields.
    assert detail()["properties"]["name"] == base_row["name"]
    update_source("delete-row", row=2)
    error(profile.req("GET", detail_path), 404, "OBJECT_NOT_FOUND")
    update_source("append-row", value=base_row)
    assert detail()["properties"]["name"] == base_row["name"]

    read_pages(1, 3)
    old_page = success(profile.req("POST", path, json=query))
    other_path = "/objects/ReadOnlyRecord/search"
    recheck(profile, other_binding)
    other_page = success(profile.req("POST", other_path, json={"pageSize": 1}))
    original_source = store.assets_path.read_bytes()

    # T3: a row outside the source predicate enters the result and sorts first.
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "SampleRecord", 2, {"name": "同名", "units": -2})],
        idempotency_key="enter-filter",
    )
    read_pages(2, 1, 3)
    error(
        profile.req("POST", path, json={**query, "cursor": old_page["nextCursor"]}),
        409,
        "CURSOR_STALE",
    )
    other_next = success(
        profile.req("POST", other_path, json={"pageSize": 1, "cursor": other_page["nextCursor"]})
    )
    assert (
        other_next["readContext"]["dependencyFingerprint"]
        == (other_page["readContext"]["dependencyFingerprint"])
    )

    editor.apply_patches(
        ctx,
        [
            patch(editor, ctx, "SampleRecord", 2, {"optional": None}),
            patch(editor, ctx, "SampleRecord", 3, {"name": "移出范围"}),
        ],
        idempotency_key="leave-filter",
    )
    read_pages(2, 1)
    result = detail()
    assert result["properties"]["optional"] is None
    edited = result["provenance"]
    assert edited["editedProperties"] == ["name", "optional", "units"]
    assert set(edited["editedProperties"]).isdisjoint(edited["propertyMappings"])
    assert result["readContext"]["ontologyVersion"] == 1
    assert store.assets_path.read_bytes() == original_source

    # T4–T6: a saved patch stays dormant until the same source key reappears.
    update_source("delete-row", row=2)
    error(profile.req("GET", detail_path), 404, "OBJECT_NOT_FOUND")
    read_pages(1)
    update_source("append-row", value=base_row)
    assert detail()["properties"]["units"] == -2
    for column, value in (
        ("name", "来源修改编辑过的属性"),
        ("units", 50),
        ("optional", "仍由明确的空值覆盖"),
        ("score", 42.5),
    ):
        change_source(store, asset_id, "set-value", row=2, column=column, value=value)
    assert recheck(profile, binding)["state"] == "healthy"
    merged = detail()["properties"]
    assert (merged["name"], merged["units"], merged["optional"], merged["score"]) == (
        "同名",
        -2,
        None,
        42.5,
    )
    read_pages(2, 1)


def test_http_internal_property_batch_is_governed_atomic_and_durable(live):
    profile, store, definitions, _, _, consumer, _ = prepare(live)
    name = "LoanRecord"
    obj = next(d for d in definitions if d["apiName"] == name)
    editor = ObjectEditService(store)
    ctx = AuthContext(profile.operator)
    one, two = "LN-100", "LN-200"
    path = f"/objects/{name}/{one}"
    first_name = success(profile.req("GET", path))["properties"]["name"]

    def title(key):
        return success(profile.req("GET", f"/objects/{name}/{key}"))["properties"]["name"]

    blocked = patch(editor, ctx, name, one, {"name": "尚未启用"})
    with pytest.raises(DomainError) as disabled:
        editor.apply_patches(ctx, [blocked], idempotency_key="disabled-before-approval")
    assert disabled.value.code == "OBJECT_EDITS_DISABLED"
    assert "editsEnabled" not in success(profile.req("GET", f"/metadata/resources/{obj['rid']}"))
    changeset = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 2,
                "summary": "启用订单属性编辑",
                "operations": [replace_op({**obj, "editsEnabled": True})],
            },
        ),
        201,
    )
    proposal, report = profile.approve(changeset)
    with pytest.raises(DomainError) as unmerged:
        editor.apply_patches(ctx, [blocked], idempotency_key="approved-but-unmerged")
    assert unmerged.value.code == "OBJECT_EDITS_DISABLED"
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 2, "digest": report["digest"]},
        )
    )
    assert success(profile.req("GET", f"/metadata/resources/{obj['rid']}"))["editsEnabled"] is True
    assert profile.req("PATCH", path, json={"name": "不能从公共入口写"}).status_code == 405

    credential = success(
        profile.req(
            "POST",
            "/tokens",
            json={"role": "operator", "operations": ["instances:read", "actions:propose"]},
        ),
        201,
    )
    actor = AuthContext(credential["token"])
    before_source = store.assets_path.read_bytes()
    versions = [
        patch(editor, actor, name, one, {"name": "编辑借阅单 A"}),
        patch(editor, actor, name, two, {"name": "编辑借阅单 B"}),
    ]
    for properties, code in (
        ({"name": None}, "OBJECT_EDIT_VALUE_INVALID"),
        ({"id": "不同主键"}, "OBJECT_EDIT_FIELD_INVALID"),
        ({"branchId": "BR-A"}, "OBJECT_EDIT_LINK_FIELD_UNSUPPORTED"),
    ):
        bad = versions[0].model_copy(update={"properties": properties})
        with pytest.raises(DomainError) as invalid:
            editor.apply_patches(actor, [bad], idempotency_key="rejected")
        assert invalid.value.code == code

    def fault(point):
        if point == "after_object_patch":
            raise RuntimeError("对象批次写到第一项后中断")

    faulty = ObjectEditService(store, fault_injector=fault)
    with pytest.raises(RuntimeError, match="第一项后中断"):
        faulty.apply_patches(actor, versions, idempotency_key="batch")
    assert title(one) == first_name
    with store.read() as db:
        assert (
            db.execute("SELECT 1 FROM profile_meta WHERE key='objectEditFormatVersion'").fetchone()
            is None
        )

    # Two authenticated writers race the same effective request on separate connections.
    def apply_batch(service):
        return service.apply_patches(actor, versions, idempotency_key="batch")

    with ThreadPoolExecutor(max_workers=2) as threads:
        services = [ObjectEditService(live.manager.open(profile.name)) for _ in range(2)]
        first, duplicate = threads.map(apply_batch, services)
    assert duplicate == first and first["count"] == 2
    assert title(one) == "编辑借阅单 A" and title(two) == "编辑借阅单 B"

    next_a = patch(editor, actor, name, one, {"name": "不可半写"})
    with pytest.raises(DomainError) as stale:
        editor.apply_patches(actor, [next_a, versions[1]], idempotency_key="stale")
    assert stale.value.code == "OBJECT_EDIT_STALE" and title(one) == "编辑借阅单 A"
    with pytest.raises(DomainError) as conflict:
        editor.apply_patches(actor, [next_a], idempotency_key="batch")
    assert conflict.value.code == "IDEMPOTENCY_CONFLICT"
    consumed = success(consume(profile, consumer, "GET", path))
    assert consumed["title"] == "编辑借阅单 A" and "provenance" not in consumed

    live.stop()
    live.start()
    restarted_editor = ObjectEditService(live.manager.open(profile.name))
    assert apply_batch(restarted_editor) == first
    assert title(one) == "编辑借阅单 A" and title(two) == "编辑借阅单 B"
    with store.read() as db:
        assert db.execute("SELECT COUNT(*) FROM object_edit_batches").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM object_property_edits").fetchone()[0] == 2
        assert (
            db.execute(
                "SELECT COUNT(*) FROM audit_events WHERE operation='objectEdits'"
            ).fetchone()[0]
            == 1
        )
    success(profile.req("DELETE", f"/tokens/{credential['tokenId']}"))
    with pytest.raises(DomainError) as revoked:
        apply_batch(restarted_editor)
    assert revoked.value.code == "TOKEN_INVALID"

    current = success(profile.req("GET", f"/metadata/resources/{obj['rid']}"))
    profile.publish(
        {
            "base_version": 3,
            "summary": "关闭订单属性编辑",
            "operations": [replace_op({**current, "editsEnabled": False})],
        }
    )
    with pytest.raises(DomainError) as closed:
        restarted_editor.apply_patches(ctx, [blocked], idempotency_key="disabled-after-merge")
    assert closed.value.code == "OBJECT_EDITS_DISABLED"
    assert "editsEnabled" not in success(profile.req("GET", f"/metadata/resources/{obj['rid']}"))
    assert title(one) == "编辑借阅单 A" and title(two) == "编辑借阅单 B"
    assert store.assets_path.read_bytes() == before_source
