"""用可控时钟验证自动索引、状态分页、失败退避，以及有效对象的文件导出。"""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import duckdb

from server.kernel import AuthContext
from server.kernel.binding.index_sync import IndexScheduler
from server.kernel.objects.object_edits import CreateObject, DeleteObject, ObjectEditService
from tests.fixtures.bindings import object_map
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch


def indexed(host, directory):
    profile = host.archive()
    path = directory / "source.duckdb"
    with duckdb.connect(str(path)) as db:
        db.execute(
            "CREATE TABLE rows AS SELECT i::VARCHAR AS id, concat('条目', i) AS name "
            "FROM range(10) t(i)"
        )
    success(profile.req("POST", "/sources", json={"displayName": "记录", "path": str(path)}), 201)
    asset = success(profile.req("GET", "/assets"))["items"][0]["assetId"]
    obj = object_doc("CatalogEntry")
    obj["editsEnabled"] = True
    mapping = object_map("CatalogEntry", asset, {"id": "id", "name": "name"})
    mapping["readMode"] = "materialized"
    profile.publish(draft([obj, mapping, object_doc("Unmapped")]))
    return profile, path


def test_automatic_schedule_survives_restart_and_backs_off(tmp_path):
    with profile_host(tmp_path) as host:
        host.client.app.state.index_scheduler.stop()
        paths = host.client.get("/api/openapi.json").json()["paths"]
        route = "/api/v1/profiles/{profileId}/sync/"
        params = paths[route + "status"]["get"]["parameters"]
        assert sorted(p["name"] for p in params if p["in"] == "query") == [
            "cursor",
            "pageSize",
            "state",
        ]
        for operation in (
            paths[route + "exports"]["post"],
            paths[route + "exports/{identity}"]["delete"],
        ):
            assert any(
                p["name"] == "Idempotency-Key" and p["required"] for p in operation["parameters"]
            )
            assert "IDEMPOTENCY_CONFLICT" in operation["x-error-codes"]["409"]
        now = host.manager.clock()
        host.manager.clock = lambda: now
        profile, path = indexed(host, tmp_path)
        scheduler = IndexScheduler(host.manager)
        assert not success(profile.req("GET", "/sync/settings"))["enabled"]
        config = {"enabled": True, "intervalSeconds": 30, "paused": False}
        error(
            profile.req("PUT", "/sync/settings", role="reviewer", json=config),
            403,
            "OPERATION_FORBIDDEN",
        )
        error(
            profile.req("PUT", "/sync/settings", json={**config, "intervalSeconds": 29}),
            422,
            "SCHEMA_INVALID",
        )
        success(profile.req("PUT", "/sync/settings", json=config))
        scheduler.tick()

        def status():
            page = success(profile.req("GET", "/sync/status", params={"pageSize": 1}))
            assert page["total"] == 2 and page["nextCursor"]
            rest = success(
                profile.req("GET", "/sync/status", params={"cursor": page["nextCursor"]})
            )
            assert rest["items"][0]["state"] == "unconfigured"
            return page["items"][0]

        first = status()
        assert first["method"] == "full" and first["rowCount"] == 10
        with duckdb.connect(str(path)) as source:
            source.execute("UPDATE rows SET name='改' WHERE id='1'")
            source.execute("DELETE FROM rows WHERE id='2'")
            source.execute("INSERT INTO rows VALUES ('new','新增')")
        scheduler.tick()
        assert status()["indexVersion"] == first["indexVersion"]
        assert success(profile.req("GET", "/sync/status", params={"state": "behind"}))["total"] == 1
        now += timedelta(seconds=31)
        IndexScheduler(host.manager).tick()
        second = status()
        assert second["method"] == "incremental" and second["changes"] == {
            "added": 1,
            "modified": 1,
            "deleted": 1,
        }
        assert second["sourceVersion"] != first["sourceVersion"] and second["lagSeconds"] == 0
        with duckdb.connect(str(path)) as source:
            source.execute("INSERT INTO rows SELECT * FROM rows WHERE id='1'")
        now += timedelta(seconds=31)
        scheduler.tick()
        failed = status()
        assert failed["lastError"] and failed["indexVersion"] == second["indexVersion"]
        assert failed["state"] == "failed"
        due = failed["nextScheduledAt"]
        now += timedelta(seconds=31)
        scheduler.tick()
        assert status()["nextScheduledAt"] == due
        success(profile.req("PUT", "/sync/settings", json={**config, "paused": True}))
        assert status()["nextScheduledAt"] is None
        with duckdb.connect(str(path)) as source:
            source.execute("DELETE FROM rows WHERE id='1'")
            source.execute("UPDATE rows SET name='全部修改'")
        now += timedelta(seconds=90)
        scheduler.tick()
        assert status()["indexVersion"] == second["indexVersion"]
        success(profile.req("PUT", "/sync/settings", json=config))
        scheduler.tick()
        assert status()["method"] == "full" and status()["lastError"] is None
        with host.manager.open(profile.name).read() as db:
            assert db.execute(
                "SELECT count(*) FROM audit_events WHERE source='automatic'"
            ).fetchone()[0]
            assert (
                db.execute(
                    "SELECT count(*) FROM audit_events WHERE operation='indexSettingsChanged'"
                    " AND source='human'"
                ).fetchone()[0]
                == 3
            )
        weekly = {**config, "intervalSeconds": 7 * 86400}
        assert success(profile.req("PUT", "/sync/settings", json=weekly)) == weekly
        asset = success(profile.req("GET", "/assets"))["items"][0]["assetId"]
        mapping = object_map("LiveRecord", asset, {"id": "id", "name": "name"})
        profile.publish(draft([object_doc("LiveRecord"), mapping], base=1))
        live = success(profile.req("GET", "/sync/status", params={"state": "virtual"}))["items"]
        assert [(r["target"], bool(r["sourceVersion"])) for r in live] == [("LiveRecord", True)]
        assert live[0]["sourceObservedAt"] and "indexVersion" not in live[0]


def test_export_snapshot_idempotency_failures_and_deletion(tmp_path, monkeypatch):
    from server.kernel.objects import object_export

    with profile_host(tmp_path) as host:
        profile, source = indexed(host, tmp_path)
        first = success(profile.req("POST", "/read-models/CatalogEntry/build", json={}))
        store = host.manager.open(profile.name)
        before = source.read_bytes()
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_edits(
            ctx,
            [
                patch(editor, ctx, "CatalogEntry", "1", {"name": "行动写入"}),
                DeleteObject(
                    objectType="CatalogEntry",
                    primaryKey="2",
                    expectedVersion=editor.version(ctx, "CatalogEntry", "2"),
                ),
                CreateObject(
                    objectType="CatalogEntry",
                    primaryKey="new",
                    properties={"name": "新增"},
                    expectedVersion=editor.version(ctx, "CatalogEntry", "new", expect_absent=True),
                ),
            ],
            idempotency_key="edit",
        )
        path = "/sync/exports"
        args = {"json": {"objectTypes": ["CatalogEntry"]}, "headers": {"Idempotency-Key": "once"}}
        error(profile.req("POST", path, json=args["json"]), 422, "IDEMPOTENCY_KEY_REQUIRED")
        error(profile.req("POST", path, role="reviewer", **args), 403, "OPERATION_FORBIDDEN")
        with monkeypatch.context() as m:
            m.setattr(object_export, "MAX_OBJECT_EXPORT_ROWS", 2)
            error(profile.req("POST", path, **args), 413, "EXPORT_LIMIT")
        with monkeypatch.context() as m:
            m.setattr(object_export, "MAX_OBJECT_EXPORT_BYTES", 5)
            error(profile.req("POST", path, **args), 413, "EXPORT_LIMIT")
        assert not list((store.directory / "exports").iterdir())
        with ThreadPoolExecutor(2) as pool:
            a, b = list(
                pool.map(lambda _: success(profile.req("POST", path, **args), 201), range(2))
            )
        assert a == b and a["rowCount"] == 10 and a["tables"][0]["indexVersion"] == first["version"]
        file = store.directory / "exports" / a["fileName"]
        assert file.stat().st_size == a["bytes"]
        with duckdb.connect(str(file), read_only=True) as db:
            data = dict(db.execute("SELECT id,name FROM CatalogEntry").fetchall())
            assert data["1"] == "行动写入" and "2" not in data and data["new"] == "新增"
            assert (
                db.execute("SELECT index_version FROM _ontology.exports").fetchone()[0]
                == first["version"]
            )
        assert source.read_bytes() == before
        assert success(profile.req("GET", path))["items"] == [a]
        error(
            profile.req("POST", path, headers=args["headers"], json={"objectTypes": ["Unmapped"]}),
            409,
            "IDEMPOTENCY_CONFLICT",
        )
        err_args = {"headers": {"Idempotency-Key": "remove"}}
        error(profile.req("DELETE", path + "/source.duckdb", **err_args), 404, "EXPORT_NOT_FOUND")
        assert success(profile.req("DELETE", path + "/" + a["id"], **err_args))["deleted"]
        assert success(profile.req("DELETE", path + "/" + a["id"], **err_args))["deleted"]
        assert not file.exists() and success(profile.req("GET", path))["items"] == []
        with store.read() as db:
            assert (
                db.execute(
                    "SELECT count(*) FROM audit_events WHERE operation LIKE 'objectDataExport%'"
                ).fetchone()[0]
                == 2
            )


def test_index_write_rollback_and_interrupted_export_recovery(tmp_path, monkeypatch):
    from server.kernel import DomainError, ProfileManager
    from server.kernel.binding import materialization
    from server.kernel.objects import object_export
    from server.kernel.objects.object_export import ObjectExports

    with profile_host(tmp_path) as host:
        profile, path = indexed(host, tmp_path)
        store = host.manager.open(profile.name)
        old = success(profile.req("POST", "/read-models/CatalogEntry/build", json={}))
        with duckdb.connect(str(path)) as db:
            db.execute("UPDATE rows SET name='新版' WHERE id='1'")
        write = materialization.write_records

        def interrupted(*args):
            write(*args)
            raise RuntimeError("落盘中断")

        with monkeypatch.context() as patcher:
            patcher.setattr(materialization, "write_records", interrupted)
            error(
                profile.req("POST", "/read-models/CatalogEntry/refresh", json={}),
                409,
                "READ_MODEL_REFRESH_FAILED",
            )
        assert success(profile.req("GET", "/objects/CatalogEntry/1"))["title"] == "条目1"
        with store.read() as db:
            assert db.execute("SELECT count(*) FROM read_model_versions").fetchone()[0] == 1
            assert db.execute("SELECT count(*) FROM read_model_attempts").fetchone()[0] == 0
        new = success(profile.req("POST", "/read-models/CatalogEntry/refresh", json={}))
        assert new["method"] == "incremental" and new["version"] != old["version"]
        args = {
            "headers": {"Idempotency-Key": "recover"},
            "json": {"objectTypes": ["CatalogEntry"]},
        }
        link = object_export.os.link

        def stop_after_link(*args):
            link(*args)
            raise DomainError("EXPORT_WRITE_FAILED", "文件登记中断", 409)

        with monkeypatch.context() as patcher:
            patcher.setattr(object_export.os, "link", stop_after_link)
            error(profile.req("POST", "/sync/exports", **args), 409, "EXPORT_WRITE_FAILED")
        reopened = ProfileManager(host.manager.root, {profile.name})
        ObjectExports(reopened.open(profile.name)).recover()
        result = success(profile.req("POST", "/sync/exports", **args), 201)
        assert success(profile.req("GET", "/sync/exports"))["items"] == [result]
        assert [p.name for p in (store.directory / "exports").iterdir()] == [result["fileName"]]
        assert result["tables"][0]["indexVersion"] == new["version"]
        with store.read() as db:
            assert (
                db.execute(
                    "SELECT count(*) FROM audit_events WHERE operation='objectDataExported'"
                ).fetchone()[0]
                == 1
            )
