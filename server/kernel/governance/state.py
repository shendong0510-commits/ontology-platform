"""声明并校验改动单允许的状态转换。"""

from server.kernel.storage.errors import DomainError

TRANSITIONS: dict[str, dict[str, str]] = {
    "edit": {s: "draft" for s in ("draft", "invalid", "validated", "rejected")},
    "validate_ok": {s: "validated" for s in ("draft", "invalid")},
    "validate_error": {s: "invalid" for s in ("draft", "invalid")},
    "submit": {"validated": "in_review"},
    "approve": {"in_review": "approved"},
    "reject": {"in_review": "rejected"},
    "withdraw": {s: "draft" for s in ("in_review", "approved", "stale")},
    "head_changed": {
        s: "stale" for s in ("draft", "invalid", "validated", "in_review", "approved")
    },
    "close": {
        s: "closed"
        for s in (
            "draft",
            "invalid",
            "validated",
            "in_review",
            "approved",
            "rejected",
            "stale",
            "conflict",
        )
    },
    "merge_ok": {"approved": "merged"},
    "merge_stale": {"approved": "stale"},
    "merge_invalid": {"approved": "invalid"},
}


def transition(current: str, event: str) -> str:
    next_state = TRANSITIONS.get(event, {}).get(current)
    if next_state is None:
        raise DomainError("STATE_TRANSITION_INVALID", f"{current} 状态不能进行 {event}", 409)
    return next_state
