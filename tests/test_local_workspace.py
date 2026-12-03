from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi.testclient import TestClient

from server.app import create_app
from server.kernel import AuthContext, OntologyService
from server.local.ports import resolve_ports
from server.local.workspace import prepare_workspace
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, object_doc
from tests.rest.governance.test_publication import confirmation


def test_local_entry_opens_empty_profile_and_preserves_roles(tmp_path: Path) -> None:
    manager = prepare_workspace(tmp_path, "workspace", set())
    ports = resolve_ports()
    origin = ports.backend_url
    app = create_app(manager, local_profiles=("workspace",), local_ports=(ports.backend,))
    with TestClient(app, base_url=origin, client=("127.0.0.1", 42001)) as client:

        def enter() -> dict:
            response = client.post("/api/local/session", headers={"Origin": origin}, json={})
            assert response.status_code == 200
            return response.json()["data"]

        profile = enter()
        assert profile["profile"] == "workspace"
        grants = profile["grants"]
        assert grants["operator"]["actorId"] != grants["reviewer"]["actorId"]
        headers = {"Authorization": "Bearer " + grants["operator"]["token"]}
        resources = "/api/v1/profiles/workspace/metadata/resources"
        assert client.get(resources, headers=headers).json()["data"]["total"] == 0
        packages = client.get("/api/v1/profiles/workspace/imports/seeds", headers=headers)
        assert packages.status_code == 404
        assert client.get(resources).status_code == 401
        assert enter()["grants"]["operator"]["actorId"] == grants["operator"]["actorId"]
        assert client.get(resources, headers=headers).status_code == 200
        assert client.post("/api/local/session", json={}).status_code == 403

    with TestClient(create_app(manager), base_url=origin) as client:
        response = client.post("/api/local/session", headers={"Origin": origin}, json={})
        assert response.status_code in {404, 405}


def test_local_session_limit_rotation_and_pair_logout(tmp_path):
    manager = prepare_workspace(tmp_path, "workspace", set())
    service = OntologyService(manager.open("workspace"))
    first = service.open_local_session("first")
    with ThreadPoolExecutor(max_workers=4) as pool:
        groups = list(pool.map(lambda i: service.open_local_session(str(i)), range(8)))
    with service.store.read() as db:
        assert db.execute("SELECT count(*) FROM local_sessions").fetchone()[0] == 8
        dump = "\n".join(db.iterdump())
        assert all(grant.secret not in dump for group in groups for grant in group.values())
    operator = AuthContext(groups[0]["operator"].secret)
    book = object_doc("Book")
    scope = consumer_scope([book])
    cs = service.create_changeset(operator, draft([book, scope]))
    checked = service.check_publication(operator, cs["id"])
    service.publish(operator, cs["id"], confirmation(checked))
    external = service.issue_token(
        operator, role="consumer", operations={"metadata:read"}, scope_rid=scope["rid"]
    )
    selected = groups[0]
    rotated = service.rotate_token(AuthContext(selected["operator"].secret))
    ports = resolve_ports()
    origin = ports.backend_url
    app = create_app(manager, local_profiles=("workspace",), local_ports=(ports.backend,))

    def status(client, secret):
        path = "/api/v1/profiles/workspace/whoami"
        return client.get(path, headers={"Authorization": "Bearer " + secret}).status_code

    with TestClient(app, base_url=origin, client=("127.0.0.1", 40201)) as client:
        for grant in first.values():
            assert status(client, grant.secret) == 401
        headers = {"Origin": origin, "Authorization": "Bearer " + selected["reviewer"].secret}
        assert client.post("/api/local/logout", headers=headers, json={}).json()["data"]["revoked"]
        assert status(client, rotated.secret) == status(client, selected["reviewer"].secret) == 401
        assert (
            status(client, groups[1]["operator"].secret) == status(client, external.secret) == 200
        )
        assert (
            client.post(
                "/api/local/logout",
                headers={"Origin": origin, "Authorization": "Bearer " + external.secret},
                json={},
            ).status_code
            == 403
        )

    reopened = prepare_workspace(tmp_path, "workspace", set())
    with TestClient(create_app(reopened), base_url=origin) as client:
        assert status(client, rotated.secret) == status(client, selected["reviewer"].secret) == 401
        assert (
            status(client, groups[1]["operator"].secret) == status(client, external.secret) == 200
        )
