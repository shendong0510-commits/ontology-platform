"""同一事件对每个收件人只入箱一次。读状态与原始业务记录分开保存。"""

from alembic import op

revision = "0027"
down_revision = "0026"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE platform.inbox_message (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            topic text NOT NULL,
            event text NOT NULL,
            recipient uuid NOT NULL REFERENCES platform.member,
            body text NOT NULL,
            link text NOT NULL,
            delivered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            read_at timestamptz,
            UNIQUE (topic,event,recipient)
        );
        CREATE INDEX ix_inbox_recipient ON platform.inbox_message
            (recipient,delivered_at DESC,id DESC);
        CREATE INDEX ix_inbox_unread ON platform.inbox_message (recipient) WHERE read_at IS NULL;
        REVOKE UPDATE, DELETE ON platform.inbox_message FROM op_service;
        GRANT UPDATE (read_at) ON platform.inbox_message TO op_service;
        CREATE INDEX ix_job_manual ON platform.job (kind,dedup_key) WHERE state='manual'
    """)
