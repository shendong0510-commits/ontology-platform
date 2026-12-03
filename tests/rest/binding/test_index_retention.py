"""在临时对象库发布 60 版，对比同一组修改在保留期内、跨保留期的磁盘占用。"""

import json
from datetime import timedelta

import duckdb

from server.kernel.binding.index_retention import prune
from server.kernel.storage.clock import timestamp
from tests.fixtures.definitions import common, draft
from tests.fixtures.http_host import success
from tests.rest.binding.test_index_sync import indexed
from tests.rest.in_process import profile_host

VERSIONS = 60
ROWS = 2_000


def size(store):
    with store.read() as db:
        pages = db.execute("PRAGMA page_count").fetchone()[0]
        free = db.execute("PRAGMA freelist_count").fetchone()[0]
        page = db.execute("PRAGMA page_size").fetchone()[0]
        versions = db.execute("SELECT count(*) FROM read_model_versions").fetchone()[0]
        records = db.execute("SELECT count(*) FROM read_model_objects").fetchone()[0]
    return {
        "allocatedBytes": pages * page,
        "usedBytes": (pages - free) * page,
        "versions": versions,
        "records": records,
    }


def run_history(directory, aged):
    with profile_host(directory) as host:
        profile, source = indexed(host, directory)
        store = host.manager.open(profile.name)
        route = "/read-models/CatalogEntry/"
        with duckdb.connect(str(source)) as conn:
            conn.execute(
                "INSERT INTO rows SELECT i::VARCHAR, repeat('原',30) FROM range(10,?) t(i)", [ROWS]
            )
        first = success(profile.req("POST", route + "build", json={}))
        receipt = success(
            profile.req(
                "POST",
                "/sync/exports",
                headers={"Idempotency-Key": "version-one"},
                json={"objectTypes": ["CatalogEntry"]},
            ),
            201,
        )
        assert receipt["tables"][0]["indexVersion"] == first["version"]
        archived = store.directory / "exports" / receipt["fileName"]
        with store.read() as snapshot:
            # 在旧事务建立视图后发布和回收，读者仍能读取旧行。
            original = snapshot.execute("SELECT count(*) FROM read_model_objects").fetchone()[0]
            for n in range(1, VERSIONS):
                if aged:
                    # 时间分布：前 38 版在七天以前，后 22 版在七天之内。
                    days = VERSIONS - n if n <= 38 else 0
                    build_time = timestamp(
                        lambda age=days: host.manager.clock() - timedelta(days=age)
                    )
                    with store.transaction() as db:
                        db.execute(
                            "UPDATE read_model_versions SET built_at=? WHERE version IN "
                            "(SELECT version FROM read_model_heads)",
                            (build_time,),
                        )
                with duckdb.connect(str(source)) as conn:
                    conn.execute(
                        "UPDATE rows SET name=concat(repeat('字',30),?) WHERE id::INT % 8=?",
                        [str(n), n % 8],
                    )
                refreshed = success(profile.req("POST", route + "refresh", json={}))
                assert refreshed["changes"]["modified"] == ROWS // 8
            assert (
                snapshot.execute("SELECT count(*) FROM read_model_objects").fetchone()[0]
                == original
            )
        with duckdb.connect(str(archived), read_only=True) as export:
            assert export.execute("SELECT count(*) FROM CatalogEntry").fetchone()[0] == ROWS
        row = success(profile.req("GET", "/objects/CatalogEntry/0"))
        assert row["properties"]["name"].endswith("56")
        if aged:
            with store.read() as db:
                counts = db.execute(
                    "SELECT sum(json_extract(outcome,'$.versions')) FROM audit_events "
                    "WHERE operation='readModelHistoryPruned'"
                ).fetchone()[0]
                assert counts == 38
        return size(store)


def test_sixty_publications_retain_union_and_do_not_break_export_or_snapshot(tmp_path):
    control = run_history(tmp_path / "recent", False)
    retained = run_history(tmp_path / "retained", True)
    print("60 versions (before / after retention)", control, retained)
    assert (control["versions"], retained["versions"]) == (60, 22)
    assert retained["records"] < control["records"] and retained["usedBytes"] < control["usedBytes"]


def test_pending_approval_pins_its_published_version_until_closed(tmp_path):
    with profile_host(tmp_path) as host:
        profile, source = indexed(host, tmp_path)
        store = host.manager.open(profile.name)
        route = "/read-models/CatalogEntry/"
        action = {
            **common("actionType", "RenameEntry"),
            "submissionCriteria": {"all": []},
            "parameters": [
                {
                    "apiName": "item",
                    "required": True,
                    "dataType": {"base": "objectRef", "array": False, "objectType": "CatalogEntry"},
                }
            ],
            "rules": [
                {
                    "kind": "modifyObject",
                    "targetParameter": "item",
                    "set": {"name": {"literal": "复核名称"}},
                }
            ],
        }
        profile.publish(draft([action], 1))
        version = success(profile.req("POST", route + "build", json={}))["version"]
        params = {"item": {"objectType": "CatalogEntry", "primaryKey": "0"}}
        preview = success(
            profile.req("POST", "/actions/RenameEntry/preview", json={"parameters": params})
        )
        proposal = success(
            profile.req(
                "POST",
                "/actions/RenameEntry/proposals",
                json={
                    "previewId": preview["previewId"],
                    "digest": preview["digest"],
                },
            ),
            201,
        )
        path = "/action-proposals/" + proposal["id"]
        approved = success(
            profile.req(
                "POST",
                path + "/review",
                role="reviewer",
                json={
                    "decision": "approve",
                    "digest": preview["digest"],
                },
            )
        )
        assert approved["status"] == "approved" and "indexVersions" not in approved
        with store.transaction() as db:
            stored = json.loads(
                db.execute("SELECT document_json FROM action_requests").fetchone()[0]
            )
            assert stored["indexVersions"] == [version]
            aged = timestamp(lambda: host.manager.clock() - timedelta(days=8))
            db.execute("UPDATE read_model_versions SET built_at=? WHERE version=?", (aged, version))
        # 连续发布新版本，让第一版同时越过数量和时间门槛。
        for n in range(21):
            with duckdb.connect(str(source)) as db:
                db.execute("UPDATE rows SET name=? WHERE id='1'", [str(n)])
            success(profile.req("POST", route + "refresh", json={}))
        with store.transaction() as db:
            assert db.execute(
                "SELECT 1 FROM read_model_versions WHERE version=?", (version,)
            ).fetchone()
            # 第三批的批准没有索引列表，用预览时刻定位同一个历史版本。
            db.execute(
                "UPDATE action_requests SET document_json="
                "json_remove(document_json,'$.indexVersions')"
            )
            prune(db, host.manager.clock)
            assert db.execute(
                "SELECT 1 FROM read_model_versions WHERE version=?", (version,)
            ).fetchone()
        # 行动原有的对象版本核对会结束本次批准，下一次索引才可回收其证据。
        assert success(profile.req("GET", path))["status"] == "expired"
        success(profile.req("POST", route + "refresh", json={}))
        with store.transaction() as db:
            assert not db.execute(
                "SELECT 1 FROM read_model_versions WHERE version=?", (version,)
            ).fetchone()
            recent = {
                r[0]
                for r in db.execute(
                    "SELECT version FROM read_model_versions ORDER BY rowid DESC LIMIT 20"
                )
            }
            db.execute("UPDATE read_model_versions SET built_at=?", (aged,))
            prune(db, host.manager.clock)
            assert {r[0] for r in db.execute("SELECT version FROM read_model_versions")} == recent
