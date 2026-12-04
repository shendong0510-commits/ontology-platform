import sqlite3

from server.kernel.binding.search_index import build_index, candidate_keys, grams, normalized
from server.kernel.objects.find import classify


def test_missing_character_and_shared_trigram_take_different_candidate_paths():
    obj = {"rid": "test.Asset", "primaryKey": "id", "titleProperty": "name", "properties": []}
    rows = [
        {"id": "S", "name": "维修南区泵"},
        {"id": "N", "name": "维修北区泵"},
        {"id": "L", "name": "维修间照明"},
        {"id": "P", "name": "高压泵组"},
    ]
    with sqlite3.connect(":memory:") as db:
        build_index(db, obj, "v1", rows)
        needle = normalized("维修区泵")
        assert not candidate_keys(db, obj, needle, ["name"], edit=False)
        possible = candidate_keys(db, obj, needle, ["name"], edit=True)
        matched = {
            row["id"]
            for row in rows
            if row["id"] in possible and classify(needle, grams(needle, 3), row["name"], edit=True)
        }
        assert matched == {"N", "S"}
        needle = normalized("高压泵祖")
        assert candidate_keys(db, obj, needle, ["name"], edit=False) == {"P"}
        assert classify(needle, grams(needle, 3), "高压泵组", edit=False) == ("fuzzy", 1 / 3)
