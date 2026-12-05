"""Keep the answer and its supporting MCP reads together when a run directory is configured."""

import json
import os
import re
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

from server.kernel import DomainError

from .contracts import ChatReply

_REF = r"c[1-9][0-9]*(?:/[0-9]+)?"
_CITATIONS = re.compile(rf"\[({_REF}(?:、{_REF})*)\]")


def without_citations(message: str) -> str:
    return _CITATIONS.sub("", message)


def check_citations(reply: ChatReply) -> None:
    if reply.outcome == "conversation" and (
        reply.evidence
        or reply.candidates
        or reply.steps
        or reply.action
        or reply.basis
        or reply.details
        or _CITATIONS.search(reply.message)
    ):
        raise DomainError("AGENT_BAD_RESPONSE", "普通对话不能附带业务查询或凭证", 502)
    if reply.outcome != "verified":
        return
    sections = [text for text in (reply.message, reply.basis, reply.details) if text is not None]
    refs = {item.ref for item in reply.evidence}
    calls = {ref.partition("/")[0] for ref in refs}
    cited = {
        ref for text in sections for group in _CITATIONS.findall(text) for ref in group.split("、")
    }
    if (
        any(not _CITATIONS.search(text) for text in sections)
        or len(refs) != len(reply.evidence)
        or not cited <= refs | calls
        or any(not re.fullmatch(_REF, ref) for ref in refs)
    ):
        raise DomainError("AGENT_BAD_RESPONSE", "已核实答复的引用与本轮凭证不一致", 502)


def archive_receipt(
    request_id: str,
    question: str,
    context: dict[str, Any],
    reply: dict[str, Any],
    reads: list[dict[str, Any]],
) -> None:
    configured = os.getenv("ONTOLOGY_AGENT_RUNS_DIR")
    if not configured:
        return
    directory = Path(configured)
    if not directory.is_absolute():
        raise DomainError("AGENT_RECEIPT_STORE", "问答记录目录需要使用绝对路径", 503)
    receipt = {
        "requestId": request_id,
        "question": question,
        "readContext": context,
        "reply": reply,
        "reads": reads,
    }
    temporary: Path | None = None
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=directory, prefix="web-", suffix=".tmp", delete=False
        ) as stream:
            temporary = Path(stream.name)
            json.dump(receipt, stream, ensure_ascii=False, allow_nan=False)
        # The request boundary generates this UUID, even when the client sends its own header.
        temporary.replace(directory / f"web-{request_id}.json")
    except OSError as exc:
        raise DomainError(
            "AGENT_RECEIPT_STORE", "本轮凭证未能保存，请检查问答记录目录", 503
        ) from exc
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
