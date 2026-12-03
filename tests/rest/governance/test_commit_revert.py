"""从 HTTP 接口验证整次提交的反向改动和发布历史。"""

from tests.fixtures.definitions import (
    create_op,
    draft,
    link_doc,
    object_doc,
    property_doc,
    replace_op,
)
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host


def plan(profile, version):
    return success(profile.req("GET", f"/history/commits/{version}/revert/preview"))


def confirm(profile, selection, **kwargs):
    version = selection["revertedCommitVersion"]
    body = {key: selection[key] for key in ("base_version", "previewHash")}
    return profile.req("POST", f"/history/commits/{version}/revert", json=body, **kwargs)


def publish(profile, base, *operations):
    return profile.publish(
        {"summary": "修改测试定义", "base_version": base, "operations": operations}
    )


def current(profile, doc):
    return success(profile.req("GET", "/metadata/resources/" + doc["rid"]))


def merge(profile, changeset):
    proposal, report = profile.approve(changeset)
    return success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": changeset["base_version"], "digest": report["digest"]},
        )
    )


def test_inverse_only_changes_target_fields_and_preserves_history(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        book = {**object_doc("Book"), "icon": "cube"}
        profile.publish(draft([book]))
        publish(profile, 1, replace_op({**book, "icon": "book"}))
        stale = plan(profile, 2)
        later = current(profile, book)
        later["description"] = "后续补充的说明"
        later["properties"][1]["description"] = "后续补充的属性说明"
        publish(profile, 2, replace_op(later))
        error(confirm(profile, stale), 409, "RESTORE_PREVIEW_STALE")
        history = "/history?rid=" + book["rid"]
        originals = success(profile.req("GET", history))["items"]
        drafts = success(profile.req("GET", "/changesets"))
        preview = plan(profile, 2)
        assert preview["valid"] and not preview["noOp"]
        assert success(profile.req("GET", "/changesets")) == drafts
        assert any(d["path"] == "/icon" and d["after"] == "cube" for d in preview["diff"])
        assert not any("description" in d["path"] for d in preview["diff"])
        error(confirm(profile, preview, role="reviewer"), 403, "OPERATION_FORBIDDEN")
        key = {"headers": {"Idempotency-Key": "undo-icon-change"}}
        created = success(confirm(profile, preview, **key), 201)
        assert created == success(confirm(profile, preview, **key), 201)
        cs = created["changeSet"]
        assert cs["state"] == "draft" and cs["revertedCommitVersion"] == 2
        assert current(profile, book)["icon"] == "book"
        assert merge(profile, cs)["ontologyVersion"] == 4
        final = current(profile, book)
        assert (final["icon"], final["description"], final["properties"][1]["description"]) == (
            "cube",
            later["description"],
            later["properties"][1]["description"],
        )
        assert success(profile.req("GET", history))["items"][:-1] == originals
        noop = plan(profile, 2)
        assert noop["valid"] and noop["noOp"]
        error(confirm(profile, noop), 409, "RESTORE_NO_CHANGES")


def test_revert_reports_same_field_and_blocks_entire_draft(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        book, branch = {**object_doc("Book"), "icon": "cube"}, object_doc("Branch")
        profile.publish(draft([book, branch]))
        publish(
            profile,
            1,
            replace_op({**book, "icon": "book"}),
            replace_op({**branch, "description": "新说明"}),
        )
        publish(profile, 2, replace_op({**current(profile, book), "icon": "tag"}))
        before = success(profile.req("GET", "/changesets"))
        preview = plan(profile, 2)
        assert not preview["valid"] and not preview["noOp"]
        assert [
            (i["resourceRid"], i["path"])
            for i in preview["issues"]
            if i["ruleId"] == "REVERT_FIELD_CONFLICT"
        ] == [(book["rid"], "/icon")]
        error(confirm(profile, preview), 422, "VALIDATION_FAILED")
        assert success(profile.req("GET", "/changesets")) == before
        assert current(profile, branch)["description"] == "新说明"
        assert not plan(profile, 1)["valid"]  # Newly created resources were edited later.
        error(profile.req("GET", "/history/commits/99/revert/preview"), 404, "RESOURCE_NOT_FOUND")


def test_revert_bulk_create_delete_and_property_identity(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        book, branch = object_doc("Book"), object_doc("Branch")
        profile.publish(draft([book, branch]))
        title = book["properties"][1]
        reduced = {**book, "titleProperty": "id", "properties": book["properties"][:1]}
        deletion = replace_op(branch)
        del deletion["value"]
        publish(profile, 1, {**deletion, "op": "deleteResource"}, replace_op(reduced))
        later = current(profile, book)
        later["properties"].append({**property_doc("isbn", "Book"), "version": later["version"]})
        publish(profile, 2, replace_op(later))
        preview = plan(profile, 2)
        assert preview["valid"]
        merge(profile, success(confirm(profile, preview), 201)["changeSet"])
        restored = current(profile, book)
        assert [p["apiName"] for p in restored["properties"]] == ["id", "name", "isbn"]
        assert restored["properties"][1]["rid"] == title["rid"]
        assert current(profile, branch)["version"] == 3
        # Removing the first commit must keep a subsequently created link valid.
        link = link_doc("BookBranch", "Book", "Branch", "branch", "books")
        publish(profile, 4, create_op(link))
        assert not plan(profile, 1)["valid"]
        clean = plan(profile, 5)
        merge(profile, success(confirm(profile, clean), 201)["changeSet"])
        assert plan(profile, 5)["noOp"]


def test_later_link_blocks_removing_an_unchanged_endpoint(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        book, shelf = object_doc("Book"), object_doc("Shelf")
        profile.publish(draft([book]))
        link = link_doc("BookShelf", "Book", "Shelf", "shelf", "books")
        publish(profile, 1, create_op(shelf), create_op(link))
        blocked = plan(profile, 1)
        assert not blocked["valid"]
        assert any(
            i["resourceRid"] == link["rid"] and i["path"] == "/source" for i in blocked["issues"]
        )
        error(confirm(profile, blocked), 422, "VALIDATION_FAILED")
        merge(profile, success(confirm(profile, plan(profile, 2)), 201)["changeSet"])
        inverse = plan(profile, 1)
        assert inverse["valid"] and not inverse["noOp"]
        assert (
            merge(profile, success(confirm(profile, inverse), 201)["changeSet"])["ontologyVersion"]
            == 4
        )
        assert plan(profile, 1)["noOp"]
