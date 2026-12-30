"""每个业务域的全图和各主标签各自保留一版布局。"""

from alembic import op

revision = "0015"
down_revision = "0014"


def upgrade() -> None:
    """布局独立于改动单和发布，卡片移动只改坐标和布局修订。"""
    op.execute("""
        CREATE TABLE platform.graph_layout (
            domain_id uuid NOT NULL REFERENCES platform.domain,
            label_key text NOT NULL,
            revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
            positions jsonb NOT NULL CHECK (jsonb_typeof(positions) = 'object'),
            updated_by uuid NOT NULL REFERENCES platform.member,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (domain_id, label_key)
        )
    """)
