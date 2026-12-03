"""验证HTTP 接口在临时档案中的行为。"""

import json

from server.assist.jobs import ModelRunner
from tests.fixtures.http_host import error, success
from tests.model_integration.test_jobs import job_body
from tests.rest.in_process import profile_host


def test_provider_removal_preserves_job_version_and_checks_active_use(tmp_path, monkeypatch):
    # Hold the real queued job so the previously obtained removal impact becomes stale.
    monkeypatch.setattr(ModelRunner, "start", lambda *args: None)
    with profile_host(tmp_path) as host:
        profile = host.archive()
        path = "/model-providers/local-model"
        impact_path = path + "/removal-impact"
        config = {
            "id": "local-model",
            "kind": "httpJson",
            "base_url": "https://example.invalid/model",
            "api_key_env": "LOCAL_PROVIDER_TEST_KEY",
            "model": "first",
            "parameters": {"temperature": 0.2},
            "adapterVersion": "http-json-v1",
        }
        saved = success(profile.req("PUT", path, json=config))
        first_version = saved["configVersion"]
        assert saved["api_key_env"] == "***"
        first_impact = success(profile.req("GET", impact_path))
        assert first_impact["canRemove"] and first_impact["referencedJobCount"] == 0
        for method, suffix in [("GET", impact_path), ("DELETE", path)]:
            error(profile.req(method, suffix, role="reviewer"), 403, "OPERATION_FORBIDDEN")
        builtin = success(profile.req("GET", "/model-providers/mock/removal-impact"))
        assert not builtin["canRemove"] and builtin["blockedReason"] == "MODEL_PROVIDER_BUILTIN"
        error(profile.req("DELETE", "/model-providers/mock"), 409, "MODEL_PROVIDER_BUILTIN")

        data = job_body(provider="local-model")
        job = success(profile.req("POST", "/model-jobs", json=data), 202)
        job_path = "/model-jobs/" + job["id"]
        busy = error(
            profile.req("DELETE", path, json={"expectedConfigVersion": first_version}),
            409,
            "MODEL_PROVIDER_IN_USE",
        )
        assert busy["details"] == [success(profile.req("GET", impact_path))]
        assert busy["details"][0]["activeJobCount"] == 1
        assert busy["details"][0]["historicalJobCount"] == 0

        second_version = success(profile.req("PUT", path, json={**config, "model": "next"}))[
            "configVersion"
        ]
        assert second_version != first_version
        success(profile.req("POST", job_path + "/cancel", json={}))
        error(
            profile.req("DELETE", path, json={"expectedConfigVersion": first_version}),
            409,
            "MODEL_PROVIDER_CHANGED",
        )
        impact = success(profile.req("GET", impact_path))
        assert impact["canRemove"] and impact["historicalJobCount"] == 1
        assert impact["activeJobCount"] == 0 and impact["configVersion"] == second_version
        receipt = profile.req("DELETE", path, json={"expectedConfigVersion": second_version})
        assert success(receipt) == {**impact, "removed": True}
        error(profile.req("GET", path), 404, "MODEL_PROVIDER_NOT_FOUND")
        error(profile.req("POST", "/model-jobs", json=data), 404, "MODEL_PROVIDER_NOT_FOUND")
        assert [p["id"] for p in success(profile.req("GET", "/model-providers"))["items"]] == [
            "mock"
        ]
        history = success(profile.req("GET", job_path))
        snapshot = history["providerConfigSnapshot"]
        assert history["state"] == "cancelled" and history["providerConfigVersion"] == first_version
        assert snapshot["model"] == "first" and snapshot["parameters"] == {"temperature": 0.2}
        assert not {"api_key_env", "local_secret_ref", "base_url"} & snapshot.keys()
        with host.manager.open(profile.name).read() as db:
            audit = db.execute(
                "SELECT request_id, document_json FROM audit_events "
                "WHERE operation='modelProviderRemoved' AND target=?",
                ("local-model",),
            ).fetchall()
            assert len(audit) == 1
            assert audit[0][0] == receipt.headers["x-request-id"]
            assert json.loads(audit[0][1])["digest"] == second_version
