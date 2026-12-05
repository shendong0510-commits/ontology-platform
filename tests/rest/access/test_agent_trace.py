from uuid import uuid4

import pytest

from server.agent.trace_store import replay
from server.agent.tracing import chat_trace, worker_environment
from server.kernel import DomainError


def test_disabled_trace_and_missing_receipts(tmp_path, monkeypatch):
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("ONTOLOGY_TRACE_DIR", raising=False)
    receipt = str(uuid4())
    with chat_trace("profile", receipt, True, {}):
        assert not worker_environment()
    with pytest.raises(DomainError) as disabled:
        replay("profile", "owner", receipt)
    assert (disabled.value.status, disabled.value.code) == (404, "TRACE_UNAVAILABLE")
    monkeypatch.setenv("ONTOLOGY_TRACE_DIR", str(tmp_path))
    for value in (receipt, "../foreign", ""):
        with pytest.raises(DomainError) as missing:
            replay("profile", "owner", value)
        assert (missing.value.status, missing.value.code) == (404, "TRACE_NOT_FOUND")
    monkeypatch.setenv("ONTOLOGY_TRACE_DIR", "relative")
    with pytest.raises(DomainError) as invalid, chat_trace("profile", receipt, True, {}):
        pytest.fail("relative directory accepted")
    assert invalid.value.code == "TRACE_CONFIG_INVALID"
