"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

import pytest

from server.kernel import DomainError
from server.kernel.ontology.package import COLLECTIONS, migration_projection, validate_package
from server.kernel.ontology.yaml_codec import dumps, loads
from server.kernel.storage.normalization import MAX_BYTES, normalize
from tests.fixtures.definitions import AS_OF, NOTICE, create_op, draft, object_doc, pack, replace_op
from tests.fixtures.http_host import error, success


def package(documents=None):
    ontology = {name: [] for name in COLLECTIONS}
    by_kind = {kind: name for name, kind in COLLECTIONS.items()}
    for document in documents if documents is not None else pack("library"):
        ontology[by_kind[document["kind"]]].append(document)
    return {
        "formatVersion": "1.0",
        "packageId": "test:reading",
        "displayName": "阅读（示意）",
        "notice": NOTICE,
        "asOf": AS_OF,
        "ontology": ontology,
        "contracts": {"valueTypes": [], "functionSignatures": []},
        "bindings": [],
        "scopes": [],
    }


BAD_YAML = [
    ("anchor", "x: &a []", "YAML_UNSAFE"),
    ("alias", "x: *a", "YAML_UNSAFE"),
    ("tag", "x: !!python/object:os.system {}", "YAML_UNSAFE"),
    ("merge", '"<<": {}', "YAML_UNSAFE"),
    ("duplicate", "x: 1\nx: 2", "YAML_DUPLICATE_KEY"),
    ("normalized-duplicate", '"Ａ": 1\n"A": 2', "YAML_DUPLICATE_KEY"),
    ("documents", "x: 1\n---\nx: 2", "YAML_MULTIPLE_DOCUMENTS"),
    ("nan", "x: .NaN", "YAML_NON_FINITE"),
    ("infinity", "x: -.inf", "YAML_NON_FINITE"),
    ("overflow-float", "x: 1e9999", "YAML_NON_FINITE"),
    ("deep", "x: " + "[" * 41 + "0" + "]" * 41, "CAPACITY_LIMIT"),
    ("octal", "x: 012", "YAML_NUMERIC_SYNTAX"),
    ("hex", "x: 0x10", "YAML_NUMERIC_SYNTAX"),
    ("plus-number", "x: +12", "YAML_NUMERIC_SYNTAX"),
    ("leading-dot", "x: .5", "YAML_NUMERIC_SYNTAX"),
    ("trailing-dot", "x: 1.", "YAML_NUMERIC_SYNTAX"),
    ("date", "x: 2026-10-20", "YAML_NUMERIC_SYNTAX"),
    ("yes", "x: yes", "YAML_DIALECT_INVALID"),
    ("no", "x: NO", "YAML_DIALECT_INVALID"),
    ("on", "x: on", "YAML_DIALECT_INVALID"),
    ("off", "x: Off", "YAML_DIALECT_INVALID"),
    ("nonstring-key", "1: x", "YAML_KEY_INVALID"),
    ("invalid", "x: [", "YAML_INVALID"),
]


@pytest.mark.parametrize("name,text,code", BAD_YAML, ids=[row[0] for row in BAD_YAML])
def test_yaml_unsafe_and_ambiguous_inputs(name, text, code):
    with pytest.raises(DomainError) as caught:
        loads(text)
    assert caught.value.code == code


def test_yaml_sizes_before_and_after_parse_and_current_memory_round_trip():
    with pytest.raises(DomainError, match="2 MB"):
        loads("x: " + "a" * MAX_BYTES)
    expanded = 'x: "' + "\\0" * 350000 + '"'
    assert len(expanded.encode()) < MAX_BYTES
    with pytest.raises(DomainError) as caught:
        loads(expanded)
    assert caught.value.code == "CAPACITY_LIMIT"
    documents = normalize(pack("library"))
    documents[0]["version"] = 7
    for prop in documents[0]["properties"]:
        prop["version"] = 7
    payload, decoded = validate_package(loads(dumps(package(documents))))
    assert decoded == sorted(documents, key=lambda d: d["rid"])
    assert dumps(payload) == dumps(loads(dumps(payload)))
    scalars = loads(
        'yes: "yes"\n"on": "on"\na: 1e3\nb: True\nc: NULL\nd: "012"\ne: "2026-10-20"'.replace(
            "yes:", '"yes":'
        )
    )
    assert scalars == {
        "yes": "yes",
        "on": "on",
        "a": 1000.0,
        "b": True,
        "c": None,
        "d": "012",
        "e": "2026-10-20",
    }
    projected = deepcopy(documents)
    projected[0]["version"] = 17
    if projected[0].get("properties"):
        projected[0]["properties"][0]["version"] = 17
    assert migration_projection(documents) == migration_projection(projected)
    example = [
        {
            "rid": "type",
            "version": 7,
            "properties": [{"version": 7, "valueType": {"apiName": "Code", "version": "1.2.3"}}],
        }
    ]
    assert migration_projection(example)[0]["properties"][0]["valueType"]["version"] == "1.2.3"


def test_http_yaml_bad_packages_are_rejected_without_drafts(live):
    profile = live.archive()
    for _name, text, code in BAD_YAML:
        error(profile.req("POST", "/imports", json={"base_version": 0, "yaml": text}), 422, code)
    for name in ("root", "resource", "action", "binding", "contract", "property-version"):
        payload = package()
        if name == "root":
            payload["extra"] = True
        elif name == "resource":
            payload["ontology"]["objectTypes"][0]["extra"] = True
        elif name == "action":
            payload["ontology"]["actionTypes"] = [{"kind": "actionType"}]
        elif name == "binding":
            payload["bindings"] = [{}]
        elif name == "contract":
            payload["contracts"]["valueTypes"] = [{}]
        else:
            payload["ontology"]["objectTypes"][0]["properties"][0]["version"] = 2
        code = "SCHEMA_INVALID"
        error(
            profile.req("POST", "/imports", json={"base_version": 0, "yaml": dumps(payload)}),
            422,
            code,
        )
    error(
        profile.req("POST", "/imports", json={"yaml": dumps(package())}),
        409,
        "IMPORT_BASE_REQUIRED",
    )
    error(
        profile.req("POST", "/imports", json={"base_version": 0, "yaml": "a" * (MAX_BYTES + 1)}),
        413,
        "BODY_TOO_LARGE",
    )
    assert success(profile.req("GET", "/changesets"))["total"] == 0
    assert success(profile.req("GET", "/metadata/resources"))["total"] == 0


def test_http_yaml_round_trip_stability_and_overwrite(live):
    source = live.archive()
    source.publish(draft(pack("library")))
    book = success(source.req("GET", "/metadata/object-types/Book"))
    book["description"] = "示意图书的第二次修订"
    source.publish(
        {"base_version": 1, "summary": NOTICE, "observations": [], "operations": [replace_op(book)]}
    )
    exported = success(source.req("GET", "/exports"))
    assert success(source.req("GET", "/exports"))["yaml"].encode() == exported["yaml"].encode()
    assert exported["manifest"]["ontologyVersion"] == 2
    assert success(source.req("GET", "/exports?version=1"))["ontologyVersion"] == 1
    for secret in live.secrets:
        assert secret not in exported["yaml"]
    assert "tokens" not in exported["yaml"] and "assets" not in exported["yaml"]
    destination = live.archive("copy")
    imported = success(
        destination.req(
            "POST",
            "/imports",
            json={
                "base_version": 0,
                "yaml": exported["yaml"],
                "actorId": "forged",
                "source": "human",
            },
            headers={"Idempotency-Key": "import"},
        ),
        201,
    )
    assert not imported["noOp"]
    cs = imported["changeSet"]
    assert cs["state"] == "draft" and cs["source"] == "import" and cs["actorId"] != "forged"
    assert success(destination.req("GET", "/metadata/resources"))["total"] == 0
    live.stop()
    live.start()
    proposal, report = destination.approve(cs)
    success(
        destination.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 0, "digest": report["digest"]},
        )
    )
    source_docs = success(source.req("GET", "/metadata/resources"))["items"]
    target_docs = success(destination.req("GET", "/metadata/resources"))["items"]
    assert migration_projection(source_docs) == migration_projection(target_docs)
    assert next(d for d in source_docs if d["apiName"] == "Book")["version"] == 2
    assert all(d["version"] == 1 for d in target_docs)
    assert success(
        destination.req("POST", "/imports", json={"base_version": 1, "yaml": exported["yaml"]}), 201
    )["noOp"]
    payload = loads(exported["yaml"])
    payload["ontology"]["objectTypes"][0]["description"] = "等待审阅的说明"
    original_manifest = payload.pop("manifest")
    error(
        source.req("POST", "/imports", json={"base_version": 2, "yaml": dumps(payload)}),
        409,
        "IMPORT_BASE_REQUIRED",
    )
    bad_manifest = {**original_manifest, "ontologyVersion": 1}
    error(
        source.req(
            "POST",
            "/imports",
            json={"base_version": 2, "yaml": dumps(payload), "sourceManifest": bad_manifest},
        ),
        409,
        "IMPORT_BASE_MISMATCH",
    )
    bad_manifest = deepcopy(original_manifest)
    bad_manifest["resourceHashes"] = {k: "bad" for k in bad_manifest["resourceHashes"]}
    error(
        source.req(
            "POST",
            "/imports",
            json={"base_version": 2, "yaml": dumps(payload), "sourceManifest": bad_manifest},
        ),
        409,
        "IMPORT_BASE_MISMATCH",
    )
    imported = success(
        source.req(
            "POST",
            "/imports",
            json={"base_version": 2, "yaml": dumps(payload), "sourceManifest": original_manifest},
        ),
        201,
    )
    assert imported["changeSet"]["state"] == "draft"
    assert success(source.req("GET", "/metadata/resources"))["items"] == source_docs


def test_http_draft_yaml_preserves_base_revision_and_requires_import_preview(live):
    source = live.archive()
    baseline = pack("library")
    source.publish(draft(baseline))
    book, group = baseline[0], baseline[-1]
    body = {
        "base_version": 1,
        "summary": "调整借阅目录",
        "operations": [
            replace_op({**book, "description": "候选说明"}),
            {
                "opId": "remove-group",
                "op": "deleteResource",
                "resourceKind": "typeGroup",
                "targetRid": group["rid"],
                "expectedResourceVersion": 1,
                "rationale": "整理目录",
                "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
            },
            create_op(object_doc("Reader")),
        ],
    }
    cs = success(source.req("POST", "/changesets", json=body), 201)
    cs = success(source.req("PUT", f"/changesets/{cs['id']}", json={**body, "revision": 1}))
    url = "/exports?changeSet=" + cs["id"]
    # Advancing an unrelated head must never substitute it for the selected revision's baseline.
    source.publish(draft([object_doc("Later")], base=1))
    formal = success(source.req("GET", "/exports"))
    assert formal["ontologyVersion"] == 2
    exported = success(source.req("GET", url))
    assert success(source.req("GET", url))["yaml"] == exported["yaml"]
    payload, docs = validate_package(loads(exported["yaml"]))
    manifest = payload["manifest"]
    assert manifest == exported["manifest"]
    assert "ontologyVersion" not in exported and "ontologyVersion" not in manifest
    origin = {"kind": "draftCandidate", "changeSetId": cs["id"], "revision": 2, "baseVersion": 1}
    assert origin.items() <= manifest.items()
    assert group["rid"] in manifest["baseResourceHashes"]
    assert group["rid"] not in manifest["resourceHashes"]
    assert {d["apiName"] for d in docs} == {
        "Book",
        "Author",
        "Branch",
        "BookAuthor",
        "BookBranch",
        "Reader",
    }
    assert next(d for d in docs if d["rid"] == book["rid"])["description"] == "候选说明"
    error(source.req("GET", url + "&version=1"), 422, "SCHEMA_INVALID")
    error(source.req("GET", url, role="reviewer"), 403, "OPERATION_FORBIDDEN")
    destination = live.archive("copy")
    data = {"base_version": 0, "yaml": exported["yaml"]}
    for damage in ("missing", "modified"):
        damaged = deepcopy(payload)
        rows = damaged["ontology"]["objectTypes"]
        rid = rows[0]["rid"]
        if damage == "missing":
            rows.pop(0)
        else:
            rows[0]["description"] = "与导出候选不符"
        failure = error(
            destination.req("POST", "/imports/preview", json={**data, "yaml": dumps(damaged)}),
            409,
            "IMPORT_CANDIDATE_MISMATCH",
        )
        assert [issue["resourceRid"] for issue in failure["details"]] == [rid]
    payload["ontology"]["objectTypes"].reverse()
    data["yaml"] = dumps(payload)
    fresh = success(destination.req("POST", "/imports/preview", json=data))
    assert fresh["validation"]["valid"] and fresh["counts"]["added"] == 6
    destination.publish(draft(baseline))
    data["base_version"] = 1
    result = success(destination.req("POST", "/imports/preview", json=data))
    assert not result["persisted"] and result["candidateSummary"]["sourceCandidate"] == origin
    assert result["counts"] == {"added": 1, "modified": 1, "deleted": 1, "unchanged": 4}
    error(destination.req("POST", "/imports", json=data), 409, "IMPORT_PREVIEW_REQUIRED")
    error(
        destination.req("POST", "/imports", json={**data, "previewHash": fresh["previewHash"]}),
        409,
        "IMPORT_PREVIEW_STALE",
    )
    saved = success(
        destination.req(
            "POST",
            "/imports",
            json={**data, "previewHash": result["previewHash"]},
        ),
        201,
    )["changeSet"]
    assert saved["state"] == "draft" and saved["source"] == "import"
    assert success(destination.req("GET", "/exports"))["ontologyVersion"] == 1
    proposal, report = destination.approve(saved)
    success(
        destination.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 1, "digest": report["digest"]},
        )
    )
    _, merged = validate_package(loads(success(destination.req("GET", "/exports"))["yaml"]))
    assert migration_projection(merged) == migration_projection(docs)
    error(destination.req("GET", "/exports?changeSet=" + saved["id"]), 409, "CANDIDATE_CLOSED")


def test_http_draft_yaml_refuses_incomplete_candidate(live):
    profile = live.archive()
    doc = object_doc("Incomplete")
    doc.pop("primaryKey")
    cs = success(profile.req("POST", "/changesets", json=draft([doc])), 201)
    failure = error(
        profile.req("GET", "/exports?changeSet=" + cs["id"]), 422, "CANDIDATE_EXPORT_INVALID"
    )
    assert failure["details"][0]["resourceRid"] == doc["rid"]
