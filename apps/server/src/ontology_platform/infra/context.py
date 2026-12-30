"""把一次请求的身份、时钟和版本显式传给业务模块。"""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from .clock import now
from .tracing import Trace


@dataclass(frozen=True)
class DomainFacts:
    name: str
    public: bool
    owner: bool
    role: str | None


@dataclass(frozen=True)
class ResourceGrant:
    domain_id: UUID
    operations: frozenset[str]
    properties: frozenset[UUID] = frozenset()
    kind: str = ""


@dataclass(frozen=True)
class ApplicationAccess:
    id: UUID
    active: bool
    resources: dict[UUID, ResourceGrant]
    api_name: str = ""
    purpose: str | None = None
    valid_after: int | None = None


@dataclass
class RequestContext:
    trace: Trace
    actor: UUID | None = None
    application: UUID | None = None
    scopes: frozenset[str] = frozenset()
    authz_generation: int = 0
    release: int = 0
    clock: Callable[[], datetime] = now
    member_name: str = ""
    is_admin: bool = False
    session_digest: bytes | None = field(default=None, repr=False)
    csrf_token: str | None = field(default=None, repr=False)
    last_seen: datetime | None = None
    domains: dict[UUID, DomainFacts] = field(default_factory=dict)
    system_operation: str | None = None
    plants: dict[UUID, frozenset[str]] = field(default_factory=dict)
    groups: frozenset[UUID] = frozenset()
    released: frozenset[tuple[UUID, UUID]] = frozenset()
    authorization: ApplicationAccess | None = None
    client_id: str | None = None


type ReadVersion = Callable[[AsyncConnection, RequestContext], Awaitable[int]]
type OpenManifest = Callable[[AsyncConnection, RequestContext], Awaitable[None]]


async def read_snapshot(
    engine: AsyncEngine,
    context: RequestContext,
    read_access: ReadVersion,
    read_release: ReadVersion,
    open_manifest: OpenManifest | None = None,
) -> None:
    """两次读取共用一个快照。只有新建清单可写，退出后才允许访问外部数据。"""
    try:
        async with engine.begin() as conn:
            if open_manifest is None:
                await conn.execute(
                    text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                )
            else:
                await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"))
            context.authz_generation = await read_access(conn, context)
            context.release = await read_release(conn, context)
            if open_manifest:
                await open_manifest(conn, context)
    except (OperationalError, PoolTimeout) as exc:
        from .errors import DomainError

        raise DomainError("dependency_unavailable") from exc
