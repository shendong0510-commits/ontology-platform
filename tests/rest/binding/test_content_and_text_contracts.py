"""检查可信目录、中文标点迁移、建议，以及 DuckDB 注释对既有挂接的影响。"""

import json
import shutil
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import duckdb
import pytest

from server.kernel.functions.trusted_discovery import discover, pin
from server.kernel.storage import normalization
from server.kernel.storage.normalization import fingerprint
from tests.fixtures.bindings import object_map, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_execution import approved_request, command, install_action
from tests.rest.actions.test_action_requests import action_definition
from tests.rest.binding.test_index_sync import indexed
from tests.rest.governance.test_publication import check, confirmation
from tests.rest.in_process import profile_host
from tests.rest.ontology.test_value_types import merge, value_type
from tests.rest.ontology.test_value_types import pin as pin_value_type


def test_local_registry_names_digests_duplicates_and_version_pins(tmp_path):
    content = tmp_path / "different-directory-name"
    fixture = Path(__file__).resolve().parents[2] / "fixtures/content_manifest"
    shutil.copytree(fixture, content)
    directory = content / "ontology/functions"
    path = directory / "registry.json"
    pin(content)
    registered, refused = discover([content])
    assert set(registered) == {("sample-content.EchoValue", "1.0.0")} and not refused
    specs = json.loads(path.read_text("utf-8"))
    shared = directory / specs[0]["shared"][0]
    with shared.open("a", encoding="utf-8") as stream:
        stream.write("\n# 修改共享取值逻辑\n")
    items, rejected = discover([content])
    assert not items and len(rejected) == 1
    with pytest.raises(ValueError, match="先升"):
        pin(content)
    specs[0]["implementationVersion"] = "9.0.0"
    specs.append({**specs[0], "implementationVersion": "10.0.0"})
    path.write_text(json.dumps(specs), encoding="utf-8")
    pin(content)
    specs = json.loads(path.read_text("utf-8"))
    assert len(discover([content])[0]) == 2
    path.write_text(json.dumps([*specs, specs[0]]), encoding="utf-8")
    items, rejected = discover([content])
    assert set(items) == {("sample-content.EchoValue", "10.0.0")} and len(rejected) == 2
    assert {r["id"] for r in rejected} == {"sample-content.EchoValue"}


def test_comments_preserve_original_schema_and_readable_index(tmp_path):
    with profile_host(tmp_path) as host:
        profile, path = indexed(host, tmp_path)
        asset = success(profile.req("GET", "/assets"))["items"][0]["assetId"]
        endpoint = "/assets/" + asset
        before = success(profile.req("GET", endpoint))
        built = success(profile.req("POST", "/read-models/CatalogEntry/build", json={}))
        assert before["tableComment"] is None and before["columns"][1]["comment"] is None
        with duckdb.connect(str(path)) as db:
            db.execute("COMMENT ON TABLE rows IS '单据（当前），状态：有效'")
            db.execute("COMMENT ON COLUMN rows.name IS '名称（中文）'")
        live = success(profile.req("GET", endpoint))
        assert live["tableComment"] == "单据（当前），状态：有效"
        assert live["columns"][1]["comment"] == "名称（中文）"
        success(profile.req("POST", "/sources/" + before["sourceId"] + "/refresh", json={}))
        after = success(profile.req("GET", endpoint))
        assert after["tableComment"] == "单据（当前），状态：有效"
        assert after["columns"][1]["comment"] == "名称（中文）"
        assert after["schemaHash"] == before["schemaHash"] and after["schemaVersion"] == 1
        state = success(profile.req("GET", "/read-models/CatalogEntry"))
        assert state["readable"] and state["version"] == built["version"]
        observed = success(profile.req("POST", "/read-models/CatalogEntry/refresh", json={}))
        assert observed["version"] == built["version"]
        assert observed["changes"] == {"added": 0, "modified": 0, "deleted": 0}


def test_new_text_survives_confirmation_export_and_import(tmp_path):
    sample = "新名称，（）："
    with profile_host(tmp_path) as host:
        source, target = host.archive(), host.archive("copy")
        obj = object_doc("Parcel")
        obj.update(displayName=sample, description=sample, aliases=[sample])
        obj["properties"][0]["description"] = ""
        cs = success(source.req("POST", "/changesets", json=draft([obj])), 201)
        verified = check(source, cs)
        assert verified["valid"] and verified["warnings"] == []
        assert {a["ruleId"] for a in verified["advisories"]} >= {
            "PROPERTY_DOC_MISSING",
            "ISOLATED_TYPE",
        }
        success(
            source.req(
                "POST",
                f"/changesets/{cs['id']}/publish",
                json=confirmation(verified),
                headers={"Idempotency-Key": "publish"},
            )
        )
        exported = success(source.req("GET", "/exports"))
        assert sample in exported["yaml"]
        payload = {"base_version": 0, "yaml": exported["yaml"]}
        preview = success(target.req("POST", "/imports/preview", json=payload))
        imported = success(
            target.req("POST", "/imports", json={**payload, "previewHash": preview["previewHash"]}),
            201,
        )["changeSet"]
        success(merge(target, *target.approve(imported)))
        data = success(target.req("GET", "/metadata/resources/" + obj["rid"]))
        assert data["displayName"] == data["description"] == data["aliases"][0] == sample
        assert normalization.normalize({"apiName": "Ａ", "primaryKey": "Ａ"}) == {
            "apiName": "A",
            "primaryKey": "A",
        }
        assert fingerprint({"literal": sample}) != fingerprint({"literal": "新名称,():"})


def test_action_text_keeps_its_punctuation_in_the_object(tmp_path):
    text = "确认收货，（）："
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        obj, binding, catalog = typed_catalog()
        obj["editsEnabled"] = True
        load_assets(store, catalog)
        action = action_definition()
        action["rules"][0]["set"]["name"] = {"literal": text}
        action["submissionCriteria"]["all"][0]["failureMessage"] = text
        profile.publish(draft([obj, binding, action]))
        approved = approved_request(profile)
        assert any(c["after"] == text for c in approved["changes"])
        assert success(command(profile, approved, "execute", "wording"))["status"] == "executed"
        assert success(profile.req("GET", "/objects/SampleRecord/1"))["title"] == text
        for name in (text, "确认收货,():"):
            result = success(
                profile.req(
                    "POST",
                    "/objects/SampleRecord/search",
                    json={"filter": {"property": "name", "op": "eq", "value": name}},
                )
            )
            assert [item["title"] for item in result["items"]] == [text]


def test_legacy_approved_changes_and_action_keep_digests(tmp_path, monkeypatch):
    # 复现第三批的写入格式：所有键和值均按 NFKC 落库。移除旧规范化器后重新打开。
    with profile_host(tmp_path) as host:
        profile = host.archive()
        with monkeypatch.context() as previous:
            previous.setattr(
                normalization,
                "unicodedata",
                SimpleNamespace(normalize=lambda form, text: unicodedata.normalize("NFKC", text)),
            )
            store = install_action(profile)
            approved = approved_request(profile)
            obj = object_doc("Pallet")
            obj.update(displayName="旧名称，（）：", description="旧说明，（）：")
            cs = success(profile.req("POST", "/changesets", json=draft([obj], 1)), 201)
            proposal, report = profile.approve(cs, comment="旧意见，（）：")
            with store.read() as db:
                raw = dict(db.execute("SELECT rid,document_json FROM resources"))
                hashes = {rid: fingerprint(json.loads(doc)) for rid, doc in raw.items()}
        with host.manager.open(profile.name).read() as db:
            reopened = dict(db.execute("SELECT rid,document_json FROM resources"))
        assert reopened == raw
        assert {rid: fingerprint(json.loads(doc)) for rid, doc in reopened.items()} == hashes
        assert success(merge(profile, proposal, report))["digest"] == report["digest"]
        assert (
            success(profile.req("GET", "/metadata/resources/" + obj["rid"]))["displayName"]
            == "旧名称,():"
        )
        executed = success(command(profile, approved, "execute", "after-upgrade"))
        assert executed["status"] == "executed" and executed["digest"] == approved["digest"]


def _paired_source(profile, path):
    with duckdb.connect(str(path)) as db:
        for name in ("Clock", "Demand"):
            db.execute(f"CREATE TABLE {name} AS SELECT '1' AS id, '旧版' AS name")
    success(profile.req("POST", "/sources", json={"displayName": "成批", "path": str(path)}), 201)
    assets = success(profile.req("GET", "/assets"))["items"]
    docs = []
    for asset in assets:
        name = asset["locator"]["table"]
        docs.extend(
            [
                object_doc(name),
                {
                    **object_map(name, asset["assetId"], {"id": "id", "name": "name"}),
                    "readMode": "materialized",
                },
            ]
        )
    profile.publish(draft(docs))
    version = success(profile.req("POST", "/read-models/Clock/build", json={}))["version"]
    return version, assets


def test_failed_source_batch_still_serves_both_independent_tables(tmp_path):
    path = tmp_path / "paired.duckdb"
    with profile_host(tmp_path) as host:
        p = host.archive()
        old, assets = _paired_source(p, path)
        with duckdb.connect(str(path)) as db:
            db.execute("UPDATE Demand SET name='下一版'")
            db.execute("INSERT INTO Clock SELECT * FROM Clock")
        # 即便先预览过新来源，失败的候选也不能改变对象库的有效头。
        success(p.req("GET", f"/assets/{assets[0]['assetId']}/preview"))
        error(
            p.req("POST", "/read-models/Demand/refresh", json={}), 409, "READ_MODEL_REFRESH_FAILED"
        )
        for name in ("Clock", "Demand"):
            assert success(p.req("GET", f"/read-models/{name}"))["version"] == old
            assert success(p.req("GET", f"/objects/{name}/1"))["title"] == "旧版"


def test_source_batch_members_switch_in_one_read_snapshot(tmp_path, monkeypatch):
    from server.kernel.binding import materialization
    from server.kernel.binding.binding_checks import BindingInspector
    from server.kernel.binding.materialized_storage import read_model_state
    from server.kernel.storage.clock import timestamp
    from server.kernel.storage.profile_store import current_documents

    path = tmp_path / "paired.duckdb"
    with profile_host(tmp_path) as host:
        profile = host.archive()
        old_version, _ = _paired_source(profile, path)
        store = host.manager.open(profile.name)
        with store.read() as db:
            inspector = BindingInspector(current_documents(db), {})
        targets = {binding["target"]: binding for binding in inspector.bindings.values()}

        def observe(db):
            now = timestamp(store.manager.clock)
            clock, demand = (
                read_model_state(db, inspector, targets[name], now).member
                for name in ("Clock", "Demand")
            )
            assert clock.version == demand.version
            return clock.version, clock.one(db, "1")["name"], demand.one(db, "1")["name"]

        prepared, sampled, stop = Event(), Event(), Event()
        original = materialization.write_records

        def write(*args):
            original(*args)
            if not prepared.is_set():
                prepared.set()
                assert sampled.wait(10)

        def read():
            seen = set()
            while not stop.is_set():
                with store.read() as db:
                    seen.add(observe(db))
                if prepared.is_set():
                    sampled.set()
                stop.wait(0.005)
            return seen

        with duckdb.connect(str(path)) as db:
            for name in ("Clock", "Demand"):
                db.execute(f"UPDATE {name} SET name='新版'")
        old = old_version, "旧版", "旧版"
        monkeypatch.setattr(materialization, "write_records", write)
        with ThreadPoolExecutor(max_workers=1) as pool:
            running = pool.submit(read)
            try:
                with store.read() as db:
                    assert observe(db) == old
                    updated = success(profile.req("POST", "/read-models/Demand/refresh", json={}))
                    assert observe(db) == old
                with store.read() as db:
                    new = observe(db)
                assert new == (updated["version"], "新版", "新版")
            finally:
                stop.set()
            seen = running.result()
        assert prepared.is_set() and sampled.is_set() and old in seen and seen <= {old, new}


def test_function_read_budget_allows_sixteen_distinct_object_types(tmp_path):
    from server.kernel import AuthContext, DomainError
    from server.kernel.objects.query import QueryService

    with profile_host(tmp_path) as host:
        profile = host.archive()
        names = ["Member" + str(index) for index in range(17)]
        profile.publish(draft([object_doc(name) for name in names]))
        store = host.manager.open(profile.name)
        with store.read() as db:
            query = QueryService(store)
            operator = query._auth(db, AuthContext(profile.operator), "functions:run")
            paths = tuple((name, ()) for name in names)
            query._reader(db, operator, names[0], relation_paths=paths[:16])
            with pytest.raises(DomainError, match="16 类对象") as failure:
                query._reader(db, operator, names[0], relation_paths=paths)
            assert failure.value.code == "FUNCTION_BUDGET_EXCEEDED"


def test_whole_source_member_limit():
    from server.kernel.binding.binding_checks import BindingInspector
    from server.kernel.binding.materialization import MAX_MEMBERS, _component
    from server.kernel.storage.errors import DomainError

    docs = []
    for i in range(MAX_MEMBERS + 1):
        name = "Member" + str(i)
        b = {**object_map(name, "a", {"id": "id", "name": "name"}), "readMode": "materialized"}
        docs.extend([object_doc(name), b])
    inspector = BindingInspector({d["rid"]: d for d in docs}, {})
    with pytest.raises(DomainError, match="128") as invalid:
        _component(inspector, b, {"a": "one-file"})
    assert invalid.value.code == "READ_MODEL_BUDGET"


def test_action_uses_original_text_for_constraints_and_compares_compatibility_forms(tmp_path):
    text, equivalent = "確認ﾊﾞﾝｶｸ（甲），", "確認バンカク(甲),"
    char_count = len(text)
    constraints = {
        "allowedValues": [equivalent],
        "minLength": char_count,
        "maxLength": char_count,
        "pattern": "^確認ﾊﾞﾝｶｸ（甲），$",
    }
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        obj, binding, catalog = typed_catalog()
        obj["editsEnabled"] = True
        value = value_type("OriginalLabel", "string", constraints)
        next(p for p in obj["properties"] if p["apiName"] == "optional")["valueType"] = (
            pin_value_type(value)
        )
        for row in catalog["tables"][0]["rows"]:
            row["optional"] = text if row["id"] != 3 else None
        # 用独立参数校验原文，同时比较目标属性的另一种宽度写法。
        load_assets(store, catalog)
        action = action_definition()
        action["parameters"].append(
            {
                "apiName": "wording",
                "required": True,
                "dataType": {"base": "string", "array": False},
                "validation": constraints,
            }
        )
        action["rules"][0]["set"]["name"] = {"parameter": "wording"}
        action["submissionCriteria"]["all"].append(
            {
                "op": "eq",
                "left": {"parameter": "wording"},
                "right": {"literal": equivalent},
                "failureMessage": "名称须一致",
            }
        )
        profile.publish(draft([obj, binding, value, action]))
        target = {"objectType": "SampleRecord", "primaryKey": 1}
        preview = "/actions/AdjustUnits/preview"
        error(
            profile.req(
                "POST", preview, json={"parameters": {"item": target, "wording": equivalent}}
            ),
            422,
            "ACTION_PARAMETER_INVALID",
        )
        draft_action = success(
            profile.req("POST", preview, json={"parameters": {"item": target, "wording": text}})
        )
        assert draft_action["submittable"]
        assert any(c["after"] == text for c in draft_action["changes"])
        proposal = success(
            profile.req(
                "POST",
                "/actions/AdjustUnits/proposals",
                json={
                    "previewId": draft_action["previewId"],
                    "digest": draft_action["digest"],
                },
            ),
            201,
        )
        approved = success(
            profile.req(
                "POST",
                "/action-proposals/" + proposal["id"] + "/review",
                role="reviewer",
                json={
                    "decision": "approve",
                    "digest": proposal["digest"],
                },
            )
        )
        assert success(command(profile, approved, "execute", "wording"))["status"] == "executed"
        page = success(
            profile.req(
                "POST",
                "/objects/SampleRecord/search",
                json={
                    "filter": {"property": "name", "op": "eq", "value": equivalent},
                },
            )
        )
        assert [(item["primaryKey"], item["title"]) for item in page["items"]] == [(1, text)]
