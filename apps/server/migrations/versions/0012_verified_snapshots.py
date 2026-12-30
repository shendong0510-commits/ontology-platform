"""核验结论按用途和快照存储。读取点按观察顺序解析，不按任务完成时间推进。"""

from alembic import op

revision = "0012"
down_revision = "0011"


def upgrade() -> None:
    """保留不可用快照的证据。水位按设置修订隔离，未知时不写覆盖时间。"""
    op.execute("""
    ALTER TABLE platform.data_table
        ADD COLUMN watermark jsonb NOT NULL DEFAULT '{"kind":"none"}',
        ADD COLUMN stale_after_minutes integer NOT NULL DEFAULT 30 CHECK (stale_after_minutes>0),
        ADD COLUMN settings_revision bigint NOT NULL DEFAULT 1,
        ADD COLUMN highest_coverage timestamptz,
        ADD COLUMN highest_declared timestamptz,
        ADD COLUMN highest_snapshot bigint;
    ALTER TABLE platform.data_snapshot
        ADD COLUMN expired boolean NOT NULL DEFAULT false,
        ADD COLUMN covered_until timestamptz,
        ADD COLUMN declared_at timestamptz,
        ADD COLUMN coverage_reason text,
        ADD COLUMN coverage_revision bigint;

    CREATE TABLE platform.data_verification (
        table_id uuid NOT NULL,
        snapshot_id bigint NOT NULL,
        digest text NOT NULL,
        state text NOT NULL CHECK (state IN
            ('queued','verified','failed','skipped','unknown_schema','incomplete')),
        metadata_version text NOT NULL,
        reason text,
        evidence jsonb NOT NULL DEFAULT '{}',
        attempts integer NOT NULL DEFAULT 0,
        retry_at timestamptz,
        checked_at timestamptz,
        PRIMARY KEY(table_id,snapshot_id,digest),
        FOREIGN KEY(table_id,snapshot_id) REFERENCES platform.data_snapshot
    );
    CREATE INDEX ix_verification_usage ON platform.data_verification(table_id,digest,state);

    CREATE TABLE platform.data_job_request (
        job_id uuid NOT NULL REFERENCES platform.job ON DELETE CASCADE,
        actor uuid NOT NULL,
        domain_id uuid,
        PRIMARY KEY(job_id,actor)
    );
    """)
