"""发布记录和失败尝试只追加，已发布单据指向唯一生效版本。"""

from alembic import op

revision = "0017"
down_revision = "0016"


def upgrade() -> None:
    """发布时间取定义清单的时钟，审核人与意见由冻结送审版保留。"""
    op.execute("""
        CREATE TABLE platform.release_record (
            release bigint PRIMARY KEY REFERENCES platform.def_release CHECK (release>0),
            change_id uuid NOT NULL UNIQUE,
            version integer NOT NULL,
            published_by uuid NOT NULL REFERENCES platform.member,
            run_id uuid NOT NULL REFERENCES platform.check_run,
            changed_ids uuid[] NOT NULL,
            verification jsonb NOT NULL,
            FOREIGN KEY (change_id,version) REFERENCES platform.change_submission,
            UNIQUE (change_id,release)
        );
        ALTER TABLE platform.change_set DROP CONSTRAINT change_set_status_check;
        ALTER TABLE platform.change_set
            ADD COLUMN published_release bigint,
            ADD CHECK (status IN ('draft','in_review','approved','rejected','abandoned','published')),
            ADD CHECK ((status='published')=(published_release IS NOT NULL)),
            ADD FOREIGN KEY (id,published_release) REFERENCES platform.release_record(change_id,release);
        CREATE TABLE platform.publish_attempt (
            request_id uuid PRIMARY KEY,
            change_id uuid NOT NULL REFERENCES platform.change_set,
            actor_id uuid NOT NULL REFERENCES platform.member,
            step text NOT NULL,
            code text NOT NULL,
            retryable boolean NOT NULL,
            run_id uuid REFERENCES platform.check_run,
            attempted_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX ix_publish_attempt_change ON platform.publish_attempt(change_id,attempted_at DESC);
        REVOKE UPDATE, DELETE ON platform.release_record,platform.publish_attempt FROM op_service
    """)
