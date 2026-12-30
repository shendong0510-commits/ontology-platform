"""在定义区间保留行动条件版本，允许登记已发布行动的开放范围。"""

from alembic import op

revision = "0023"
down_revision = "0022"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.def_release_item ADD COLUMN action_versions jsonb;
        ALTER TABLE platform.consumer_grant
            DROP CONSTRAINT consumer_grant_kind_check,
            ADD CONSTRAINT consumer_grant_kind_check
                CHECK (kind IN ('objectType','linkType','interface','function','actionType'))
    """)
