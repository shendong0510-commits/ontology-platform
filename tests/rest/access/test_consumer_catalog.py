"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from tests.fixtures.consumer_catalog import (
    OUTSIDE_LINK,
    OUTSIDE_NAME,
    VISIBLE_LINK,
    VISIBLE_NAMES,
    consumer_catalog,
)
from tests.fixtures.definitions import draft, replace_op
from tests.fixtures.http_host import error, success


def test_consumer_catalog_pages_complete_and_describe_effective_limits(live):
    profile = live.archive()
    docs, scope = consumer_catalog()
    profile.publish(draft([*docs, scope]))
    prefix = f"/api/v1/profiles/{profile.name}/metadata"
    grant = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "scopeRid": scope["rid"],
                "operations": scope["operations"],
            },
        ),
        201,
    )
    token = grant["token"]

    def read(**params):
        return live.req("GET", prefix + "/resources", token=token, params=params)

    legacy = success(read(kind="objectType"))
    assert set(legacy) == {"items", "total", "pageSize", "nextCursor"}
    assert legacy["pageSize"] == len(legacy["items"]) == 50
    assert legacy["total"] == 61 and legacy["nextCursor"]
    data = success(read(kind="objectType", pageSize=17, includeCapabilities="true"))
    first_cursor = data["nextCursor"]
    limits = data["capabilities"]
    assert limits["policy"] == "typeAndFieldScope" and limits["version"] == 1
    assert set(limits["tools"]) == {
        "describe_ontology",
        "get_type",
        "search_objects",
        "find_objects",
        "aggregate_objects",
        "list_saved_object_sets",
        "get_saved_object_set",
        "get_object",
        "traverse_link",
    }
    assert limits["operations"] == ["instances:read", "metadata:read"]
    assert (
        limits["catalog"]
        == limits["objectPaging"]
        == {
            "defaultPageSize": 50,
            "maxPageSize": 200,
            "cursorTtlSeconds": 600,
        }
    )
    assert limits["mcpToolTimeoutSeconds"] == 30
    assert limits["search"] == {
        "derivedProperties": "readTime",
        "derivedEvidenceField": "derived",
        "columnWiseSources": True,
        "propertySourcesField": "provenance.propertySources",
        "sourceObservationsField": "readContext.sourceObservations",
        "operatorsByType": {
            "array": ["contains", "eq", "isNull", "ne"],
            "boolean": ["eq", "in", "isNull", "ne"],
            "string": [
                "contains",
                "eq",
                "gt",
                "gte",
                "in",
                "isNull",
                "lt",
                "lte",
                "ne",
                "startsWith",
            ],
            "otherScalar": ["eq", "gt", "gte", "in", "isNull", "lt", "lte", "ne"],
        },
        "maxFilterDepth": 5,
        "maxFilterNodes": 100,
        "maxInValues": 200,
        "maxSortFields": 3,
        "maxSelectFields": 200,
        "maxRowsPerVirtualTable": 50000,
        "maxRowsBySource": {
            "localCatalog": 500,
            "registeredDuckdb": 50000,
            "uploadedFile": 5000,
        },
        "relationFilters": True,
        "relationQuantifiers": ["any", "none"],
        "maxRelationDepth": 2,
        "maxRelationTypes": 10,
        "maxRelationPairs": 100000,
    }
    assert limits["aggregate"]["maxGroups"] == 200
    assert limits["aggregate"]["nullGroupKeys"] == "excludeAndCount"
    assert "countDistinct" in limits["aggregate"]["operators"]
    assert limits["savedObjectSets"] == limits["objectPaging"]
    assert {"sharedObjectSets", "objectSetAlgebra", "actionExecution"} <= set(limits["unsupported"])
    seen = list(data["items"])
    for index in range(1, 4):
        next_page = success(read(kind="objectType", pageSize=17, cursor=data["nextCursor"]))
        # The opt-in metadata does not alter the directory query or its cursor.
        assert "capabilities" not in next_page
        assert next_page["total"] == 61
        assert len(next_page["items"]) == (10 if index == 3 else 17)
        seen.extend(next_page["items"])
        data = next_page
    assert data["nextCursor"] is None
    assert [item["rid"] for item in seen] == sorted(
        doc["rid"] for doc in docs if doc["apiName"] in VISIBLE_NAMES
    )
    assert all(
        [field["apiName"] for field in item["properties"]] == ["id"]
        and item["titleProperty"] is None
        for item in seen
    )
    links = success(read(kind="linkType"))
    assert [item["apiName"] for item in links["items"]] == [VISIBLE_LINK]
    assert success(read(kind="property", pageSize=200))["total"] == 61
    assert success(read(q=OUTSIDE_NAME))["total"] == 0

    error(read(pageSize=201), 422, "SCHEMA_INVALID")
    error(read(includeCapabilities="1"), 422, "SCHEMA_INVALID")
    assert success(read(kind="actionType"))["total"] == 0
    error(
        profile.req("GET", "/metadata/resources?includeCapabilities=true"),
        403,
        "OPERATION_FORBIDDEN",
    )
    error(read(kind="objectType", pageSize=200, cursor=first_cursor), 422, "CURSOR_INVALID")
    error(read(kind="linkType", pageSize=17, cursor=first_cursor), 422, "CURSOR_INVALID")

    narrowed = deepcopy(scope)
    narrowed["objectTypes"].remove(VISIBLE_NAMES[0])
    narrowed["properties"].pop(VISIBLE_NAMES[0])
    narrowed["linkTypes"] = []
    profile.publish(
        {
            "base_version": 1,
            "summary": "缩小示意范围",
            "operations": [replace_op(narrowed)],
            "observations": [],
        }
    )
    error(read(kind="objectType", pageSize=17, cursor=first_cursor), 409, "CURSOR_STALE")
    after = success(read(kind="objectType", pageSize=17, includeCapabilities="true"))
    assert after["total"] == 60
    assert "traverse_link" not in after["capabilities"]["tools"]
    live.advance(601)
    error(read(kind="objectType", pageSize=17, cursor=after["nextCursor"]), 422, "CURSOR_INVALID")

    expanded = deepcopy(scope)
    expanded["objectTypes"].append(OUTSIDE_NAME)
    expanded["properties"][OUTSIDE_NAME] = ["id"]
    expanded["linkTypes"].append(OUTSIDE_LINK)
    profile.publish(
        {
            "base_version": 2,
            "summary": "扩大示意范围",
            "operations": [replace_op(expanded, expected=2)],
            "observations": [],
        }
    )
    assert success(read(kind="objectType"))["total"] == 61
    assert success(read(kind="linkType"))["total"] == 1
