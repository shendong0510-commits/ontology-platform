"""按成员和分组保存个人图视图，和团队布局使用独立修订。"""

from alembic import op

revision = "0032"
down_revision = "0031"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE platform.graph_view (
            member_id uuid NOT NULL REFERENCES platform.member(id) ON DELETE CASCADE,
            domain_id uuid REFERENCES platform.domain(id) ON DELETE CASCADE,
            id uuid NOT NULL,
            name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
            positions jsonb NOT NULL CHECK (jsonb_array_length(positions) BETWEEN 1 AND 2000),
            revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (member_id, id)
        )
    """)
