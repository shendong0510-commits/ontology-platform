"""验证临时档案中的接口契约。"""

import re

import pytest

from server.kernel import AuthContext, DomainError
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.kernel.conftest import publish


def assert_no_storage_identity(value):
    if isinstance(value, dict):
        assert not value.keys() & {"bindingRid", "bindingVersions", "assetId", "provenance"}
        for key, child in value.items():
            assert_no_storage_identity(key)
            assert_no_storage_identity(child)
    elif isinstance(value, list):
        for child in value:
            assert_no_storage_identity(child)
    elif isinstance(value, str):
        assert not re.search(r"ri\.[\w.-]*binding[\w.-]*", value, re.IGNORECASE)
        assert value not in {"branches", "books", "loan_records"}


@pytest.mark.parametrize("partial", [False, True])
def test_consumer_instance_responses_omit_storage_identities(env, partial):
    load_assets(env.service.store)
    definitions, bindings = library_bindings()
    scope = consumer_scope(definitions)
    if partial:
        bindings = [b for b in bindings if b["target"] not in {"BookItem", "LoanBook"}]
    publish(env, draft(definitions + bindings + [scope]))
    grant = env.service.issue_token(
        env.operator,
        role="consumer",
        operations={"metadata:read", "instances:read"},
        scope_rid=scope["rid"],
    )
    consumer = AuthContext(grant.secret)
    service = env.service
    responses = [
        service.instances(consumer, "LoanRecord", {}),
        service.instances(consumer, "LoanRecord", key="LN-100"),
        service.instances(consumer, "LoanRecord", key="LN-100", side="branch"),
        service.instances(consumer, "LoanRecord", key="LN-100", neighbors=2),
        service.metadata(consumer),
    ]
    for response in responses:
        assert_no_storage_identity(response)
    assert responses[3]["skippedCount"] == (1 if partial else 0)
    assert "skippedSides" not in responses[3]
    assert responses[0]["readContext"]["asOf"]
    assert responses[0]["sourceState"]["bound"] is True
    full = service.instances(env.operator, "LoanRecord", {})
    assert full["sourceState"]["bindingRid"]
    assert full["readContext"]["bindingVersions"]
    assert full["items"][0]["provenance"]["assetId"] == "loan_records"
    # The reviewer never had instance-read capability. Do not expand that role
    # just to make its representation look like an operator's.
    with pytest.raises(DomainError, match="未获授"):
        service.instances(env.reviewer, "LoanRecord", {})
