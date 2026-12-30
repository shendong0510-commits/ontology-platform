"""分离平台业务、行动数据和审计，给后续对象设置最小默认权限。"""

from alembic import op

revision = "0001"
down_revision = None


def upgrade() -> None:
    """由迁移账号执行。只读投影由创建具体视图的迁移逐一授权。"""
    op.execute("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
    for schema in ("platform", "action_data", "audit"):
        op.execute(f"CREATE SCHEMA {schema}")
        op.execute(f"GRANT USAGE ON SCHEMA {schema} TO op_service")
        permissions = "SELECT, INSERT" if schema == "audit" else "SELECT, INSERT, UPDATE, DELETE"
        op.execute(
            f"ALTER DEFAULT PRIVILEGES IN SCHEMA {schema} "
            f"GRANT {permissions} ON TABLES TO op_service"
        )
    op.execute("GRANT USAGE ON SCHEMA action_data TO op_doris")
