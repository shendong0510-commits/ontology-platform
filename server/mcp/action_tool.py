"""Project a scoped in-memory action preview into the human submission form."""

from typing import Any
from urllib.parse import quote, urlencode

from server.kernel import AuthContext, OntologyService
from server.kernel.actions.action_preview import preview_action
from server.kernel.storage.profile_store import current_documents


def form_link(profile: str, action: str, parameters: dict[str, Any]) -> tuple[str, list[str]]:
    fields = {"action": action}
    unprefilled = []
    for key, value in parameters.items():
        if isinstance(value, dict) and "objectType" in value and "primaryKey" in value:
            value = value["primaryKey"]
        if isinstance(value, bool):
            text = "true" if value else "false"
        elif isinstance(value, (str, int, float)):
            text = str(value)
        else:
            unprefilled.append(key)
            continue
        fields[f"p.{key}"] = text
    return f"/p/{quote(profile, safe='')}/actions?{urlencode(fields)}", unprefilled


def scoped_preview(
    service: OntologyService, ctx: AuthContext, name: str, supplied: dict[str, Any]
) -> dict[str, Any]:
    with service.store.read() as db:
        actor = service._auth(db, ctx, "actions:preview")
        preview = preview_action(
            service, db, actor, name, supplied, include_definition_snapshot=False
        )
        definition = current_documents(db)[preview["actionRid"]]
        # Each human submission generates its own platform-assigned keys and uses form defaults.
        parameters = {key: preview["parameters"][key] for key in supplied}
        href, skipped = form_link(service.store.profile_id, name, parameters)
        return {
            "actionType": name,
            "displayName": definition["displayName"],
            "parameters": parameters,
            "expectedEdits": preview["changes"],
            "warnings": [item["reason"] for item in preview["criteria"] if not item["passed"]],
            "submitHref": href,
            "unprefilledParameters": skipped,
        }
