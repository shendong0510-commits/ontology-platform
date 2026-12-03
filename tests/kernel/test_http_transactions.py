"""验证内核在临时档案中的行为。"""

import pytest

from server.api.transactions import execute
from server.kernel import DomainError, OntologyService
from server.kernel.service import FAULT_POINTS
from server.kernel.storage.api_storage import ensure_api_schema
from tests.fixtures.definitions import draft, pack

from .conftest import approve


@pytest.mark.parametrize("point", FAULT_POINTS)
@pytest.mark.parametrize("domain_error", [False, True])
def test_http_transaction_and_idempotency_rollback_at_every_merge_point(env, point, domain_error):
    cs = env.service.create_changeset(env.operator, draft(pack()))
    report = approve(env, cs)
    with env.service.store.transaction() as db:
        ensure_api_schema(db)
    with env.service.store.read() as db:
        before = list(db.iterdump())

    def fault(here):
        if here == point:
            if domain_error:
                raise DomainError("INJECTED_FAILURE", "受控故障", 500)
            raise RuntimeError("受控故障")

    service = OntologyService(env.service.store, fault_injector=fault)
    with pytest.raises((DomainError, RuntimeError)):
        execute(
            service,
            env.reviewer,
            "models:merge",
            lambda: service.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
            idempotency_key="retry",
            idempotency_scope="merge",
            body={"digest": report["digest"]},
        )
    with env.service.store.read() as db:
        assert list(db.iterdump()) == before
    result = execute(
        env.service,
        env.reviewer,
        "models:merge",
        lambda: env.service.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
        idempotency_key="retry",
        idempotency_scope="merge",
        body={"digest": report["digest"]},
    )
    assert result["data"]["ontologyVersion"] == 1
    again = execute(
        env.service,
        env.reviewer,
        "models:merge",
        lambda: pytest.fail("cache missed"),
        idempotency_key="retry",
        idempotency_scope="merge",
        body={"digest": report["digest"]},
    )
    assert again == result
