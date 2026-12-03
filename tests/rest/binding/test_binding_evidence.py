"""验证HTTP 接口在临时档案中的行为。"""

from tests.fixtures.bindings import library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import success


def test_binding_failures_locate_real_columns_and_key_values(live):
    profile = live.archive()
    definitions, bindings = library_bindings()
    store = live.manager.open(profile.name)
    load_assets(store)
    profile.publish(draft(definitions))
    profile.publish(draft(bindings, 1))
    book = next(binding for binding in bindings if binding["target"] == "BookItem")
    link = next(binding for binding in bindings if binding["target"] == "LoanBook")

    def check(binding):
        return success(profile.req("POST", f"/bindings/{binding['rid']}/checks", json={}))

    change_source(store, "books", "duplicate-key", column="id")
    duplicate = next(f for f in check(book)["findings"] if f["ruleId"] == "PRIMARY_KEY_UNIQUE")
    assert "id" in duplicate["message"] and "BK-001" in duplicate["message"]
    change_source(store, "books", "reset-table")
    change_source(store, "books", "null-key", column="id")
    empty = next(f for f in check(book)["findings"] if f["ruleId"] == "PRIMARY_KEY_NON_NULL")
    assert empty["path"] == "/rows/0/id" and "id" in empty["message"]
    change_source(store, "books", "reset-table")
    change_source(store, "books", "drop-column", column="name")
    missing = next(f for f in check(book)["findings"] if f["ruleId"] == "ASSET_REFERENCE_VALID")
    assert missing["path"] == "/propertyMappings/name" and "name" in missing["message"]
    change_source(store, "books", "reset-table")
    change_source(store, "loan_records", "dangling-key", column="book_id", value="MISSING")
    dangling = next(f for f in check(link)["findings"] if f["ruleId"] == "LINK_REFERENCE_COVERAGE")
    assert "MISSING" in dangling["message"] and "LN-100" in dangling["message"]
