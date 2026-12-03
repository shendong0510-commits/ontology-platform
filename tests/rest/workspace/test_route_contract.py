"""验证临时档案中的接口契约。"""

from server.app import create_app
from server.kernel import ProfileManager


def test_routes_have_unique_operations_and_resolvable_schemas(tmp_path):
    schema = create_app(ProfileManager(tmp_path, set())).openapi()
    identities = []
    for path, methods in schema["paths"].items():
        for op in methods.values():
            identities.append(op["operationId"])
            assert not {"x-stage", "x-implemented", "x-test"}.intersection(op)
            if path.startswith("/api/v1/"):
                assert op["x-permission"] != "公开"
    assert len(identities) == len(set(identities))

    def check_refs(value):
        if isinstance(value, list):
            for child in value:
                check_refs(child)
        if isinstance(value, dict):
            if "$ref" in value:
                target = schema
                for part in value["$ref"].removeprefix("#/").split("/"):
                    target = target[part]
            for child in value.values():
                check_refs(child)

    check_refs(schema)
