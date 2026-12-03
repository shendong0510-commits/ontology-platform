"""以图书、分馆和借阅记录检验外键方向、中间对象引用及范围隔离。"""

from copy import deepcopy
from time import perf_counter

import duckdb
import pytest

from server.kernel.ontology.models import RESOURCE_MODELS
from server.kernel.ontology.yaml_codec import loads
from server.kernel.storage.normalization import fingerprint, legacy_fingerprint
from tests.fixtures.bindings import consumer_scope, foreign_map, library_bindings, object_map
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft, link_doc, object_doc, property_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.mcp_integration.test_protocol import issue
from tests.mcp_integration.test_security import initialize_raw
from tests.rest.actions.test_action_execution import command
from tests.rest.actions.test_relation_actions import action, approve, preview
from tests.rest.governance.test_publication import check, confirmation
from tests.rest.in_process import profile_host


def backing():
    link = link_doc("BranchBooks", "LibraryBranch", "BookItem", "books", "branches")
    link["sourceToTarget"]["cardinality"] = "MANY"
    link["objectBacking"] = {
        "objectType": "LoanRecord",
        "sourceLink": "BranchLoans",
        "targetLink": "LoanBook",
    }
    return link


def mcp(host, profile, grant):
    headers = initialize_raw(host, profile, grant)

    def call(name, arguments):
        reply = host.req(
            "POST",
            "/mcp/consume",
            token=grant["token"],
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments},
            },
        ).json()["result"]
        return reply["structuredContent"]

    return call


@pytest.mark.parametrize(
    "link_name,side,end", [("LoanBook", "book", "source"), ("BranchLoans", "branch", "target")]
)
def test_one_to_one_foreign_keys_actions_and_read_models(tmp_path, link_name, side, end):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        docs, mappings = library_bindings()
        link = next(d for d in docs if d["apiName"] == link_name)
        for direction in ("sourceToTarget", "targetToSource"):
            link[direction]["cardinality"] = "ONE"
        loan = next(d for d in docs if d["apiName"] == "LoanRecord")
        loan["editsEnabled"] = True
        mapped = next(d for d in mappings if d["target"] == link_name)
        mapped["foreignKey"]["end"] = end
        for mapping in mappings:
            mapping["readMode"] = "materialized"
        peer = "BookItem" if end == "source" else "LibraryBranch"
        first, second = ("BK-001", "BK-002") if end == "source" else ("BR-A", "BR-B")
        change_source(store, "loan_records", "set-value", row=1, column=side + "_id", value=first)
        move = action(
            "MoveLoan",
            {"loan": "LoanRecord", "peer": peer},
            [
                {
                    "kind": "setForeignKey",
                    "linkType": link_name,
                    "ownerParameter": "loan",
                    "targetParameter": "peer",
                }
            ],
        )
        cs = success(profile.req("POST", "/changesets", json=draft([*docs, *mappings, move])), 201)
        report = check(profile, cs)
        assert report["valid"] and "ONE_TO_ONE_UNIQUENESS" in {
            w["ruleId"] for w in report["warnings"]
        }
        success(
            profile.req(
                "POST",
                f"/changesets/{cs['id']}/publish",
                json=confirmation(report),
                headers={"Idempotency-Key": "install"},
            )
        )
        success(profile.req("POST", "/read-models/LoanRecord/build", json={}))
        reverse = "loans"
        assert success(profile.req("GET", f"/objects/{peer}/{first}/links/{reverse}"))["total"] == 2
        plan = success(preview(profile, move, loan="LN-100", peer=second))
        success(command(profile, approve(profile, plan), "execute", "move"))
        assert (
            success(profile.req("GET", f"/objects/LoanRecord/LN-100/links/{side}"))["items"][0][
                "primaryKey"
            ]
            == second
        )
        condition = {
            "related": {
                "side": side,
                "quantifier": "any",
                "filter": {"property": "id", "op": "eq", "value": second},
            }
        }
        aggregate = success(
            profile.req(
                "POST",
                "/objects/LoanRecord/aggregate",
                json={"filter": condition, "groupBy": [], "metrics": [{"op": "count"}]},
            )
        )
        assert aggregate["groups"][0]["objectCount"] == 1


def test_backed_link_and_style_export_scope_and_mcp(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    docs, bindings = library_bindings()
    branch = docs[0]
    assert RESOURCE_MODELS["objectType"].model_validate(branch).model_dump() == branch
    # 同一份含中文标点的源稿，旧档案保留旧指纹，新写入保留全角原文。
    assert legacy_fingerprint(branch) == (
        "c5566b01413cd5e4626f449ec9772b67ec74b24bf71ef52c57004af60c8021d1"
    )
    assert fingerprint(branch) == "67472c5188e7a870535a0d7ef65f1ed1ab8a9a5e4ccd56ebcda90bce783a1d68"
    branch.update(icon="book", color="#5d7331")
    link = backing()
    docs.append(link)
    full = consumer_scope(docs)
    hidden = consumer_scope(
        [d for d in docs if d["apiName"] in {"LibraryBranch", "BookItem", "BranchBooks"}],
        name="HiddenMiddle",
    )
    load_assets(store)
    change_source(store, "loan_records", "set-value", row=1, column="branch_id", value="BR-A")
    change_source(store, "loan_records", "set-value", row=1, column="book_id", value="BK-001")
    profile.publish(draft([*docs, *bindings, full, hidden]))
    live.stop()
    live.start()
    branch_path = "/objects/LibraryBranch/BR-A/links/books"
    (item,) = success(profile.req("GET", branch_path))["items"]
    assert item["primaryKey"] == "BK-001"
    assert [ref["primaryKey"] for ref in item["backingObjectRefs"]] == ["LN-100", "LN-200"]
    assert (
        success(profile.req("GET", "/objects/BookItem/BK-001/links/branches"))["items"][0][
            "backingObjectRefs"
        ]
        == item["backingObjectRefs"]
    )
    assert success(profile.req("GET", "/metadata/object-types/LibraryBranch"))["color"] == "#5d7331"
    assert (
        success(profile.req("GET", "/metadata/resources/" + link["rid"]))["objectBacking"]
        == (link["objectBacking"])
    )
    exported = loads(success(profile.req("GET", "/exports"))["yaml"])
    assert (
        next(d for d in exported["ontology"]["linkTypes"] if d["apiName"] == link["apiName"])[
            "objectBacking"
        ]
        == link["objectBacking"]
    )
    copy = live.archive("copy")
    load_assets(live.manager.open(copy.name))
    from server.kernel.ontology.yaml_codec import dumps

    checked = success(
        copy.req("POST", "/imports/preview", json={"base_version": 0, "yaml": dumps(exported)})
    )
    assert checked["validation"]["valid"]
    impact = success(profile.req("GET", f"/metadata/resources/{docs[2]['rid']}/impact"))
    assert any(
        n["resourceRid"] == link["rid"] if "resourceRid" in n else n.get("rid") == link["rid"]
        for n in impact["nodes"]
    )
    consumer = issue(profile, "consumer", full["operations"], full)
    tools = mcp(live, profile, consumer)
    assert tools("get_type", {"apiName": "LibraryBranch"})["data"]["icon"] == "book"
    assert (
        tools("get_type", {"apiName": "BranchBooks"})["data"]["objectBacking"]
        == link["objectBacking"]
    )
    traversal = {
        "object": {"objectType": "LibraryBranch", "primaryKey": "BR-A"},
        "side": "books",
        "page": {},
    }
    assert (
        tools("traverse_link", traversal)["data"]["items"][0]["backingObjectRefs"]
        == item["backingObjectRefs"]
    )
    restricted = issue(profile, "consumer", hidden["operations"], hidden)
    denied = mcp(live, profile, restricted)
    assert "error" in denied("get_type", {"apiName": "BranchBooks"})
    assert "error" in denied("traverse_link", traversal)

    remove = {
        "op": "deleteResource",
        "targetRid": docs[3]["rid"],
        "resourceKind": "linkType",
        "expectedResourceVersion": 1,
        "opId": "remove",
        "rationale": "删除借阅链接",
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
    }
    cs = success(
        profile.req(
            "POST",
            "/changesets",
            json={"base_version": 1, "summary": "删除链接", "operations": [remove]},
        ),
        201,
    )
    result = check(profile, cs)
    assert any(
        f["resourceRid"] == link["rid"] and f["path"] == "/objectBacking/sourceLink"
        for rule in result["errors"]
        for f in rule["findings"]
    )
    remove_middle = {**remove, "targetRid": docs[2]["rid"], "resourceKind": "objectType"}
    changed = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 1,
                "summary": "删除中间类型",
                "operations": [remove_middle],
            },
        ),
        201,
    )
    assert any(
        f["resourceRid"] == link["rid"] and f["path"] == "/objectBacking/objectType"
        for rule in check(profile, changed)["errors"]
        for f in rule["findings"]
    )
    for changes in (
        {"sourceLink": "BranchBooks"},
        {"objectType": "BookItem"},
        {"targetLink": "BranchLoans"},
    ):
        changed = deepcopy(link)
        changed["objectBacking"].update(changes)
        cs = success(
            profile.req(
                "POST",
                "/changesets",
                json={
                    "base_version": 1,
                    "summary": "修改链接",
                    "operations": [replace_op(changed)],
                },
            ),
            201,
        )
        assert not check(profile, cs)["valid"]
    mutation = action(
        "AddBranchBook",
        {"branch": "LibraryBranch", "book": "BookItem"},
        [
            {
                "kind": "addLink",
                "linkType": "BranchBooks",
                "sourceParameter": "branch",
                "targetParameter": "book",
            }
        ],
    )
    cs = success(profile.req("POST", "/changesets", json=draft([mutation], 1)), 201)
    assert any(
        f.get("code") == "OBJECT_BACKED_READ_ONLY"
        for rule in check(profile, cs)["errors"]
        for f in rule["findings"]
    )
    cs = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 1,
                "summary": "修改图标",
                "operations": [replace_op({**branch, "icon": "person", "color": "#123abc"})],
            },
        ),
        201,
    )
    assert "color" in str(check(profile, cs)["diff"]) and "icon" in str(check(profile, cs)["diff"])

    physical = {k: v for k, v in link.items() if k != "objectBacking"}
    profile.publish(
        {
            "base_version": 1,
            "summary": "改用普通链接",
            "operations": [replace_op(physical)],
        }
    )
    resource_path = f"/api/v1/profiles/{profile.name}/metadata/resources/{link['rid']}"
    current = success(live.req("GET", resource_path, token=restricted["token"]))
    assert current["version"] == 2 and "objectBacking" not in current
    error(
        live.req("GET", resource_path + "?version=1", token=restricted["token"]),
        404,
        "RESOURCE_NOT_FOUND",
    )


def test_large_registered_relation_reads(tmp_path):
    size = 5000
    path = tmp_path / "reading.duckdb"
    with duckdb.connect(str(path)) as db:
        for table in ("branches", "books", "loans"):
            db.execute(
                f"CREATE TABLE {table} AS SELECT i::VARCHAR AS id, '图书' AS name, "
                "i::VARCHAR AS peer FROM range(?) AS source(i)",
                [size],
            )
    with profile_host(tmp_path) as host:
        profile = host.archive()
        success(
            profile.req("POST", "/sources", json={"displayName": "借阅统计", "path": str(path)}),
            201,
        )
        assets = success(profile.req("GET", "/assets"))["items"]
        by_table = {a["locator"]["table"]: a["assetId"] for a in assets}
        docs, bindings = [], []
        for name, table in [
            ("LibraryBranch", "branches"),
            ("BookItem", "books"),
            ("LoanRecord", "loans"),
        ]:
            doc = object_doc(name)
            doc["properties"].append(property_doc("peer", name))
            docs.append(doc)
            bindings.append(
                object_map(name, by_table[table], {"id": "id", "name": "name", "peer": "peer"})
            )
        left = link_doc("BranchLoans", "LoanRecord", "LibraryBranch", "branch", "loans")
        right = link_doc("LoanBook", "LoanRecord", "BookItem", "book", "loans")
        one = link_doc("BranchCover", "LibraryBranch", "BookItem", "cover", "branch")
        one["targetToSource"]["cardinality"] = "ONE"
        mappings = [
            *bindings,
            foreign_map("BranchLoans", "LoanRecord", "peer"),
            foreign_map("LoanBook", "LoanRecord", "peer"),
            foreign_map("BranchCover", "LibraryBranch", "peer"),
        ]
        profile.publish(draft([*docs, left, right, backing(), one, *mappings]))
        for mode in ("virtual", "materialized"):
            if mode == "materialized":
                profile.publish(
                    {
                        "base_version": 1,
                        "summary": "物化关系读模型",
                        "operations": [replace_op({**m, "readMode": mode}) for m in mappings],
                    }
                )
                success(profile.req("POST", "/read-models/LoanRecord/build", json={}))
            for side in ("cover", "books"):
                start = perf_counter()
                page = success(profile.req("GET", f"/objects/LibraryBranch/42/links/{side}"))
                traversed = perf_counter()
                assert page["items"][0]["primaryKey"] == "42"
                where = {
                    "related": {
                        "side": side,
                        "quantifier": "any",
                        "filter": {"property": "id", "op": "eq", "value": "42"},
                    }
                }
                found = success(
                    profile.req("POST", "/objects/LibraryBranch/search", json={"filter": where})
                )
                searched = perf_counter()
                result = success(
                    profile.req(
                        "POST",
                        "/objects/LibraryBranch/aggregate",
                        json={"filter": where, "groupBy": [], "metrics": [{"op": "count"}]},
                    )
                )
                finished = perf_counter()
                assert found["total"] == result["groups"][0]["objectCount"] == 1
                print(
                    f"{size} 行 {mode} {side} 遍历 {(traversed - start) * 1000:.1f} ms，"
                    f"关联筛选 {(searched - traversed) * 1000:.1f} ms，"
                    f"聚合 {(finished - searched) * 1000:.1f} ms"
                )


@pytest.mark.parametrize("style", [{"color": "#12"}, {"color": "gg1122"}, {"icon": "arbitrary"}])
def test_invalid_type_appearance_is_reported(style):
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        RESOURCE_MODELS["objectType"].model_validate({**object_doc("Book"), **style})
