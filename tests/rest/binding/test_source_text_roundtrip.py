"""原样发布展示文本，按规范后的键连接来源和对象。"""

import json
import unicodedata
from urllib.parse import quote

import duckdb
import pytest

from server.kernel import AuthContext
from server.kernel.binding import materialization
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import foreign_map, object_map
from tests.fixtures.definitions import draft, link_doc, object_doc, property_doc
from tests.fixtures.http_host import success
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch

ORIGINALS = [("Ａ（1）", "名称（一），甲"), ("B②", "乙：全角"), ("C3", "丙ﾊﾝｶｸ")]


@pytest.mark.parametrize("read_mode", ["virtual", "materialized", "legacy_materialized"])
def test_source_text_visible_and_searchable_in_each_snapshot(tmp_path, monkeypatch, read_mode):
    path = tmp_path / "records.duckdb"
    with duckdb.connect(str(path)) as db:
        db.execute(
            "CREATE TABLE rows (record VARCHAR, owner VARCHAR, related VARCHAR, code VARCHAR)"
        )
        db.executemany(
            "INSERT INTO rows VALUES (?, ?, ?, ?)",
            [(key, name, "Ｐ（１）", "码②") for key, name in ORIGINALS],
        )
        db.execute("CREATE TABLE partners AS SELECT 'P(1)' AS id, '合作方' AS name")
    with profile_host(tmp_path) as host:
        profile = host.archive()
        success(
            profile.req("POST", "/sources", json={"displayName": "来源", "path": str(path)}), 201
        )
        assets = {
            a["locator"]["table"]: a["assetId"]
            for a in success(profile.req("GET", "/assets"))["items"]
        }
        record = object_doc("DocumentRow", key="record", title="owner")
        record["properties"] += [
            property_doc("related", "DocumentRow"),
            property_doc("code", "DocumentRow"),
        ]
        record["editsEnabled"] = True
        relation = link_doc("DocumentPartner", "DocumentRow", "Partner", "partner", "documents")
        bindings = [
            object_map(
                "DocumentRow",
                assets["rows"],
                {key: key for key in ("record", "owner", "related", "code")},
                key="record",
                title="owner",
            ),
            object_map("Partner", assets["partners"], {"id": "id", "name": "name"}),
            foreign_map("DocumentPartner", "DocumentRow", "related"),
        ]
        if read_mode != "virtual":
            for binding in bindings:
                binding["readMode"] = "materialized"
        profile.publish(draft([record, object_doc("Partner"), relation, *bindings]))
        route = "/objects/DocumentRow/"
        index = "/read-models/DocumentRow/"

        def fetch(prop, op, value):
            query = {"filter": {"property": prop, "op": op, "value": value}}
            return success(profile.req("POST", route + "search", json=query))["items"]

        def check_rows(legacy=False):
            for raw_key, raw_name in ORIGINALS:
                key = unicodedata.normalize("NFKC", raw_key)
                name = unicodedata.normalize("NFKC", raw_name) if legacy else raw_name
                (detail,) = fetch("owner", "eq", raw_name)
                assert detail["properties"] == {
                    "record": key,
                    "owner": name,
                    "code": "码2",
                    "related": "P(1)",
                }
                assert detail["title"] == name and detail["primaryKey"] == key
                assert fetch("owner", "eq", unicodedata.normalize("NFKC", raw_name)) == [detail]
                assert [item["primaryKey"] for item in fetch("record", "eq", raw_key)] == [key]
            link = success(profile.req("GET", route + "A(1)/links/partner"))
            assert link["items"][0]["primaryKey"] == "P(1)"

        if read_mode == "legacy_materialized":
            original = materialization.encode_value

            def old_storage(value, *, preserve_text=False):
                return original(value)

            # 旧版对象库保存的是折叠值且已有索引。升级时先直接读取旧版，再主动刷新。
            with monkeypatch.context() as old:
                old.setattr(materialization, "encode_value", old_storage)
                success(profile.req("POST", index + "build", json={}))
            check_rows(legacy=True)
            success(profile.req("POST", index + "refresh", json={}))
        elif read_mode == "materialized":
            success(profile.req("POST", index + "build", json={}))
        check_rows()

        store = host.manager.open(profile.name)
        edit = ObjectEditService(store)
        ctx = AuthContext(profile.operator)
        editor = patch(
            edit,
            ctx,
            "DocumentRow",
            "Ａ（1）",
            {
                "owner": "更新：名称（保留）",
                "code": "改②",
            },
        )
        edit.apply_patches(ctx, [editor], idempotency_key="edit-text")
        assert (
            fetch("owner", "contains", ":名称(")[0]["properties"]["owner"] == "更新：名称（保留）"
        )
        assert fetch("code", "eq", "改②")[0]["properties"]["code"] == "改2"
        direct = success(profile.req("GET", route + quote("Ａ（1）", safe="")))
        assert direct["properties"]["owner"] == "更新：名称（保留）"
        result = success(
            profile.req(
                "POST",
                route + "export",
                json={"query": {}, "fields": ["owner"], "format": "json", "mode": "full"},
            )
        )
        assert {r["owner"] for r in json.loads(result["content"])["rows"]} == {
            "更新：名称（保留）",
            "乙：全角",
            "丙ﾊﾝｶｸ",
        }
        if read_mode != "virtual":
            receipt = success(
                profile.req(
                    "POST",
                    "/sync/exports",
                    json={"objectTypes": ["DocumentRow"]},
                    headers={"Idempotency-Key": "text-file"},
                ),
                201,
            )
            exported = store.directory / "exports" / receipt["fileName"]
            with duckdb.connect(str(exported), read_only=True) as db:
                assert dict(db.execute('SELECT record, "owner" FROM DocumentRow').fetchall()) == {
                    "A(1)": "更新：名称（保留）",
                    "B2": "乙：全角",
                    "C3": "丙ﾊﾝｶｸ",
                }
