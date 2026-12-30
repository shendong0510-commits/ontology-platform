"""域内显式角色，不把负责人和公共域默认读者当成角色。"""

from alembic import op

revision = "0006"
down_revision = "0005"


def upgrade() -> None:
    """删除重建仍从全表序列取新修订号。"""
    op.execute("""
        CREATE SEQUENCE platform.membership_revision;
        CREATE TABLE platform.membership (
            domain_id uuid NOT NULL REFERENCES platform.domain,
            member_id uuid NOT NULL REFERENCES platform.member,
            role text NOT NULL CHECK (role IN ('reader','modeler')),
            revision bigint NOT NULL DEFAULT nextval('platform.membership_revision'),
            PRIMARY KEY (domain_id,member_id)
        );
        ALTER SEQUENCE platform.membership_revision OWNED BY platform.membership.revision;
        GRANT USAGE ON SEQUENCE platform.membership_revision TO op_service;
        CREATE INDEX ix_membership_member ON platform.membership(member_id)
    """)
