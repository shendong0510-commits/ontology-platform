"""验证HTTP 接口在临时档案中的行为。"""

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.objects.object_edits import CreateObject, DeleteObject, ObjectEditService
from server.kernel.objects.relation_edits import (
    AssociationTarget,
    EditAssociation,
    ForeignKeyTarget,
    SetForeignKey,
)
from tests.fixtures.associations import examples
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.rest.objects.test_object_property_edits import patch


def prepared(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    load_assets(store)
    fixture = examples()
    definitions = fixture["associationDefinitions"]
    for definition in definitions:
        if definition["apiName"] in {"LoanRecord", "LibraryBranch", "Shelf", "LoanShelves"}:
            definition["editsEnabled"] = True
        if definition["apiName"] == "LoanRecord":
            branch = next(p for p in definition["properties"] if p["apiName"] == "branchId")
            branch["required"] = False
    profile.publish(draft(definitions + fixture["associationBindings"]))
    return profile, store, ObjectEditService(store), AuthContext(profile.operator)


def association(editor, ctx, left, right, operation):
    target = AssociationTarget(linkType="LoanShelves", sourceKey=left, targetKey=right)
    return EditAssociation(
        **target.model_dump(),
        expectedVersion=editor.relation_version(ctx, target),
        operation=operation,
    )


def foreign_key(editor, ctx, owner, target):
    reference = ForeignKeyTarget(linkType="BranchLoans", ownerKey=owner, targetKey=target)
    return SetForeignKey(
        **reference.model_dump(), expectedVersion=editor.relation_version(ctx, reference)
    )


def detail(profile, name, key):
    return success(profile.req("GET", f"/objects/{name}/{key}"))


def related(profile, name, key, side, **params):
    return success(profile.req("GET", f"/objects/{name}/{key}/links/{side}", params=params))


def keys(result):
    return [row["primaryKey"] for row in result["items"]]


def test_http_relation_edits_merge_current_pairs_and_guard_generations(live):
    profile, store, editor, ctx = prepared(live)
    source = store.assets_path.read_bytes()
    order = "LoanRecord"
    shelf_path = "/objects/LoanRecord/LN-100/links/shelves"
    order_path = "/objects/LoanRecord/search"

    original = success(profile.req("POST", order_path, json={"pageSize": 1}))
    branch_scope = related(profile, order, "LN-100", "branch")["readContext"]
    add = association(editor, ctx, "LN-100", "SH-200", "addLink")
    editor.apply_edits(ctx, [add], idempotency_key="add-shelf")
    continued = success(
        profile.req(
            "POST",
            order_path,
            json={"pageSize": 1, "cursor": original["nextCursor"]},
        )
    )
    assert (
        continued["readContext"]["dependencyFingerprint"]
        == original["readContext"]["dependencyFingerprint"]
    )
    assert (
        related(profile, order, "LN-100", "branch")["readContext"]["dependencyFingerprint"]
        == branch_scope["dependencyFingerprint"]
    )
    assert keys(related(profile, "Shelf", "SH-200", "loans")) == ["LN-100", "LN-200"]
    with pytest.raises(DomainError) as stale:
        editor.apply_edits(ctx, [add], idempotency_key="old-pair-version")
    assert stale.value.code == "LINK_EDIT_STALE"

    page = related(profile, order, "LN-100", "shelves", pageSize=1)
    assert keys(page) == ["SH-100"] and page["total"] == 2
    remove = association(editor, ctx, "LN-100", "SH-100", "removeLink")
    editor.apply_edits(ctx, [remove], idempotency_key="remove-source-pair")
    assert keys(related(profile, order, "LN-100", "shelves")) == ["SH-200"]
    error(
        profile.req(
            "GET",
            shelf_path,
            params={"pageSize": 1, "cursor": page["nextCursor"]},
        ),
        409,
        "CURSOR_STALE",
    )

    assert keys(related(profile, order, "LN-100", "branch")) == ["BR-A"]
    editor.apply_edits(
        ctx, [foreign_key(editor, ctx, "LN-100", "BR-B")], idempotency_key="move-branch"
    )
    assert detail(profile, order, "LN-100")["properties"]["branchId"] == "BR-B"
    assert keys(related(profile, "LibraryBranch", "BR-A", "loans")) == []
    assert keys(related(profile, "LibraryBranch", "BR-B", "loans")) == ["LN-100", "LN-200"]

    endpoints = (("Shelf", "SH-100"), ("Shelf", "SH-200"), ("LibraryBranch", "BR-B"))
    initial = {(name, key): detail(profile, name, key)["properties"] for name, key in endpoints}
    deletes = [
        DeleteObject(
            objectType=name, primaryKey=key, expectedVersion=editor.version(ctx, name, key)
        )
        for name, key in endpoints
    ]
    editor.apply_edits(ctx, deletes, idempotency_key="delete-endpoints")
    assert keys(related(profile, order, "LN-100", "shelves")) == []
    assert keys(related(profile, order, "LN-100", "branch")) == []

    creates = [
        CreateObject(
            objectType=name,
            primaryKey=key,
            expectedVersion=editor.version(ctx, name, key, expect_absent=True),
            properties={
                field: value for field, value in initial[name, key].items() if field != "id"
            },
        )
        for name, key in endpoints
    ]
    editor.apply_edits(ctx, creates, idempotency_key="recreate-endpoints")
    shelves = related(profile, order, "LN-100", "shelves")["items"]
    assert [(row["primaryKey"], row["generation"]) for row in shelves] == [("SH-100", 1)]
    assert keys(related(profile, "Shelf", "SH-200", "loans")) == ["LN-200"]
    assert keys(related(profile, "LibraryBranch", "BR-B", "loans")) == ["LN-200"]
    assert detail(profile, order, "LN-100")["properties"]["branchId"] == "BR-B"

    editor.apply_edits(
        ctx, [foreign_key(editor, ctx, "LN-100", "BR-B")], idempotency_key="link-new-generation"
    )
    graph = success(profile.req("GET", "/objects/LoanRecord/LN-100/neighbors", params={"depth": 1}))
    assert {node["primaryKey"] for node in graph["nodes"]} == {
        "LN-100",
        "BR-B",
        "SH-100",
        "BK-001",
    }
    editor.apply_edits(ctx, [foreign_key(editor, ctx, "LN-100", None)], idempotency_key="clear-fk")
    assert detail(profile, order, "LN-100")["properties"]["branchId"] is None
    assert keys(related(profile, order, "LN-100", "branch")) == []
    assert store.assets_path.read_bytes() == source


def test_http_mixed_relation_batch_rolls_back_replays_and_survives_restart(live):
    profile, store, editor, ctx = prepared(live)
    source = store.assets_path.read_bytes()
    order = "LoanRecord"
    previous = [patch(editor, ctx, order, "LN-200", {"name": "既有 .2 编辑"})]
    old_receipt = editor.apply_patches(ctx, previous, idempotency_key="previous-receipt")
    original = detail(profile, order, "LN-100")["properties"]

    patch_order = patch(editor, ctx, order, "LN-100", {"name": "同批次新订单名"})
    move = foreign_key(editor, ctx, "LN-100", "BR-B")
    remove = association(editor, ctx, "LN-100", "SH-100", "removeLink")
    add = association(editor, ctx, "LN-100", "SH-NEW", "addLink")
    create = CreateObject(
        objectType="Shelf",
        primaryKey="SH-NEW",
        expectedVersion=editor.version(ctx, "Shelf", "SH-NEW", expect_absent=True),
        properties={"name": "同批次新书架"},
    )
    commands = [add, move, patch_order, remove, create]

    with pytest.raises(DomainError) as denied:
        editor.apply_edits(AuthContext(profile.reviewer), commands, idempotency_key="mixed")
    assert denied.value.code == "OPERATION_FORBIDDEN"
    with pytest.raises(DomainError) as missing:
        editor.apply_edits(ctx, commands[:-1], idempotency_key="mixed")
    assert missing.value.code == "LINK_EDIT_ENDPOINT_MISSING"

    def fail(point):
        if point == "after_link_edit":
            raise RuntimeError("对象与链接都写过后中断")

    with pytest.raises(RuntimeError, match="对象与链接都写过后中断"):
        ObjectEditService(store, fault_injector=fail).apply_edits(
            ctx, commands, idempotency_key="mixed"
        )
    assert detail(profile, order, "LN-100")["properties"] == original
    assert keys(related(profile, order, "LN-100", "shelves")) == ["SH-100"]
    error(profile.req("GET", "/objects/Shelf/SH-NEW"), 404, "OBJECT_NOT_FOUND")
    with store.read() as db:
        assert (
            db.execute(
                "SELECT value FROM profile_meta WHERE key='objectEditFormatVersion'"
            ).fetchone()[0]
            == "object-edits.2"
        )
        assert db.execute("SELECT count(*) FROM object_edit_batches").fetchone()[0] == 1

    receipt = editor.apply_edits(ctx, commands, idempotency_key="mixed")
    assert receipt["count"] == 5
    live.stop()
    live.start()
    reopened = ObjectEditService(live.manager.open(profile.name))
    assert reopened.apply_edits(ctx, commands, idempotency_key="mixed") == receipt
    assert reopened.apply_patches(ctx, previous, idempotency_key="previous-receipt") == old_receipt
    with pytest.raises(DomainError) as reused:
        reopened.apply_edits(ctx, commands[:-1], idempotency_key="mixed")
    assert reused.value.code == "IDEMPOTENCY_CONFLICT"
    properties = detail(profile, order, "LN-100")["properties"]
    assert (properties["name"], properties["branchId"]) == ("同批次新订单名", "BR-B")
    shelves = related(profile, order, "LN-100", "shelves")["items"]
    assert [(row["title"], row["generation"]) for row in shelves] == [("同批次新书架", 1)]
    assert keys(related(profile, "Shelf", "SH-NEW", "loans")) == ["LN-100"]
    with store.read() as db:
        assert (
            db.execute(
                "SELECT count(*) FROM object_property_edits WHERE batch_id=?", (receipt["batchId"],)
            ).fetchone()[0]
            == 2
        )
        assert (
            db.execute(
                "SELECT count(*) FROM object_relation_edits WHERE batch_id=?", (receipt["batchId"],)
            ).fetchone()[0]
            == 2
        )
    assert store.assets_path.read_bytes() == source
