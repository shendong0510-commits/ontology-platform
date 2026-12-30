"""登记已有的 Iceberg 目录，保留最近一次检测结果和停用记录。"""

from alembic import op

revision = "0008"
down_revision = "0007"


def upgrade() -> None:
    """只有显式删除后才释放目录名，停用不改变连接身份。"""
    op.execute("""
    CREATE TABLE platform.data_connection (
        id uuid PRIMARY KEY DEFAULT uuidv7(),
        catalog text NOT NULL,
        name text NOT NULL,
        source_timezone text,
        namespaces text[] NOT NULL,
        metadata_service text,
        status text NOT NULL CHECK (status IN ('enabled','disabled','deleted')),
        report jsonb NOT NULL,
        revision bigint NOT NULL DEFAULT 1,
        CHECK (status <> 'enabled' OR report @> '{"canEnable": true}'::jsonb)
    );
    CREATE UNIQUE INDEX ux_connection_catalog ON platform.data_connection (catalog)
        WHERE status <> 'deleted';
    """)
