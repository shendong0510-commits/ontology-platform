"""允许应用按函数稳定编号登记调用授权。"""

from alembic import op

revision = "0019"
down_revision = "0018"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.consumer_grant
            DROP CONSTRAINT consumer_grant_kind_check,
            ADD CONSTRAINT consumer_grant_kind_check
                CHECK (kind IN ('objectType','linkType','interface','function'))
    """)
