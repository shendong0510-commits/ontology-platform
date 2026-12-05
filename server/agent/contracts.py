"""面向业务对话页面的请求、答复和证据结构。"""

from typing import Literal

from pydantic import Field

from server.kernel.ontology.models import StrictModel

from .reasoning import ReasoningEffort


class ChatRequest(StrictModel):
    question: str = Field(min_length=1, max_length=8000)
    conversationId: str | None = Field(default=None, min_length=1, max_length=100)
    asOf: str | None = Field(default=None, max_length=48)
    timeZone: str | None = Field(default=None, min_length=1, max_length=80)
    modelRef: str | None = Field(default=None, min_length=1, max_length=100)
    reasoningEffort: ReasoningEffort | None = None


class ExampleQuestion(StrictModel):
    label: str = Field(min_length=1, max_length=100)
    question: str = Field(min_length=1, max_length=8000)


class ChatSource(StrictModel):
    system: str
    recordId: str
    occurredAt: str | None = None
    ingestedAt: str | None = None


class EvidenceField(StrictModel):
    label: str
    value: str


class EvidenceObject(StrictModel):
    type: str
    primaryKey: str
    href: str | None = None


class ChatEvidence(StrictModel):
    ref: str
    title: str
    record: str
    sources: list[ChatSource]
    tool: str | None = None
    requestId: str | None = None
    fields: list[EvidenceField] | None = None
    object: EvidenceObject | None = None


class ChatCandidate(StrictModel):
    index: int = Field(ge=1)
    label: str
    detail: str | None = None


class ChatStep(StrictModel):
    label: str
    summary: str | None = None
    failed: bool = False


class EffectiveModel(StrictModel):
    ref: str
    modelId: str
    label: str
    provider: str
    reasoningEffort: ReasoningEffort | None = None


class ChatAction(StrictModel):
    label: str = Field(min_length=1, max_length=100)
    actionType: str = Field(min_length=1)
    href: str
    unprefilled: list[str]


class ChatContent(StrictModel):
    usedFunctions: list[str] = Field(default_factory=list)
    action: ChatAction | None = None
    outcome: Literal["verified", "clarification", "unverified", "conversation"]
    asOf: str
    timeZone: str
    message: str = Field(min_length=1, description="答复正文。已核实答复在结论中引用查询凭证。")
    basis: str | None = Field(default=None, description="对象定位和业务时段说明，保留凭证引用。")
    details: str | None = Field(default=None, description="查询明细入口说明，保留查询引用。")
    evidence: list[ChatEvidence]
    candidates: list[ChatCandidate] | None = None
    steps: list[ChatStep] | None = None


class ChatReply(ChatContent):
    conversationId: str
    receiptId: str
    effectiveModel: EffectiveModel
    contextReset: bool | None = None


class ConversationItem(StrictModel):
    conversationId: str
    title: str
    createdAt: str
    updatedAt: str
    turnCount: int


class TurnError(StrictModel):
    code: str
    message: str
    status: int


class HistoryTurn(StrictModel):
    question: str
    asOf: str
    timeZone: str
    startedAt: str
    durationMs: int
    status: Literal["answered", "failed", "stopped"]
    receiptId: str
    requestId: str
    reply: ChatReply | None
    error: TurnError | None


class ConversationDetail(ConversationItem):
    turns: list[HistoryTurn]


class ConversationPage(StrictModel):
    items: list[ConversationItem]
    total: int
    pageSize: int
    nextCursor: str | None
