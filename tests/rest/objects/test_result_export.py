"""验证HTTP 接口在临时档案中的行为。"""

import csv
import io
import json

from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.mcp_integration.test_protocol import issue
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.functions.test_derived_properties import fixture
from tests.rest.in_process import profile_host


def test_bounded_result_export_matches_view_and_saved_set(tmp_path, monkeypatch):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, fn, scope, catalog = fixture()
        catalog["tables"][0]["rows"][0]["name"] = '=示意,"材料"\n第一行'
        load_assets(host.manager.open(profile.name), catalog)
        profile.publish(draft([*docs, *bindings, fn, scope]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        search = "/objects/BookItem/search"
        export = "/objects/BookItem/export"
        query = {
            "filter": {"property": "demand", "op": "gte", "value": "100"},
            "sort": [{"property": "id", "direction": "desc"}],
            "select": ["id", "name", "alert"],
            "pageSize": 1,
        }
        spec = {"query": query, "fields": ["alert", "name"], "format": "json", "mode": "full"}

        def post(path, payload, token=grant):
            return consume(profile, token, "POST", path, json=payload)

        first = success(post(search, query))
        saved = success(
            post("/saved-object-sets", {"name": "材料", "objectType": "BookItem", "query": query}),
            201,
        )
        file = success(post(export, spec))
        result = json.loads(file["content"])
        assert result["rows"][0]["alert"]["error"] == first["items"][0]["derived"]["alert"]["error"]
        assert result["rows"][1] == {"alert": "100", "name": '=示意,"材料"\n第一行'}
        meta = result["metadata"]
        assert meta["matchedCount"] == meta["rowCount"] == 2 and meta["rowOffset"] == 0
        assert meta["query"] == query and meta["readContext"] == file["readContext"]
        assert meta["identity"]["role"] == "consumer" and meta["identity"]["actorId"]
        assert meta["readContext"]["observedAt"] and meta["readContext"]["asOf"]
        assert "assetId" not in file["content"] and grant["token"] not in file["content"]
        csv_spec = {
            "fields": spec["fields"],
            "savedSetId": saved["id"],
            "cursor": first["nextCursor"],
            "expectedDependencyFingerprint": first["readContext"]["dependencyFingerprint"],
            "format": "csv",
            "mode": "currentPage",
        }
        csv_file = success(post(export, csv_spec))
        assert csv_file["content"].startswith("\ufeff") and csv_file["filename"].endswith(".csv")
        header, columns, row = csv.reader(io.StringIO(csv_file["content"][1:], newline=""))
        csv_meta = json.loads(header[1])
        assert csv_meta["rowOffset"] == csv_meta["rowCount"] == 1
        assert csv_meta["savedSetId"] == saved["id"] and "cursor" not in csv_meta["query"]
        assert columns == spec["fields"] and row == ["100", "'=" + '示意,"材料"\n第一行']
        error(post(export, {**spec, "fields": ["demand"]}), 422, "QUERY_SELECT_FIELDS")
        error(
            post(export, {**spec, "expectedDependencyFingerprint": "0" * 64}),
            409,
            "READ_CONTEXT_STALE",
        )
        limited = issue(profile, "consumer", ["instances:read"], scope)
        error(post(export, csv_spec, limited), 404, "RESOURCE_NOT_FOUND")
        empty = {**query, "filter": {"property": "id", "op": "eq", "value": "missing"}}
        error(post(export, {**spec, "query": empty}, limited), 403, "OPERATION_FORBIDDEN")
        with monkeypatch.context() as limits:
            limits.setattr("server.kernel.objects.result_export.MAX_EXPORT_DERIVED_PAGES", 1)
            plain = success(post(export, {**spec, "fields": ["id"], "query": {"pageSize": 1}}))
            assert json.loads(plain["content"])["rows"] == [{"id": "BK-1"}, {"id": "BK-2"}]
            rejected = error(post(export, spec), 413, "EXPORT_LIMIT_EXCEEDED")
            assert rejected["details"] == [{"unit": "derivedPages", "limit": 1, "actual": 2}]
        with monkeypatch.context() as limits:
            limits.setattr("server.kernel.objects.result_export.MAX_EXPORT_ROWS", 1)
            rejected = error(post(export, spec), 413, "EXPORT_LIMIT_EXCEEDED")
            assert rejected["details"] == [{"unit": "rows", "limit": 1, "actual": 2}]
