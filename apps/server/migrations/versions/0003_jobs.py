"""任务的每次领取独立计号。消息复用任务的重试和租约。"""

from alembic import op

revision = "0003"
down_revision = "0002"


def upgrade() -> None:
    """部分唯一索引控制在途任务，周期进度和投递记录分别去重。"""
    op.execute("""
        CREATE TABLE platform.job (
            id uuid CONSTRAINT pk_job PRIMARY KEY DEFAULT uuidv7(),
            kind text NOT NULL, dedup_key text NOT NULL, payload jsonb NOT NULL,
            state text NOT NULL DEFAULT 'queued' CONSTRAINT ck_job_state
                CHECK (state IN ('queued','running','succeeded','failed','manual','cancelled')),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            lease_until timestamptz, claim_id bigint NOT NULL DEFAULT 0,
            attempts integer NOT NULL DEFAULT 0,
            progress jsonb, result jsonb, error text,
            request_id uuid NOT NULL, trace_id text NOT NULL,
            CONSTRAINT ck_job_lease CHECK ((state = 'running') = (lease_until IS NOT NULL))
        )
    """)
    op.execute("""
        CREATE UNIQUE INDEX uq_job_active ON platform.job(kind, dedup_key)
            WHERE state IN ('queued','running')
    """)
    op.execute("CREATE INDEX ix_job_run ON platform.job(run_at) WHERE state='queued'")
    op.execute("CREATE INDEX ix_job_lease ON platform.job(lease_until) WHERE state='running'")
    op.execute("""
        CREATE TABLE platform.job_schedule (
            id uuid CONSTRAINT pk_job_schedule PRIMARY KEY DEFAULT uuidv7(),
            kind text NOT NULL, dedup_key text NOT NULL, last_due timestamptz,
            CONSTRAINT uq_job_schedule UNIQUE(kind, dedup_key)
        )
    """)
    op.execute("""
        CREATE TABLE platform.outbox (
            id uuid CONSTRAINT pk_outbox PRIMARY KEY DEFAULT uuidv7(),
            topic text NOT NULL, event text NOT NULL, recipient uuid NOT NULL,
            payload jsonb NOT NULL, delivered_at timestamptz, skipped_at timestamptz,
            CONSTRAINT uq_outbox_event UNIQUE(topic, event, recipient)
        )
    """)
