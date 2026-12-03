"""组装平台领域服务。OntologyService 共用于 REST 和 MCP，子包分别处理定义、治理、资产、对象、
行动、函数、权限及存储。
"""

from server.kernel.access.identity import AuthContext, EntryPoint
from server.kernel.storage.errors import DomainError
from server.kernel.storage.profile_store import ProfileManager

from .service import OntologyService

__all__ = ["AuthContext", "DomainError", "EntryPoint", "OntologyService", "ProfileManager"]
