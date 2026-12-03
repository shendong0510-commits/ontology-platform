"""用中性对象和实际 DuckDB 来源测量整组构建与增量刷新。"""

import ctypes
import os
from threading import Event, Thread
from time import perf_counter

import duckdb

from tests.fixtures.bindings import foreign_map, object_map
from tests.fixtures.definitions import draft, link_doc, object_doc, property_doc
from tests.fixtures.http_host import success
from tests.rest.in_process import profile_host


def working_set():
    if os.name != "nt":
        import resource

        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024

    class Memory(ctypes.Structure):
        _fields_ = [("size", ctypes.c_ulong), ("faults", ctypes.c_ulong)] + [
            (name, ctypes.c_size_t)
            for name in (
                "peak",
                "current",
                "peakPaged",
                "paged",
                "peakNonpaged",
                "nonpaged",
                "pagefile",
                "peakPagefile",
            )
        ]

    info = Memory()
    info.size = ctypes.sizeof(info)
    handle = ctypes.c_void_p(-1)
    if not ctypes.windll.psapi.GetProcessMemoryInfo(handle, ctypes.byref(info), info.size):
        raise ctypes.WinError()
    return info.current


def measured(profile, op):
    peaks = [working_set()]
    stop = Event()

    def sample():
        while not stop.wait(0.01):
            peaks[0] = max(peaks[0], working_set())

    thread = Thread(target=sample)
    thread.start()
    try:
        started = perf_counter()
        result = success(profile.req("POST", "/read-models/RecordA/" + op, json={}))
        duration = perf_counter() - started
    finally:
        stop.set()
        thread.join()
    print(f"{op} {duration:.3f} s, peak working set {max(peaks[0], working_set()) / 2**20:.1f} MiB")
    return result


def test_connected_index_capacity(tmp_path):
    names = ["Record" + chr(65 + i) for i in range(18)]
    path = tmp_path / "records.duckdb"
    with duckdb.connect(str(path)) as source:
        for name in names:
            source.execute(
                f"CREATE TABLE {name} AS SELECT i::VARCHAR AS id, concat('记录', i) AS name, "
                "i::VARCHAR AS parent FROM range(2000) t(i)"
            )
    with profile_host(tmp_path) as host:
        profile = host.archive()
        success(
            profile.req("POST", "/sources", json={"displayName": "档案", "path": str(path)}), 201
        )
        assets = success(profile.req("GET", "/assets", params={"pageSize": 100}))["items"]
        ids = {a["locator"]["table"]: a["assetId"] for a in assets if a.get("locator")}
        docs = []
        for i, name in enumerate(names):
            obj = object_doc(name)
            obj["properties"].append(property_doc("parent", name))
            binding = object_map(name, ids[name], {p: p for p in ("id", "name", "parent")})
            docs.extend((obj, {**binding, "readMode": "materialized"}))
            for distance in (1, 2) if i < 7 else (1,):
                target = names[(i + distance) % len(names)]
                link = link_doc(name + target, name, target, "to" + target, "from" + name)
                fk = foreign_map(link["apiName"], name, "parent")
                docs.extend((link, {**fk, "readMode": "materialized"}))
        profile.publish(draft(docs))
        full = measured(profile, "build")
        assert full["method"] == "full" and full["changes"] == {
            "added": 86_000,
            "modified": 0,
            "deleted": 0,
        }
        with duckdb.connect(str(path)) as source:
            for name in names:
                source.execute(f"UPDATE {name} SET name='新记录', parent='1999' WHERE id::INT < 20")
        delta = measured(profile, "refresh")
        assert delta["method"] == "incremental"
        assert delta["changes"] == {"added": 0, "modified": 860, "deleted": 0}
        with host.manager.open(profile.name).read() as db:
            for table, count in (("objects", 360), ("pairs", 500)):
                sql = f"SELECT count(*) FROM read_model_{table} WHERE version=?"
                assert db.execute(sql, (delta["version"],)).fetchone()[0] == count
        assert success(profile.req("GET", "/objects/RecordA/0"))["title"] == "新记录"
