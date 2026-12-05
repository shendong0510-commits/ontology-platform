"""进程内的短期对话。业务证据只能在原用户、档案、版本和消费范围内重用。"""

import hashlib
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from time import monotonic
from typing import Any
from urllib.parse import quote
from uuid import uuid4

from pydantic import ValidationError

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.storage.normalization import canonical_json

from .access import ChatAccess, chat_access, consumer_access
from .contracts import ChatReply
from .model_settings import select_model
from .receipts import archive_receipt, check_citations
from .tracing import worker_span
from .worker import run_worker
from .worker_protocol import WorkerRequest
from .worker_stream import ProgressHandler

SESSION_TTL = 3600
MAX_SESSIONS = 128
MAX_ACTIVE = 4


def canonical_time(value: str) -> str:
    if not re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?(?:Z|[+-]\d\d:\d\d)", value
    ):
        raise DomainError("SCHEMA_INVALID", "asOf 需要包含日期、时间和时区")
    try:
        moment = datetime.fromisoformat(value)
        return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (ValueError, OverflowError) as exc:
        raise DomainError("SCHEMA_INVALID", "asOf 不是有效业务时点") from exc


@dataclass
class Conversation:
    profile: str
    access: ChatAccess
    as_of: str
    zone: str
    model_ref: str
    memory: dict[str, Any] | None = None
    busy: bool = False
    touched: float = field(default_factory=monotonic)


@dataclass
class Replay:
    digest: str
    conversation: str
    reply: dict[str, Any] | None = None


class Conversations:
    def __init__(self) -> None:
        self.sessions: dict[str, Conversation] = {}
        self.requests: dict[tuple[str, str, str], Replay] = {}

    def _prune(self) -> None:
        cutoff = monotonic() - SESSION_TTL
        for key, session in list(self.sessions.items()):
            if not session.busy and session.touched < cutoff:
                del self.sessions[key]
        self.requests = {k: v for k, v in self.requests.items() if v.conversation in self.sessions}
        if len(self.requests) >= 2 * MAX_SESSIONS:
            oldest = next((k for k, v in self.requests.items() if v.reply is not None), None)
            if oldest is not None:
                del self.requests[oldest]

    async def turn(
        self,
        service: OntologyService,
        ctx: AuthContext,
        data: dict[str, Any],
        key: str,
        origin: str,
        disconnected: Callable[[], Awaitable[bool]],
        on_progress: ProgressHandler | None = None,
        on_started: Callable[[], None] | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        self._prune()
        profile = service.store.profile_id
        access = chat_access(service, ctx)
        context = {"profileId": profile, "ontologyVersion": access.version}
        owner_key = (profile, access.owner, key)
        digest = hashlib.sha256(canonical_json(data).encode()).hexdigest()
        if not data["question"].strip() or not 1 <= len(key) <= 200:
            raise DomainError("SCHEMA_INVALID", "问题或幂等键无效")
        explicit_time = canonical_time(data["asOf"]) if "asOf" in data else None
        replay = self.requests.get(owner_key)
        if replay:
            if replay.digest != digest:
                raise DomainError("IDEMPOTENCY_CONFLICT", "此幂等键已用于其他问句", 409)
            if self.sessions[replay.conversation].access != access:
                raise DomainError("AGENT_CONTEXT_CHANGED", "本体版本或范围已变化，请新建对话", 409)
            if replay.reply is None:
                raise DomainError("AGENT_BUSY", "本次问答仍在进行", 409)
            return replay.reply, context
        if sum(s.busy for s in self.sessions.values()) >= MAX_ACTIVE:
            raise DomainError("AGENT_BUSY", "Agent 正在处理其他查询，请稍后重试", 503)
        supplied = data.get("conversationId")
        identity = supplied or "conv-" + uuid4().hex
        session = self.sessions.get(identity) if supplied is not None else None
        if supplied is not None:
            if not session or session.profile != profile or session.access.owner != access.owner:
                raise DomainError("AGENT_CONVERSATION_GONE", "请新建对话后继续", 409)
            if session.access != access:
                raise DomainError("AGENT_CONTEXT_CHANGED", "本体版本或范围已变化，请新建对话", 409)
            if session.busy:
                raise DomainError("AGENT_BUSY", "请等待本会话的上一问完成", 409)
        model_ref = data.get("modelRef") or (session.model_ref if session else None)
        selection = select_model(service, model_ref)
        options = selection.reasoning
        effort = data.get("reasoningEffort")
        if effort is not None and (not options or effort not in options.levels):
            raise DomainError("AGENT_REASONING_UNSUPPORTED", "所选模型不支持这个推理等级", 422)
        if effort is None and options:
            effort = options.defaultLevel
        if session is None:
            if len(self.sessions) >= MAX_SESSIONS:
                oldest = min(
                    (k for k, v in self.sessions.items() if not v.busy),
                    key=lambda k: self.sessions[k].touched,
                )
                del self.sessions[oldest]
                self._prune()
            now = service.clock().astimezone(UTC).isoformat(timespec="milliseconds")
            session = Conversation(
                profile,
                access,
                explicit_time or canonical_time(now),
                data.get("timeZone", "Asia/Shanghai"),
                selection.ref,
            )
            self.sessions[identity] = session
        session.busy = True
        item = self.requests[owner_key] = Replay(digest, identity)
        try:
            as_of = explicit_time or session.as_of
            zone = data.get("timeZone", session.zone)
            request = WorkerRequest(
                question=data["question"],
                asOf=as_of,
                timeZone=zone,
                memory=session.memory if as_of == session.as_of else None,
                **({"reasoningEffort": effort} if effort is not None else {}),
            )
            if on_progress is not None:
                request.protocol = 2
            payload = request.model_dump(exclude_unset=True)
            # 子进程会通过 MCP 回到同一档案。等待它时持有写事务会阻塞它自己的查询。
            with consumer_access(service, ctx, access) as (token, fingerprint):
                with worker_span(profile, access.owner, token, access.version, fingerprint):
                    result = await run_worker(
                        origin,
                        profile,
                        token,
                        payload,
                        disconnected,
                        selection=selection,
                        on_progress=on_progress,
                        on_started=on_started,
                    )
                if (
                    result.get("version") != access.version
                    or result.get("scopeFingerprint") != fingerprint
                ):
                    raise DomainError(
                        "AGENT_CONTEXT_CHANGED", "本轮本体版本或范围已变化，请重新查询", 409
                    )
            if chat_access(service, ctx) != access:
                raise DomainError("AGENT_CONTEXT_CHANGED", "本体版本或权限已变化，请重新查询", 409)
            raw = result.get("reply")
            if not isinstance(raw, dict) or raw.get("asOf") != as_of or raw.get("timeZone") != zone:
                raise DomainError("AGENT_BAD_RESPONSE", "问答时点与会话不一致", 502)
            if result.get("modelId") != selection.model_id:
                raise DomainError("AGENT_BAD_RESPONSE", "Agent 返回的模型与本轮选择不一致", 502)
            if result.get("reasoningEffort") != effort:
                raise DomainError("AGENT_BAD_RESPONSE", "Agent 使用的推理等级与本轮选择不一致", 502)
            reported = result.get("responseModel", selection.model_id)
            if (
                not isinstance(reported, str)
                or not 1 <= len(reported) <= 200
                or not reported.isprintable()
            ):
                raise DomainError("AGENT_BAD_RESPONSE", "Agent 返回的模型标识无效", 502)
            try:
                reply = ChatReply.model_validate(
                    {
                        **raw,
                        "conversationId": identity,
                        "receiptId": ctx.request_id,
                        "effectiveModel": {
                            **selection.effective(reported),
                            "reasoningEffort": effort,
                        },
                    }
                )
            except ValidationError as exc:
                raise DomainError("AGENT_BAD_RESPONSE", "Agent 答复不符合接口约定", 502) from exc
            if reply.action and not reply.action.href.startswith(
                f"/p/{quote(profile, safe='')}/actions?"
            ):
                raise DomainError("AGENT_BAD_RESPONSE", "行动链接与本轮档案或答复不一致", 502)
            check_citations(reply)
            document = reply.model_dump(exclude_none=True)
            archive_receipt(
                ctx.request_id,
                data["question"],
                {**context, "scopeFingerprint": fingerprint},
                document,
                result.get("reads", []),
            )
            # A failed switch must leave follow-ups on the last working model.
            session.model_ref = selection.ref
            session.memory = result.get("memory")
            session.as_of, session.zone = as_of, zone
            item.reply = document
            return item.reply, context
        finally:
            session.busy = False
            session.touched = monotonic()
            if item.reply is None:
                del self.requests[owner_key]
                if supplied is None:
                    del self.sessions[identity]
