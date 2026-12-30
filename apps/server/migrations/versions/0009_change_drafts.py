"""保存改动单、作者和创建基线。定义正文及各项修订由本体模块管理。"""

from alembic import op

revision = "0009"
down_revision = "0008"


def upgrade() -> None:
    """同一作者可以并行开单，退出编辑或切换工作台都不会改写这些行。"""
    op.execute("""
        CREATE TABLE platform.change_set (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
            description text NOT NULL DEFAULT '',
            main_domain_id uuid NOT NULL REFERENCES platform.domain,
            item_domains uuid[] NOT NULL DEFAULT '{}',
            author_id uuid NOT NULL REFERENCES platform.member,
            status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'abandoned')),
            base_release bigint NOT NULL CHECK (base_release >= 0),
            revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
            created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
        );
        CREATE INDEX ix_change_set_author_recent
            ON platform.change_set (author_id, updated_at DESC, id DESC);
        CREATE INDEX ix_change_set_recent ON platform.change_set (updated_at DESC, id DESC);
        REVOKE DELETE ON platform.change_set FROM op_service
    """)
