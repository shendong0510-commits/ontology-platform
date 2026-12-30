"""按 UTC 日合并定义使用次数，保留跨天去重所需的成员与应用。"""

from alembic import op

revision = "0024"
down_revision = "0023"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.usage_hit ADD COLUMN retries bigint NOT NULL DEFAULT 0;
        CREATE TABLE platform.usage_daily (
            resource uuid NOT NULL, day date NOT NULL, application uuid,
            use_kind text NOT NULL, source text NOT NULL,
            hits bigint NOT NULL, retries bigint NOT NULL,
            UNIQUE NULLS NOT DISTINCT (resource,day,application,use_kind,source)
        );
        CREATE TABLE platform.usage_daily_actor (
            resource uuid NOT NULL, day date NOT NULL, application uuid, actor uuid NOT NULL,
            UNIQUE NULLS NOT DISTINCT (resource,day,application,actor)
        );
        CREATE TABLE platform.usage_checkpoint (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            as_of timestamptz NOT NULL
        );
        CREATE INDEX ix_consumer_change_time ON platform.consumer_change(created_at)
    """)
