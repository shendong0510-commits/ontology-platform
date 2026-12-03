"""读取当前本体、工作流记录、审计及资源版本历史。"""

import json
from typing import Any

from server.kernel.access.identity import AuthContext
from server.kernel.base import ServiceBase
from server.kernel.storage.normalization import snapshot
from server.kernel.storage.profile_store import current_documents, head_version
from server.kernel.storage.read_journal import audit_history
from server.kernel.storage.records import _load


class ReadService(ServiceBase):
    def resources(self, ctx: AuthContext) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return {
                "ontologyVersion": head_version(db),
                "resources": snapshot(current_documents(db)),
            }

    def changeset(self, ctx: AuthContext, changeset_id: str) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return _load(db, "changesets", changeset_id)

    def validation(self, ctx: AuthContext, run_id: str) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return _load(db, "validation_runs", run_id)

    def history(self, ctx: AuthContext) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return {
                "versions": [
                    {**dict(row), "document": json.loads(row["document_json"])}
                    for row in db.execute(
                        "SELECT * FROM resource_versions ORDER BY commit_version, resource_rid"
                    )
                ],
                "commits": [
                    json.loads(row[0])
                    for row in db.execute(
                        "SELECT document_json FROM ontology_commits ORDER BY ontology_version"
                    )
                ],
                "references": [dict(row) for row in db.execute("SELECT * FROM reference_index")],
                "proposals": [
                    json.loads(row[0])
                    for row in db.execute("SELECT document_json FROM proposals ORDER BY id")
                ],
                "reviews": [
                    json.loads(row[0]) for row in db.execute("SELECT document_json FROM reviews")
                ],
                "audit": audit_history(db),
            }

    def rules(self, ctx: AuthContext) -> list[dict[str, Any]]:
        with self.store.read() as db:
            self._auth(db, ctx, "rules:read")
            return self.registry.catalog()
