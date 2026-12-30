"""平台库使用 psycopg 驱动，构造连接时保留密码中的特殊字符。"""

from sqlalchemy import URL
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from .config import MigrationSettings, ServiceSettings


def database_url(settings: ServiceSettings | MigrationSettings) -> URL:
    """根据连接用途选择凭据，避免在日志或配置文件中拼出完整连接串。"""
    user: str
    if isinstance(settings, MigrationSettings):
        user, password = settings.migrator_user, settings.migrator_password_file
    else:
        user, password = settings.user, settings.password_file
    return URL.create(
        "postgresql+psycopg",
        username=user,
        password=password.get_secret_value(),
        host=settings.host,
        port=settings.port,
        database=settings.name,
    )


def create_pool(settings: ServiceSettings) -> AsyncEngine:
    """每个服务进程复用一个连接池，由应用生命周期负责释放。"""
    return create_async_engine(database_url(settings), pool_pre_ping=True, hide_parameters=True)
