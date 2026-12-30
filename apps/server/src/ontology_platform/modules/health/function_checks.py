"""通过装配时提供的只读接口核验函数。缺少检查器时不能保存或签发检查证据。"""

from typing import Protocol
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...generated.models import FieldError
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from .evidence import Observation


class FunctionChecks(Protocol):
    async def __call__(
        self, doc: Data, graph: ontology.DefinitionGraph, *, draft: bool
    ) -> list[Data]: ...


async def validate_function(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID,
    doc: Data,
    functions: FunctionChecks | None,
) -> None:
    """改动单已锁定，先在有权编辑的视图内重建计算字段，再允许写入。"""
    if functions is None:
        raise DomainError("dependency_unavailable", "函数核验尚未配置。")
    graph = ontology.review_view(
        await ontology.workspace_graph(conn, ctx, change), ontology.model_domains(ctx)
    )
    for item in await functions(doc, graph, draft=True):
        if item["severity"] == "blocking":
            raise DomainError(
                "invalid_input",
                f"{item['rule']} {item['detail']}",
                fields=[FieldError(pointer=item["pointer"], reason=item["detail"])],
            )


async def function_issues(
    functions: FunctionChecks | None,
    before: ontology.DefinitionGraph,
    graph: ontology.DefinitionGraph,
) -> list[Observation]:
    """已有函数只复查依赖。以正文编号辨别同单草稿，避免重存相同内容漏掉制品检查。"""
    issues: list[Observation] = []
    for key, doc in graph.documents.items():
        if doc["kind"] not in {"function", "query"}:
            continue
        if functions is None:
            raise DomainError("dependency_unavailable", "函数核验尚未配置。")
        draft = graph.content_ids.get(key) != before.content_ids.get(key)
        for finding in await functions(doc, graph, draft=draft):
            issues.append(
                Observation(
                    finding["rule"],
                    UUID(key),
                    UUID(key),
                    finding["pointer"],
                    finding["severity"],
                    {"detail": finding["detail"]},
                )
            )
    return issues
