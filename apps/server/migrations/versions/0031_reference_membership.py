"""引用者可读取模型，已有平台只在缺少普通分组时补一个空分组。"""

from alembic import op

revision = "0031"
down_revision = "0030"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.membership DROP CONSTRAINT membership_role_check,
            ADD CONSTRAINT membership_role_check CHECK (role IN ('reader','modeler','reference'));

        WITH created AS (
            INSERT INTO platform.domain(name,owner_id)
            SELECT CASE WHEN public_group.name='默认分组' THEN '工作分组' ELSE '默认分组' END, admin.id
            FROM platform.bootstrap_state b
            JOIN platform.domain public_group ON public_group.is_public
            JOIN LATERAL (
                SELECT id FROM platform.member WHERE status='active' AND is_admin
                ORDER BY (id=b.initialized_by) DESC, id LIMIT 1
            ) admin ON true
            WHERE b.initialized AND NOT EXISTS (SELECT FROM platform.domain WHERE NOT is_public)
            RETURNING id
        )
        UPDATE platform.authz_generation SET generation=generation+1 WHERE EXISTS (SELECT FROM created)
    """)
