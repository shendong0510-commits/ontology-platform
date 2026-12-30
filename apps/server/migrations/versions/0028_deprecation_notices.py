"""停用提醒只保留下一轮计划。自动带入的链接与作者手改的草稿分开核权。"""

from alembic import op

revision = "0028"
down_revision = "0027"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.change_draft ADD COLUMN automatic boolean NOT NULL DEFAULT false,
            ADD CHECK (NOT automatic OR NOT is_removal);
        CREATE INDEX ix_automatic_links ON platform.change_draft(content_id) WHERE automatic;
        CREATE INDEX ix_outbox_recipient ON platform.outbox(recipient,topic);
        CREATE TABLE platform.deprecation_notice (
            stable_id uuid PRIMARY KEY,
            domain_id uuid NOT NULL REFERENCES platform.domain,
            deadline date NOT NULL,
            next_round integer NOT NULL CHECK (next_round >= -1),
            next_on date NOT NULL
        );
        CREATE INDEX ix_deprecation_next ON platform.deprecation_notice(next_on,stable_id)
    """)
