"""验证MCP 接口在临时档案中的行为。"""

import json
from copy import deepcopy

from jsonschema import Draft202012Validator

from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import success

from .test_protocol import prepare


def check_response(openapi, path, method, response):
    schema = deepcopy(
        openapi["paths"][path][method]["responses"][str(response.status_code)]["content"][
            "application/json"
        ]["schema"]
    )
    schema["$defs"] = openapi["components"]["schemas"]
    schema = json.loads(json.dumps(schema).replace("#/components/schemas/", "#/$defs/"))
    Draft202012Validator(schema).validate(response.json())


def test_rest_documentation_matches_real_response_schemas(mcp_live):
    live = mcp_live
    profile, _, definitions, _, _, _ = prepare(live)
    response = live.req("GET", "/api/openapi.json")
    assert response.status_code == 200
    schema = response.json()
    post_schema = deepcopy(
        schema["paths"]["/mcp/consume"]["post"]["requestBody"]["content"]["application/json"][
            "schema"
        ]
    )
    post_schema["$defs"] = schema["components"]["schemas"]
    post_schema = json.loads(json.dumps(post_schema).replace("#/components/schemas/", "#/$defs/"))
    for payload in (
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    ):
        Draft202012Validator(post_schema).validate(payload)
    assert "200" not in schema["paths"]["/mcp/consume"]["get"]["responses"]
    html = live.req("GET", "/api/docs")
    assert html.status_code == 200 and "inputSchema" in html.text and "outputSchema" in html.text
    assert "MCP_MODEL_DISABLED" in html.text and "forceMerge" not in schema["paths"]["/mcp/model"][
        "post"
    ]["requestBody"]["content"]["application/json"]["schema"].get("properties", {})
    prefix = "/api/v1/profiles/{profileId}"
    rows = []
    requests = [
        ("/whoami", None),
        ("/metadata/resources", None),
        ("/metadata/object-types/BookItem", "/metadata/object-types/{apiName}"),
        ("/metadata/object-types/BookItem/links", "/metadata/object-types/{apiName}/links"),
        ("/metadata/resources/" + definitions[0]["rid"], "/metadata/resources/{rid}"),
        ("/metadata/graph", None),
        ("/assets", None),
        ("/assets/books", "/assets/{identity}"),
        ("/assets/books/preview", "/assets/{identity}/preview"),
        ("/bindings", None),
        ("/scopes", None),
        ("/diagnostics", None),
        ("/rules", None),
        ("/history", None),
        ("/changesets", None),
        ("/proposals", None),
        ("/objects/BookItem/BK-001", "/objects/{type}/{pk}"),
        ("/objects/BookItem/BK-001/links/loans", "/objects/{type}/{pk}/links/{side}"),
        ("/objects/BookItem/BK-001/neighbors", "/objects/{type}/{pk}/neighbors"),
        ("/layouts/typeGraph", "/layouts/{identity}"),
        ("/exports", None),
    ]
    for suffix, template in requests:
        response = profile.req("GET", suffix)
        assert response.status_code == 200, response.text[:200]
        check_response(schema, prefix + (template or suffix), "get", response)
        rows.append({"method": "GET", "path": prefix + (template or suffix), "validated": True})
    binding = success(profile.req("GET", "/bindings"))["items"][0]
    for method, suffix, template, body in [
        ("GET", "/bindings/" + binding["rid"], "/bindings/{identity}", None),
        ("POST", "/bindings/" + binding["rid"] + "/checks", "/bindings/{identity}/checks", {}),
        ("POST", "/checks", "/checks", {}),
        ("POST", "/objects/BookItem/search", "/objects/{type}/search", {}),
        ("POST", "/changesets", "/changesets", draft([object_doc("DocumentationCandidate")], 2)),
    ]:
        response = profile.req(method, suffix, **({"json": body} if body is not None else {}))
        assert response.status_code in {200, 201}, response.text[:200]
        check_response(schema, prefix + template, method.lower(), response)
        rows.append({"method": method, "path": prefix + template, "validated": True})
    for path, methods in schema["paths"].items():
        for _method, operation in methods.items():
            assert "x-permission" in operation
            assert not {"x-stage", "x-implemented", "x-test"}.intersection(operation)
            if path.startswith(("/api/v1/", "/mcp/")):
                assert operation["security"] == [{"Bearer": []}]
                assert operation["x-error-codes"]
            if path.startswith("/mcp/"):
                assert (
                    operation["x-mcp-tools"] and operation["x-mcp-limits"]["bodyBytes"] == 2097152
                )
