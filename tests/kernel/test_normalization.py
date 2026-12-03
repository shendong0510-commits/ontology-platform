"""验证内核在临时档案中的行为。"""

import json
from copy import deepcopy

import pytest

from server.kernel import DomainError
from server.kernel.ontology.models import RESOURCE_MODELS
from server.kernel.storage.normalization import (
    canonical_json,
    diff_resources,
    fingerprint,
    normalize,
    parse_json,
    snapshot,
    transport_document,
)
from tests.fixtures.definitions import pack


def test_key_order_json_whitespace_nfkc_and_business_arrays():
    docs = pack()
    serialized = json.dumps(docs, ensure_ascii=False, indent=4)
    reversed_keys = json.dumps([{key: doc[key] for key in reversed(doc)} for doc in docs])
    assert fingerprint(parse_json(serialized)) == fingerprint(parse_json(reversed_keys))
    by_rid = {d["rid"]: d for d in docs}
    reversed_rids = dict(reversed(list(by_rid.items())))
    assert fingerprint(snapshot(by_rid)) == fingerprint(snapshot(reversed_rids))
    shuffled = deepcopy(docs)
    shuffled[0]["properties"].reverse()
    assert fingerprint(docs) != fingerprint(shuffled)
    shuffled = deepcopy(docs)
    shuffled[-1]["members"].reverse()
    assert fingerprint(docs) != fingerprint(shuffled)
    assert fingerprint({"apiName": "Ａｓｓｅｔ"}) == fingerprint({"apiName": "Asset"})
    assert normalize({"aliases": ["a", "a", "b"]}) == {"aliases": ["a", "b"]}


def test_full_memory_round_trip_includes_resource_and_property_version_seven():
    documents = normalize(pack())
    for doc in documents:
        doc["version"] = 7
        for prop in doc.get("properties", []):
            prop["version"] = 7
        validated = RESOURCE_MODELS[doc["kind"]].model_validate(doc).model_dump()
        assert validated == doc
        assert parse_json(canonical_json(validated)) == doc


@pytest.mark.parametrize(
    "text", ['{"a":1,"a":2}', '{"a":NaN}', '{"a":Infinity}', "[", '{"n":9007199254740992}']
)
def test_json_rejects_duplicate_keys_nonfinite_bad_syntax_and_unsafe_integers(text):
    with pytest.raises(DomainError):
        parse_json(text)


def test_transport_limits_unknown_types_and_normalized_key_collision():
    for value in (
        {"a": "x" * (2 * 1024 * 1024)},
        {1: "bad"},
        {"a": object()},
        {"Ａ": 1, "A": 2},
        {"n": float("nan")},
    ):
        with pytest.raises(DomainError):
            transport_document(value)
    value = {}
    for _ in range(42):
        value = {"next": value}
    with pytest.raises(DomainError, match="40"):
        transport_document(value)


def test_reordering_is_an_order_diff_without_property_delete_and_create():
    doc = pack()[0]
    old = {doc["rid"]: deepcopy(doc)}
    doc["properties"].reverse()
    changes = diff_resources(old, {doc["rid"]: doc})
    assert len(changes) == 1 and changes[0]["path"] == "/properties/$order"
