"""Run the deterministic Agent evaluation on a private loopback server and a fresh profile."""

import argparse
import os
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import uvicorn
from prepare import EXAMPLE, HERE, prepare

PLATFORM = HERE.parents[1]
sys.path.insert(0, str(PLATFORM))


@contextmanager
def consumer(workspace):
    from dev import bind_backend
    from server.app import create_app
    from server.kernel import AuthContext, OntologyService
    from server.local.runtime import load_manager

    manager = load_manager(workspace / "profiles")
    service = OntologyService(manager.open("inbound-eval"))
    operator = service.open_local_session("offline-evaluation")["operator"]
    ctx = AuthContext(operator.secret)
    try:
        (scope,) = service.scopes(ctx)
        token = service.issue_token(
            ctx, role="consumer", scope_rid=scope["rid"], operations=set(scope["operations"])
        )
        try:
            with bind_backend(0) as sock:
                app = create_app(manager, content=[EXAMPLE])
                server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
                thread = threading.Thread(
                    target=server.run, kwargs={"sockets": [sock]}, daemon=True
                )
                thread.start()
                try:
                    deadline = time.monotonic() + 20
                    while not server.started:
                        if not thread.is_alive() or time.monotonic() >= deadline:
                            raise RuntimeError("The isolated evaluation server failed to start")
                        time.sleep(0.05)
                    yield {
                        "ONTOLOGY_MCP_ORIGIN": f"http://127.0.0.1:{sock.getsockname()[1]}",
                        "ONTOLOGY_MCP_PROFILE": "inbound-eval",
                        "ONTOLOGY_CONSUMER_TOKEN": token.secret,
                        "ONTOLOGY_EVAL_WAREHOUSE": str(workspace / "warehouse.duckdb"),
                    }
                finally:
                    server.should_exit = True
                    thread.join(15)
                    if thread.is_alive():
                        raise RuntimeError("The evaluation server did not shut down")
        finally:
            service.revoke_token(ctx, token.id)
    finally:
        service.close_local_session(ctx)


def run(root, agent, splits, edition="v1", verify_only=False):
    worker = agent.resolve(strict=True) / "src/tamper.ts"
    if not worker.is_file():
        raise ValueError("Pass the ontology-agent checkout containing src/tamper.ts")
    root = root.resolve()
    if any((p / ".git").exists() for p in (root, *root.parents)):
        raise ValueError("Use a new evaluation directory outside Git")
    root.mkdir(parents=True, exist_ok=False)
    workspace = root / "workspace"
    prepare(workspace)
    with consumer(workspace) as settings:
        env = {**os.environ, **settings, "PYTHONDONTWRITEBYTECODE": "1"}
        for split in splits:
            subprocess.run(
                [
                    "node",
                    str(worker),
                    "--questions",
                    str((HERE / "v2" if edition == "v2" else HERE) / split),
                    "--evaluation-dir",
                    str(HERE),
                    "--python",
                    sys.executable,
                    "--output",
                    str(root / split),
                    *(["--verify-only"] if verify_only else []),
                ],
                env=env,
                check=True,
                cwd=worker.parents[1],
            )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--agent", type=Path, required=True)
    parser.add_argument("--split", choices=["dev", "test", "both", "follow-up"], default="both")
    parser.add_argument("--edition", choices=["v1", "v2"], default="v1")
    parser.add_argument("--verify-only", action="store_true")
    options = parser.parse_args()
    if options.split == "follow-up" and options.edition != "v2":
        parser.error("the follow-up bank requires --edition v2")
    run(
        options.output,
        options.agent,
        ["dev", "test"] if options.split == "both" else [options.split],
        options.edition,
        options.verify_only,
    )
