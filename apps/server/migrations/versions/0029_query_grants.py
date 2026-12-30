"""登记查询沿用调用授权和输入范围校验。"""

from alembic import op

revision = "0029"
down_revision = "0028"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.consumer_grant
            DROP CONSTRAINT consumer_grant_kind_check,
            ADD CONSTRAINT consumer_grant_kind_check
                CHECK (kind IN ('objectType','linkType','interface','function','query','actionType'))
    """)
