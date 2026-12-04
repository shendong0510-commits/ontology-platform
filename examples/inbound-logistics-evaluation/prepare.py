"""Create a separate, writable benchmark profile using the published example's model."""

import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

import duckdb

HERE = Path(__file__).resolve().parent
EXAMPLE = HERE.parent / "inbound-logistics"


# When a plan is a window, plannedAt marks its deadline. Both endpoints remain queryable.
PLANNED = {
    "InboundRequestLine": "arrivalWindowEnd",
    "TripStop": "appointmentEnd",
    "TransportTrip": "plannedDepartureAt",
    "StopEta": "estimatedArrivalAt",
}
AUDIT = {
    "sourceSystem": "sourceSystem",
    "sourceRecordId": "sourceRecordId",
    "ingestedAt": "knowledgeTime",
    "receivedAt": "occurredAt",
    "readyAt": "occurredAt",
    "occurredAt": "occurredAt",
}


def publish_roles(workspace: Path, profile: str) -> None:
    sys.path.insert(0, str(HERE.parents[1]))
    from server.kernel import AuthContext, OntologyService
    from server.kernel.functions.trusted_discovery import discover, use_content
    from server.kernel.ontology.yaml_codec import dumps, loads
    from server.local.runtime import load_manager

    service = OntologyService(load_manager(workspace / "profiles").open(profile))
    with use_content(discover([EXAMPLE])):
        owner = service.open_local_session("evaluation-setup")["operator"]
        ctx = AuthContext(owner.secret)
        try:
            exported = service.export_yaml(ctx)
            model = loads(exported["yaml"])
            for obj in model["ontology"]["objectTypes"]:
                for prop in obj["properties"]:
                    name = prop["apiName"]
                    role = "plannedAt" if PLANNED.get(obj["apiName"]) == name else AUDIT.get(name)
                    if role:
                        prop["semanticRole"] = role
            cs = service.import_yaml(
                ctx, {"base_version": exported["ontologyVersion"], "yaml": dumps(model)}
            )["changeSet"]
            check = service.check_publication(ctx, cs["id"])
            if not check["valid"]:
                raise ValueError(check["errors"])
            service.publish(
                ctx,
                cs["id"],
                {
                    "revision": check["revision"],
                    "digest": check["digest"],
                    "acknowledgedWarnings": [w["ruleId"] for w in check["warnings"]],
                    "comment": "在独立评测档案中标注属性语义角色",
                },
            )
        finally:
            service.close_local_session(ctx)


def prepare(workspace: Path, profile: str = "inbound-eval") -> None:
    if workspace.exists():
        raise ValueError("评测目录必须是尚未创建的目录")
    with tempfile.TemporaryDirectory() as temp:
        seed = Path(temp) / "evaluation.duckdb"
        with duckdb.connect(str(seed)) as db:
            db.execute((EXAMPLE / "warehouse.sql").read_text("utf-8"))
            db.execute((HERE / "fixtures.sql").read_text("utf-8"))
        subprocess.run(
            [
                sys.executable,
                "-B",
                str(EXAMPLE / "setup.py"),
                str(workspace),
                "--profile",
                profile,
                "--warehouse",
                str(seed),
            ],
            check=True,
        )

    publish_roles(workspace, profile)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", type=Path)
    parser.add_argument("--profile", default="inbound-eval")
    options = parser.parse_args()
    prepare(options.workspace.resolve(), options.profile)
