"""验证HTTP 接口在临时档案中的行为。"""

from dataclasses import replace

from tests.fixtures.definitions import common, draft
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_execution import command
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.objects.test_relation_edits import detail, keys, prepared, related


def action(name, parameters, rules):
    return {
        **common("actionType", name),
        "parameters": [
            {
                "apiName": param,
                "required": True,
                "dataType": {"base": "objectRef", "array": False, "objectType": object_type},
            }
            for param, object_type in parameters.items()
        ],
        "rules": rules,
        "submissionCriteria": {"all": []},
    }


def preview(profile, definition, **params):
    return profile.req(
        "POST",
        f"/actions/{definition['apiName']}/preview",
        json={
            "parameters": {
                p["apiName"]: {
                    "objectType": p["dataType"]["objectType"],
                    "primaryKey": params[p["apiName"]],
                }
                for p in definition["parameters"]
            }
        },
    )


def approve(profile, result):
    proposal = success(
        profile.req(
            "POST",
            f"/actions/{result['actionType']}/proposals",
            json={"previewId": result["previewId"], "digest": result["digest"]},
        ),
        201,
    )
    return success(
        profile.req(
            "POST",
            f"/action-proposals/{proposal['id']}/review",
            role="reviewer",
            json={"decision": "approve", "digest": proposal["digest"]},
        )
    )


def test_mixed_action_moves_fk_and_swaps_associations_in_one_batch(tmp_path):
    with profile_host(tmp_path) as host:
        profile, store, editor, ctx = prepared(host)
        original_assets = store.assets_path.read_bytes()
        params = {
            "order": "LoanRecord",
            "branch": "LibraryBranch",
            "old": "Shelf",
            "new": "Shelf",
        }
        link = {"linkType": "LoanShelves", "sourceParameter": "order"}
        definition = action(
            "RerouteDelivery",
            params,
            [
                {
                    "kind": "modifyObject",
                    "targetParameter": "order",
                    "set": {"status": {"literal": "改派"}},
                },
                {
                    "kind": "setForeignKey",
                    "linkType": "BranchLoans",
                    "ownerParameter": "order",
                    "targetParameter": "branch",
                },
                {"kind": "removeLink", **link, "targetParameter": "old"},
                {"kind": "addLink", **link, "targetParameter": "new"},
            ],
        )
        profile.publish(draft([definition], base=1))
        supplied = dict(order="LN-100", branch="BR-B", old="SH-100", new="SH-200")
        original = detail(profile, "LoanRecord", "LN-100")["properties"]
        result = success(preview(profile, definition, **supplied))
        by_kind = {c["kind"]: c for c in result["changes"] if c.get("linkType")}
        move = by_kind["setForeignKey"]
        assert [move[when]["source"]["primaryKey"] for when in ("before", "after")] == [
            "BR-A",
            "BR-B",
        ]
        assert by_kind["removeLink"]["after"] is None and by_kind["addLink"]["before"] is None
        approved = approve(profile, result)
        assert keys(related(profile, "LoanRecord", "LN-100", "shelves")) == ["SH-100"]
        assert detail(profile, "LoanRecord", "LN-100")["properties"] == original
        executed = success(command(profile, approved, "execute", "reroute"))
        assert keys(related(profile, "LoanRecord", "LN-100", "shelves")) == ["SH-200"]
        assert keys(related(profile, "LibraryBranch", "BR-A", "loans")) == []
        assert detail(profile, "LoanRecord", "LN-100")["properties"]["status"] == "改派"
        assert executed["execution"]["changes"] == result["changes"]
        previous_target_version = editor.version(ctx, "LibraryBranch", "BR-A")
        undone = success(command(profile, approved, "undo", "undo-reroute"))
        assert editor.version(ctx, "LibraryBranch", "BR-A") != previous_target_version
        for before, after in zip(result["changes"], undone["undo"]["changes"], strict=True):
            assert (after["before"], after["after"]) == (before["after"], before["before"])
        assert keys(related(profile, "LoanRecord", "LN-100", "shelves")) == ["SH-100"]
        assert keys(related(profile, "LibraryBranch", "BR-A", "loans")) == ["LN-100"]
        assert detail(profile, "LoanRecord", "LN-100")["properties"] == original
        assert store.assets_path.read_bytes() == original_assets

        again = approve(profile, success(preview(profile, definition, **supplied)))
        # The previous FK target is implicit in this form, but moving it requires its version.
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "LibraryBranch", "BR-A", {"name": "新名称"})],
            idempotency_key="old-endpoint",
        )
        error(command(profile, again, "execute", "stale"), 409, "ACTION_PREVIEW_STALE")
        assert detail(profile, "LoanRecord", "LN-100")["properties"] == original

        latest = approve(profile, success(preview(profile, definition, **supplied)))
        success(command(profile, latest, "execute", "fresh"))
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "Shelf", "SH-200", {"name": "新书架名"})],
            idempotency_key="shelf-edit",
        )
        error(command(profile, latest, "undo", "denied"), 409, "ACTION_UNDO_LATER_EDIT")


def test_relation_action_validates_final_endpoint_generation(tmp_path):
    with profile_host(tmp_path) as host:
        profile, _, _, _ = prepared(host)
        params = {"order": "LoanRecord", "shelf": "Shelf"}
        add = {
            "kind": "addLink",
            "linkType": "LoanShelves",
            "sourceParameter": "order",
            "targetParameter": "shelf",
        }
        create = action(
            "CreateOrderShelf",
            params,
            [
                add,
                {
                    "kind": "createObject",
                    "targetParameter": "shelf",
                    "set": {"name": {"literal": "新书架"}},
                },
            ],
        )
        deleting = action(
            "DeleteLinkedShelf",
            params,
            [
                add,
                {"kind": "deleteObject", "targetParameter": "shelf"},
            ],
        )
        profile.publish(draft([create, deleting], base=1))
        error(
            preview(profile, deleting, order="LN-100", shelf="SH-200"),
            409,
            "LINK_EDIT_ENDPOINT_MISSING",
        )
        assert keys(related(profile, "LoanRecord", "LN-100", "shelves")) == ["SH-100"]
        result = success(preview(profile, create, order="LN-100", shelf="SH-NEW"))
        approved = approve(profile, result)
        error(profile.req("GET", "/objects/Shelf/SH-NEW"), 404, "OBJECT_NOT_FOUND")
        success(command(profile, approved, "execute", "create-and-link"))
        shelves = related(profile, "LoanRecord", "LN-100", "shelves")["items"]
        assert [(s["primaryKey"], s.get("generation", 0)) for s in shelves] == [
            ("SH-100", 0),
            ("SH-NEW", 1),
        ]
        success(command(profile, approved, "undo", "remove-both"))
        assert keys(related(profile, "LoanRecord", "LN-100", "shelves")) == ["SH-100"]
        error(profile.req("GET", "/objects/Shelf/SH-NEW"), 404, "OBJECT_NOT_FOUND")


def test_reverting_older_pair_expires_link_cursor_after_disjoint_action(tmp_path):
    with profile_host(tmp_path) as host:
        profile, _, _, _ = prepared(host)
        definition = action(
            "AttachShelf",
            {"order": "LoanRecord", "shelf": "Shelf"},
            [
                {
                    "kind": "addLink",
                    "linkType": "LoanShelves",
                    "sourceParameter": "order",
                    "targetParameter": "shelf",
                }
            ],
        )
        profile.publish(draft([definition], base=1))
        grant = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "operator",
                    "operations": [
                        "actions:preview",
                        "actions:propose",
                        "actions:execute",
                        "instances:read",
                    ],
                },
            ),
            201,
        )
        second = replace(profile, operator=grant["token"])

        def attach(actor, order, shelf):
            proposal = approve(actor, success(preview(actor, definition, order=order, shelf=shelf)))
            success(command(actor, proposal, "execute", "attach-" + shelf))
            return proposal

        first_pair = attach(profile, "LN-100", "SH-200")
        attach(second, "LN-200", "SH-100")
        path = "/objects/LoanRecord/LN-100/links/shelves"
        first_page = success(profile.req("GET", path, params={"pageSize": 1}))
        assert first_page["total"] == 2 and first_page["nextCursor"]
        success(command(profile, first_pair, "undo", "revert-first-pair"))
        error(
            profile.req("GET", path, params={"pageSize": 1, "cursor": first_page["nextCursor"]}),
            409,
            "CURSOR_STALE",
        )
        assert keys(success(profile.req("GET", path))) == ["SH-100"]
