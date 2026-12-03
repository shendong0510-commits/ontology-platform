"""验证HTTP 接口在临时档案中的行为。"""

import pytest

from server.kernel import DomainError
from tests.fixtures.bindings import object_map
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host


def preview(profile, asset, content, **kwargs):
    return profile.req(
        "POST",
        "/asset-imports/preview",
        data={"assetId": asset, **kwargs},
        files={"file": ("资料.csv", content.encode("utf-8-sig"), "text/csv")},
    )


def confirm(profile, preview_id, **selection):
    return profile.req("POST", f"/asset-imports/{preview_id}/confirm", json=selection)


def test_http_uploaded_asset_preview_registration_and_lifecycle(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        asset = "catalog_entries"
        raw = "编号,标题,数量,附注\nA01,中文,42,\nA02,样本,43,内部\n"
        form = {"displayName": "用户目录", "sourceUpdatedAt": "2026-11-20T12:00:00Z"}
        denied = profile.req(
            "POST",
            "/asset-imports/preview",
            role="reviewer",
            data={"assetId": asset},
            files={"file": ("资料.csv", raw.encode(), "text/csv")},
        )
        assert denied.status_code == 403
        pending = success(preview(profile, asset, raw, **form))
        assert pending["rowCount"] == 2 and pending["nullCounts"]["附注"] == 1
        assert "编号" in pending["candidateKeys"] and pending["items"][0]["数量"] == 42
        error(profile.req("GET", f"/assets/{asset}"), 404, "ASSET_NOT_FOUND")
        other = host.archive("other")
        error(confirm(other, pending["previewId"]), 404, "ASSET_PREVIEW_NOT_FOUND")
        older = success(preview(profile, asset, raw))
        path = f"/asset-imports/{pending['previewId']}/confirm"
        options = {"excludeColumns": ["附注"], "columnTypes": {"数量": "string"}}
        headers = {"Idempotency-Key": "confirm-import"}
        registered = success(profile.req("POST", path, json=options, headers=headers))
        assert success(profile.req("POST", path, json=options, headers=headers)) == registered
        assert registered["schemaVersion"] == registered["dataVersion"] == 1
        assert registered["asOf"] == form["sourceUpdatedAt"] and registered["uploadedAt"]
        assert success(profile.req("GET", "/assets"))["items"][0]["assetId"] == asset
        items = success(profile.req("GET", f"/assets/{asset}/preview"))["items"]
        assert items == [
            {"编号": "A01", "标题": "中文", "数量": "42"},
            {"编号": "A02", "标题": "样本", "数量": "43"},
        ]
        error(confirm(profile, older["previewId"]), 409, "ASSET_PREVIEW_STALE")
        assert success(profile.req("DELETE", "/asset-imports/" + older["previewId"]))["discarded"]

        obj = object_doc("CatalogEntry")
        binding = object_map(obj["apiName"], asset, {"id": "编号", "name": "标题"})
        profile.publish(draft([obj, binding]))
        endpoint = "/objects/CatalogEntry/A01"
        assert (
            success(profile.req("GET", endpoint))["readContext"]["asOf"] == form["sourceUpdatedAt"]
        )
        used = error(profile.req("DELETE", f"/asset-imports/assets/{asset}"), 409, "ASSET_IN_USE")
        assert used["details"][0]["usedBy"] == [binding["rid"]]
        updated = success(preview(profile, asset, raw.replace("中文", "新名"), **form))
        assert updated["usedBy"] == [binding["rid"]]
        table = success(confirm(profile, updated["previewId"], **options))
        assert (table["schemaVersion"], table["dataVersion"]) == (1, 2)
        error(profile.req("GET", endpoint), 409, "BINDING_STALE")
        checks = f"/bindings/{binding['rid']}/checks"
        assert success(profile.req("POST", checks, json={}))["valid"]
        assert success(profile.req("GET", endpoint))["properties"]["name"] == "新名"
        changed = success(preview(profile, asset, "编号,标题新\nA01,再改\n"))
        result = success(confirm(profile, changed["previewId"]))
        assert (result["schemaVersion"], result["dataVersion"]) == (2, 3)
        diagnostics = success(profile.req("GET", "/diagnostics"))
        assert any(
            alert["bindingRid"] == binding["rid"]
            and any(change["current"]["schemaVersion"] == 2 for change in alert["changes"])
            for alert in diagnostics["alerts"]
        )
        error(profile.req("GET", endpoint), 409, "BINDING_STALE")
        assert success(profile.req("POST", checks, json={}))["state"] == "invalid"

        unused = success(preview(profile, "unused", raw))
        success(confirm(profile, unused["previewId"]))
        assert success(profile.req("DELETE", "/asset-imports/assets/unused"))["deleted"]
        error(profile.req("GET", "/assets/unused"), 404, "ASSET_NOT_FOUND")
        with host.manager.open(profile.name).read() as db:
            audit = {r[0] for r in db.execute("SELECT operation FROM audit_events")}
            assert {"assetImportPreviewed", "assetImportConfirmed", "uploadedAssetDeleted"} <= audit


def test_uploaded_column_source_invalidates_materialized_reads(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        for asset, raw in [("base", "id,name\nA,Base\n"), ("labels", "id,label\nA,First\n")]:
            success(confirm(profile, success(preview(profile, asset, raw))["previewId"]))
        obj = object_doc("Publication")
        binding = object_map(obj["apiName"], "base", {"id": "id", "name": "name"})
        binding.update(
            readMode="materialized",
            columnSources=[
                {
                    "assetId": "labels",
                    "expectedSchemaVersion": 1,
                    "keyColumn": "id",
                    "propertyMappings": {"name": "label"},
                    "priority": 1,
                    "missingRow": "skip",
                    "nullValue": "fallback",
                }
            ],
        )
        profile.publish(draft([obj, binding]))
        path = "/read-models/Publication"
        assert success(profile.req("POST", path + "/build", json={}))["state"] == "ready"
        assert (
            success(profile.req("GET", "/objects/Publication/A"))["properties"]["name"] == "First"
        )
        update = success(preview(profile, "labels", "id,label\nA,Second\n"))
        success(confirm(profile, update["previewId"]))
        error(profile.req("GET", "/objects/Publication/A"), 409, "READ_MODEL_SOURCE_CHANGED")
        success(profile.req("POST", path + "/refresh", json={}))
        assert (
            success(profile.req("GET", "/objects/Publication/A"))["properties"]["name"] == "Second"
        )
        error(profile.req("DELETE", "/asset-imports/assets/labels"), 409, "ASSET_IN_USE")


def test_owner_catalog_cannot_shadow_confirmed_upload(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        asset = "branches"
        raw = "id,name\nA1,User file\n"
        pending = success(preview(profile, asset, raw))
        success(confirm(profile, pending["previewId"]))
        store = host.manager.open(profile.name)
        before = store.assets_path.read_bytes()
        with pytest.raises(DomainError) as conflict:
            load_assets(store)
        assert conflict.value.code == "ASSET_ID_CONFLICT"
        assert conflict.value.details == [{"assetId": asset}]
        assert store.assets_path.read_bytes() == before
        replacement = success(preview(profile, asset, raw))
        assert success(confirm(profile, replacement["previewId"]))["dataVersion"] == 2
        assert success(profile.req("GET", "/assets/branches/preview"))["items"] == [
            {"id": "A1", "name": "User file"}
        ]
