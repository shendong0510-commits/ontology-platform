"""用带偏移的时间、空数组和视图核验 UTC 投影与筛选下推。"""

import duckdb

from server.kernel.binding.source_reader import RegisteredSourceReader
from tests.fixtures.bindings import object_map
from tests.fixtures.definitions import draft, object_doc, property_doc
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host


def test_time_zone_view_pushdown_and_precision(tmp_path, monkeypatch):
    path = tmp_path / "instants.duckdb"
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE events (id VARCHAR, name VARCHAR, at_time TIMESTAMPTZ)")
        db.execute(
            "INSERT INTO events VALUES ('a','原始','2026-01-01 08:00:00.123+08'),"
            "('b','空', NULL), ('c','较晚','2026-01-01 03:00:00-01')"
        )
        db.execute(
            "CREATE VIEW event_view AS SELECT *, CASE WHEN at_time IS NULL THEN NULL "
            "ELSE [at_time,at_time] END AS instants FROM events"
        )
        db.execute("CREATE VIEW unsupported AS SELECT TIMESTAMP_NS '2026-01-01' AS secret_clock")
        db.execute(
            "CREATE VIEW bad_view AS SELECT id, CAST(name AS INTEGER) AS bad_count FROM events"
        )
    with profile_host(tmp_path) as host:
        profile = host.archive()
        success(
            profile.req("POST", "/sources", json={"displayName": "事件源", "path": str(path)}), 201
        )
        assets = success(profile.req("GET", "/assets"))["items"]
        ids = {a["locator"]["table"]: a["assetId"] for a in assets}
        err = error(
            profile.req("GET", "/assets/" + ids["unsupported"] + "/preview"),
            409,
            "SOURCE_TYPE_UNSUPPORTED",
        )
        assert all(s in err["message"] for s in ("unsupported", "secret_clock", "TIMESTAMP_NS"))
        assert str(path) not in err["message"]
        failed = error(
            profile.req("GET", "/assets/" + ids["bad_view"] + "/preview"), 409, "SOURCE_UNAVAILABLE"
        )
        assert all(s in failed["message"] for s in ("bad_view", "bad_count", "INTEGER"))
        assert str(path) not in failed["message"] and "原始" not in failed["message"]
        obj = object_doc("EventRecord")
        for name, array in (("at", False), ("instants", True)):
            p = property_doc(name, "EventRecord")
            p.update(required=False, dataType={"base": "timestamp", "array": array})
            obj["properties"].append(p)
        binding = object_map(
            "EventRecord",
            ids["event_view"],
            {"id": "id", "name": "name", "at": "at_time", "instants": "instants"},
        )
        profile.publish(draft([obj, binding]))
        pushed = []
        original = RegisteredSourceReader.query_page

        def query(reader, *args):
            result = original(reader, *args)
            pushed.append(result is not None)
            return result

        monkeypatch.setattr(RegisteredSourceReader, "query_page", query)

        def search(condition):
            return success(
                profile.req(
                    "POST",
                    "/objects/EventRecord/search",
                    json={
                        "filter": condition,
                        "sort": [{"property": "at", "direction": "asc"}],
                    },
                )
            )["items"]

        rows = search({"property": "at", "op": "lte", "value": "2026-01-01T00:00:00.123Z"})
        assert [r["primaryKey"] for r in rows] == ["a"]
        assert rows[0]["properties"]["instants"] == ["2026-01-01T00:00:00.123Z"] * 2
        assert search({"property": "at", "op": "isNull"})[0]["properties"]["instants"] is None
        assert pushed and all(pushed)
        with duckdb.connect(str(path)) as db:
            db.execute("UPDATE events SET at_time='2026-01-01 01:02:03.123456+03' WHERE id='a'")
        err = error(
            profile.req("GET", "/assets/" + ids["event_view"] + "/preview"),
            409,
            "SOURCE_VALUE_UNSUPPORTED",
        )
        assert "event_view" in err["message"] and "at_time" in err["message"]
        assert "123456" not in err["message"] and str(path) not in err["message"]
