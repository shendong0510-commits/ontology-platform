"""迁移只操作当前连接的数据库。测试运行可注入独立连接。"""

from alembic import context
from sqlalchemy import create_engine
from sqlalchemy.engine import Connection
from sqlalchemy.pool import NullPool

from ontology_platform.infra.config import MigrationSettings
from ontology_platform.infra.database import database_url


def upgrade(connection: Connection) -> None:
    """每版变更连同版本记录一起提交。"""
    context.configure(connection=connection, transaction_per_migration=True)
    with context.begin_transaction():
        context.run_migrations()


if context.is_offline_mode():
    raise RuntimeError("迁移需要连接目标平台库")

existing = context.config.attributes.get("connection")
if existing is not None:
    upgrade(existing)
else:
    engine = create_engine(database_url(MigrationSettings()), poolclass=NullPool)
    with engine.connect() as connection:
        upgrade(connection)
