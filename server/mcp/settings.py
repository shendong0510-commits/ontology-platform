"""保存每个档案的本机 MCP 开关，供所有者和协议入口读取。"""

import json
from uuid import uuid4

from server.kernel.storage.clock import timestamp
from server.kernel.storage.profile_store import ProfileStore

KEY = "mcp.model.enabled"


def model_enabled(store: ProfileStore) -> bool:
    with store.read() as db:
        row = db.execute("SELECT value FROM profile_meta WHERE key=?", (KEY,)).fetchone()
        return row is not None and row[0] == "true"


def set_model_enabled(store: ProfileStore, enabled: bool) -> dict[str, object]:
    with store.transaction() as db:
        db.execute(
            "INSERT INTO profile_meta VALUES (?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (KEY, json.dumps(enabled)),
        )
        db.execute(
            "INSERT INTO audit_events VALUES (?,?,?,?,?,?,?,?,?)",
            (
                str(uuid4()),
                "local-owner",
                "local",
                "mcpModelConfigured",
                store.profile_id,
                str(uuid4()),
                timestamp(store.manager.clock),
                "ok",
                json.dumps({"enabled": enabled}),
            ),
        )
    return {"profileId": store.profile_id, "modelMcpEnabled": model_enabled(store)}
