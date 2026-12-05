from fastapi.testclient import TestClient

from server import app
from server.kernel import ProfileManager


def test_local_health_schema_docs_and_static_deep_link(
    tmp_path, monkeypatch, static_web_root
) -> None:
    monkeypatch.setattr(app, "ROOT", static_web_root)
    with TestClient(app.create_app(ProfileManager(tmp_path, set()))) as client:
        assert client.get("/api/health").json() == {"status": "ok"}
        schema = client.get("/api/openapi.json")
        assert schema.status_code == 200
        assert {"/api/health", "/api/v1/profiles/{profileId}/metadata/graph"} <= set(
            schema.json()["paths"]
        )
        docs = client.get("/api/docs").text
        assert "https://" not in docs and "http://" not in docs
        paths = schema.json()["paths"]
        prefix = "/api/v1/profiles/{profileId}"
        chat = paths[prefix + "/agent/chat"]["post"]["responses"]["200"]
        data = chat["content"]["application/json"]["schema"]["properties"]["data"]
        assert {"message", "basis", "details"} <= data["properties"].keys()
        assert "message" in data["required"] and not {"basis", "details"}.intersection(
            data["required"]
        )
        history = paths[prefix + "/agent/conversations/{conversationId}"]["get"]["responses"]["200"]
        detail = history["content"]["application/json"]["schema"]["properties"]["data"]
        components = schema.json()["components"]["schemas"]
        assert detail["properties"]["turns"]["items"]["$ref"] == "#/components/schemas/HistoryTurn"
        reply = components["HistoryTurn"]["properties"]["reply"]
        assert {"$ref": "#/components/schemas/ChatReply"} in reply["anyOf"]
        assert components["ChatReply"]["properties"] == data["properties"]
        execution = paths[prefix + "/action-proposals/{identity}/execute"]["post"]
        assert execution["x-permission"] == "actions:execute"
        assert client.get("/p/workspace/catalog").status_code == 200
        assert "Ontology Platform" in client.get("/p/workspace/catalog").text
        assert client.get("/api/missing").status_code == 404
        assert client.get("/mcp/missing").status_code == 404
        assert client.get("/mcp").status_code == 404
        assert client.get("/assets/missing.js").status_code == 404
