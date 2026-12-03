"""读取当前档案为特定业务函数准备的示例问题。"""

from typing import Annotated

from pydantic import Field, TypeAdapter

from server.kernel import AuthContext, DomainError, OntologyService

from .access import chat_access
from .contracts import ExampleQuestion


class ConfiguredQuestion(ExampleQuestion):
    function: str = Field(min_length=1, max_length=100)


_questions = TypeAdapter(Annotated[list[ConfiguredQuestion], Field(max_length=32)])


def example_questions(service: OntologyService, ctx: AuthContext) -> list[dict[str, str]]:
    service.authorize(ctx, "instances:read")
    path = service.store.directory / "agent-examples.json"
    if not path.exists():
        return []
    access = chat_access(service, ctx)
    if "functions:run" not in access.operations:
        return []
    try:
        if (
            path.is_symlink()
            or not path.is_file()
            or path.resolve().parent != service.store.directory
        ):
            raise ValueError
        with path.open("rb") as handle:
            content = handle.read(65537)
        if len(content) > 65536:
            raise ValueError
        prompts = _questions.validate_json(content)
    except (OSError, ValueError) as exc:
        raise DomainError("SCHEMA_INVALID", "档案中的示例问题配置无效") from exc
    # The same profile can serve several consumption scopes. Only expose prompts
    # for functions in the caller's selected scope, including its issuance ceiling.
    return [
        {"label": prompt.label, "question": prompt.question}
        for prompt in prompts
        if prompt.function in access.functions
    ]
