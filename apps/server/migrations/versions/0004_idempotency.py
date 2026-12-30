"""幂等记录只保存业务摘要和不可变结果引用。"""

from alembic import op

revision = "0004"
down_revision = "0003"


def upgrade() -> None:
    """没有消费应用的网页请求也由同一个唯一键保护。"""
    op.execute("""
        CREATE TABLE platform.idempotency (
            id uuid CONSTRAINT pk_idempotency PRIMARY KEY DEFAULT uuidv7(),
            actor uuid NOT NULL, application uuid, operation text NOT NULL, key text NOT NULL,
            digest text NOT NULL, ref jsonb, status integer, release bigint,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            CONSTRAINT uq_idempotency UNIQUE NULLS NOT DISTINCT(actor, application, operation, key)
        )
    """)
    op.execute("CREATE INDEX ix_idempotency_created_at ON platform.idempotency(created_at)")
