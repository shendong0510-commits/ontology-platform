"""验证HTTP 接口在临时档案中的行为。"""

import os
import secrets
import subprocess
import sys
from pathlib import Path

import pytest

from server.kernel import AuthContext, DomainError, OntologyService, ProfileManager
from server.kernel.storage.token_records import insert_token
from server.local.runtime import save_allowlist
from tests.fixtures.definitions import draft, object_doc


def test_owner_reissue_revokes_all_retains_authorship_and_never_logs(tmp_path: Path):
    manager = ProfileManager(tmp_path / "含中文和空格的恢复目录", {"recovery"})
    bootstrap = manager.create_profile("recovery")
    save_allowlist(manager)
    service = OntologyService(manager.open("recovery"))
    grants = service.exchange_bootstrap(bootstrap)
    cs = service.create_changeset(
        AuthContext(grants["operator"].secret), draft([object_doc("Device")])
    )
    with service.store.transaction() as db:
        machine = insert_token(
            db, manager.clock, "recovery", "machine", "modelerMcp", {"models:read"}, "mcp"
        )
    secret = secrets.token_urlsafe(48)
    result = subprocess.run(
        [
            sys.executable,
            str(Path(__file__).resolve().parents[3] / "dev.py"),
            "profiles",
            "reissue",
            "recovery",
            "--data-root",
            str(manager.root),
        ],
        env={**os.environ, "PYTHONUTF8": "1", "ONTOLOGY_BOOTSTRAP_TOKEN": secret},
        capture_output=True,
        encoding="utf-8",
        timeout=20,
    )
    assert result.returncode == 0, result.stderr
    for token in [bootstrap, secret, machine.secret, *(g.secret for g in grants.values())]:
        assert token not in result.stdout + result.stderr
    for grant in [*grants.values(), machine]:
        with pytest.raises(DomainError) as caught:
            service.whoami(AuthContext(grant.secret))
        assert caught.value.code == "TOKEN_INVALID"
    new = service.exchange_bootstrap(secret)
    assert {role: g.actor_id for role, g in new.items()} == {
        role: g.actor_id for role, g in grants.items()
    }
    assert (
        service.changeset(AuthContext(new["operator"].secret), cs["id"])["operations"]
        == cs["operations"]
    )
    with pytest.raises(DomainError):
        service.exchange_bootstrap(secret)
    with service.store.read() as db:
        assert (
            db.execute(
                "SELECT count(*) FROM audit_events WHERE operation='bootstrapReissued'"
            ).fetchone()[0]
            == 1
        )
        dump = "\n".join(db.iterdump())
        assert secret not in dump and bootstrap not in dump


def test_reissue_is_local_only_and_invalid_input_has_no_side_effect(tmp_path: Path):
    manager = ProfileManager(tmp_path, {"recovery"})
    bootstrap = manager.create_profile("recovery")
    with pytest.raises(DomainError):
        manager.reissue_bootstrap("recovery", bootstrap_secret="bad")
    assert OntologyService(manager.open("recovery")).exchange_bootstrap(bootstrap)
    from server.app import create_app

    assert not any(
        "reissue" in str(getattr(route, "path", "")) for route in create_app(manager).routes
    )
