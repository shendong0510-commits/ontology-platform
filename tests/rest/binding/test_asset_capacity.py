"""验证临时档案中的接口契约。"""

from copy import deepcopy

import pytest
from pydantic import ValidationError

from server.kernel.binding.assets import Catalog, read_catalog, readonly_assets
from server.kernel.storage.errors import DomainError
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.explorer import example
from tests.fixtures.http_host import error, success


def test_capacity_reviewed_500_rows_readable_501_rejected(live):
    fixture = example()
    profile = live.archive()
    store = live.manager.open(profile.name)
    invalid = deepcopy(fixture["catalog"])
    request_table = next(t for t in invalid["tables"] if t["assetId"] == "loanrequest_examples")
    request_table["rows"].append({**request_table["rows"][0], "id": 501})
    with pytest.raises(ValidationError, match="at most 500"):
        Catalog.model_validate(invalid)
    load_assets(store, fixture["catalog"])
    profile.publish(draft(fixture["definitions"]))
    before = success(profile.req("GET", "/metadata/resources?pageSize=200"))
    profile.publish(draft(fixture["bindings"] + [fixture["scope"]], 1))
    success(profile.req("POST", "/checks", json={}))
    after = success(profile.req("GET", "/metadata/resources?pageSize=200"))

    def definitions(data):
        return {
            d["rid"]: d
            for d in data["items"]
            if d["kind"] in {"objectType", "linkType", "typeGroup"}
        }

    assert definitions(before) == definitions(after)
    seen, cursor, pages = [], None, 0
    while True:
        page = success(
            profile.req(
                "POST",
                "/objects/LoanRequest/search",
                json={"pageSize": 50, **({"cursor": cursor} if cursor else {})},
            )
        )
        assert page["total"] == 500 and page["bound"]
        seen.extend(item["primaryKey"] for item in page["items"])
        pages += 1
        cursor = page["nextCursor"]
        if cursor is None:
            break
    assert pages == 10 and seen == list(range(1, 501))
    with readonly_assets(store) as db:
        original = read_catalog(db)["tables"]["loanrequest_examples"]
    with pytest.raises(DomainError) as caught:
        change_source(
            store, "loanrequest_examples", "append-row", value={**original["rows"][0], "id": 501}
        )
    assert caught.value.code == "CAPACITY_LIMIT"
    with readonly_assets(store) as db:
        current = read_catalog(db)["tables"]["loanrequest_examples"]
    assert current["rowCount"] == 500 and current["dataHash"] == original["dataHash"]
    first = success(profile.req("POST", "/objects/LoanRequest/search", json={"pageSize": 200}))
    change_source(store, "branchpartner_examples", "set-value", column="name", value="变化（示意）")
    next_query = {"pageSize": 200, "cursor": first["nextCursor"]}
    second = success(profile.req("POST", "/objects/LoanRequest/search", json=next_query))
    assert second["total"] == 500
    assert [item["primaryKey"] for item in second["items"]] == list(range(201, 401))

    change_source(
        store, "loanrequest_examples", "set-value", column="name", value="需求变化（示意）"
    )
    error(
        profile.req("POST", "/objects/LoanRequest/search", json=next_query),
        409,
        "CURSOR_STALE",
    )
