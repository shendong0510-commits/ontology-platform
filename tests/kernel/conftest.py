"""验证内核在临时档案中的行为。"""

from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from server.kernel import AuthContext, OntologyService, ProfileManager


@dataclass
class FixedClock:
    instant: datetime = datetime(2026, 10, 20, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.instant

    def advance(self, seconds: int) -> None:
        self.instant += timedelta(seconds=seconds)


@dataclass
class Environment:
    manager: ProfileManager
    service: OntologyService
    operator: AuthContext
    reviewer: AuthContext
    bootstrap: str = field(repr=False)
    clock: FixedClock


@pytest.fixture
def env(tmp_path: Path) -> Environment:
    clock = FixedClock()
    manager = ProfileManager(tmp_path / "中文 临时档案", {"empty", "library"}, clock=clock)
    bootstrap = manager.create_profile("empty")
    service = OntologyService(manager.open("empty"))
    grants = service.exchange_bootstrap(bootstrap)
    return Environment(
        manager,
        service,
        AuthContext(grants["operator"].secret),
        AuthContext(grants["reviewer"].secret),
        bootstrap,
        clock,
    )


def approve(env: Environment, cs: dict[str, Any]) -> dict[str, Any]:
    report = env.service.validate(env.operator, cs["id"], cs["revision"])
    assert report["valid"], [r for r in report["ledger"] if r["status"] == "failed"]
    env.service.submit(
        env.operator, cs["id"], {"revision": cs["revision"], "digest": report["digest"]}
    )
    env.service.review(
        env.reviewer,
        cs["id"],
        {
            "decision": "approve",
            "digest": report["digest"],
            "acknowledgedWarnings": [
                r["id"]
                for r in report["ledger"]
                if r["severity"] == "Warning" and r["status"] == "failed"
            ],
        },
    )
    return report


def publish(env: Environment, body: dict[str, Any]) -> dict[str, Any]:
    cs = env.service.create_changeset(env.operator, body)
    report = approve(env, cs)
    return env.service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
