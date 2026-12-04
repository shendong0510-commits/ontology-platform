"""A disposable library with independently timed loan records and a restricted reader."""

from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import library_catalog, load_assets
from tests.fixtures.definitions import draft, object_doc, property_doc
from tests.fixtures.http_host import success

EARLY = "2026-10-21T02:50:00Z"
CUTOFF = "2026-10-21T03:27:00Z"
LATE = "2026-10-21T03:28:00Z"


def prepare_timed_library(host, *, materialized=False):
    profile = host.archive()
    store = host.manager.open(profile.name)
    definitions, bindings = library_bindings()
    loan = next(obj for obj in definitions if obj["apiName"] == "LoanRecord")
    seen = next(p for p in loan["properties"] if p["apiName"] == "updatedAt")
    seen.update(required=False, semanticRole="knowledgeTime")
    manual = {**object_doc("ManualRecord"), "editsEnabled": True, "editOnly": True}
    stamp = property_doc("logged", "ManualRecord")
    stamp.update(
        required=False, semanticRole="knowledgeTime", dataType={"base": "timestamp", "array": False}
    )
    manual["properties"].append(stamp)
    definitions.append(manual)

    catalog = library_catalog()
    table = next(t for t in catalog["tables"] if t["assetId"] == "loan_records")
    next(c for c in table["columns"] if c["name"] == "updated_at")["nullable"] = True
    first, second = table["rows"]
    first["updated_at"], second["updated_at"] = EARLY, LATE
    table["rows"].extend(
        [
            {**first, "id": "LN-101", "updated_at": CUTOFF},
            {**second, "id": "LN-999", "updated_at": None},
        ]
    )
    load_assets(store, catalog)
    if materialized:
        next(b for b in bindings if b["target"] == "LoanRecord")["readMode"] = "materialized"
    scope = consumer_scope(definitions)
    scope["properties"]["LoanRecord"].remove("updatedAt")
    profile.publish(draft([*definitions, *bindings, scope]))
    if materialized:
        success(profile.req("POST", "/read-models/LoanRecord/build", json={}))
    return profile, store, scope
