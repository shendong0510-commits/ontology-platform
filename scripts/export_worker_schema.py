"""Write the portable schema for the Agent subprocess protocol."""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from server.agent.worker_protocol import protocol_schema  # noqa: E402

if __name__ == "__main__":
    target = ROOT / "docs/agent-worker-protocol.schema.json"
    with target.open("w", encoding="utf-8", newline="\n") as output:
        output.write(json.dumps(protocol_schema(), ensure_ascii=False, indent=2) + "\n")
