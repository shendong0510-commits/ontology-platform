"""用同一份临时档案复现并发排队，检查读写超时的 HTTP 契约。"""

import math
import sqlite3
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from server.kernel import AuthContext, OntologyService
from tests.fixtures.bindings import library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import success
from tests.rest.in_process import profile_host


@pytest.mark.parametrize("read_work_seconds", [0, 0.3])
def test_32_mixed_requests(tmp_path, monkeypatch, read_work_seconds):
    original = OntologyService.publish_settings

    def read_settings(service, ctx):
        with service.store.read():
            time.sleep(read_work_seconds)
            return original(service, ctx)

    monkeypatch.setattr(OntologyService, "publish_settings", read_settings)
    with profile_host(tmp_path) as host:
        profile = host.archive()
        barrier = Barrier(32)

        def request(i):
            barrier.wait(timeout=15)
            start = time.perf_counter()
            if i % 4:
                response = profile.req("GET", "/settings")
            else:
                response = profile.req("PUT", "/settings", json={"publishPolicy": "reviewed"})
            return response.status_code, time.perf_counter() - start

        with ThreadPoolExecutor(max_workers=32) as pool:
            results = list(pool.map(request, range(32)))
        statuses = Counter(status for status, _ in results)
        p95 = sorted(t for _, t in results)[math.ceil(len(results) * 0.95) - 1]
        print(f"concurrency=32 read_work={read_work_seconds} statuses={statuses} p95={p95:.3f}s")
        assert statuses == {200: 32}


def test_reader_and_writer_during_external_write(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        definitions, bindings = library_bindings()
        profile.publish(draft([*definitions, *bindings]))
        assert profile.req("GET", "/settings").status_code == 200
        holder = sqlite3.connect(store.ontology_path)
        try:
            holder.execute("BEGIN IMMEDIATE")
            holder.execute("UPDATE profile_meta SET value='reviewed' WHERE key='publishPolicy'")
            response = profile.req("GET", "/settings")
            assert response.status_code == 200
            assert response.json()["data"]["publishPolicy"] == "direct"
            first = success(profile.req("POST", "/objects/LoanRecord/search", json={"pageSize": 1}))
            second = success(
                profile.req(
                    "POST",
                    "/objects/LoanRecord/search",
                    json={
                        "pageSize": 1,
                        "cursor": first["nextCursor"],
                    },
                )
            )
            assert second["nextCursor"] is None and second["items"] != first["items"]
            history = OntologyService(store).history(AuthContext(profile.operator))
            assert sum(r["operation"] == "instancesRead" for r in history["audit"]) == 2
            busy = profile.req("PUT", "/settings", json={"publishPolicy": "reviewed"})
            assert busy.status_code == 503
            error = busy.json()["error"]
            assert error["code"] == "PROFILE_BUSY"
            assert error["recovery"]["retryable"]
            assert busy.headers["Retry-After"] == "1"
        finally:
            holder.close()
        # 主库归档中途回滚后，日志仍可读取；再次归档只写一次。
        with pytest.raises(RuntimeError, match="归档中断"), store.transaction():
            raise RuntimeError("归档中断")
        with store.read() as db:
            assert (
                db.execute(
                    "SELECT count(*) FROM audit_events WHERE operation='instancesRead'"
                ).fetchone()[0]
                == 0
            )
        with sqlite3.connect(store.directory / "read-journal.sqlite") as journal:
            with pytest.raises(sqlite3.IntegrityError, match="append only"):
                journal.execute("DELETE FROM audit_events")
        assert profile.req("PUT", "/settings", json={"publishPolicy": "reviewed"}).is_success
        with host.manager.open(profile.name).read() as db:
            assert (
                db.execute(
                    "SELECT count(*) FROM audit_events WHERE operation='instancesRead'"
                ).fetchone()[0]
                == 2
            )


def test_concurrent_object_reads_commit_each_audit_once(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        definitions, bindings = library_bindings()
        profile.publish(draft([*definitions, *bindings]))
        barrier = Barrier(32)

        def request(i):
            barrier.wait(timeout=15)
            if i % 4:
                response = profile.req("GET", "/objects/LoanRecord/LN-100")
            else:
                response = profile.req("PUT", "/settings", json={"publishPolicy": "reviewed"})
            assert response.status_code == 200, response.text
            return response.headers["X-Request-ID"]

        with ThreadPoolExecutor(max_workers=32) as pool:
            ids = list(pool.map(request, range(32)))
        history = OntologyService(store).history(AuthContext(profile.operator))
        audit_ids = [r["request_id"] for r in history["audit"] if r["operation"] == "instancesRead"]
        assert sorted(audit_ids) == sorted(identity for i, identity in enumerate(ids) if i % 4)
