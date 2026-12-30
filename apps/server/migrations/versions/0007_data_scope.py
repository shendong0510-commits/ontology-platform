"""按域授权厂，按显式角色或成员组放行敏感属性。"""

from alembic import op

revision = "0007"
down_revision = "0006"


def upgrade() -> None:
    """空集合没有写过时版本为零，替换为空也保留已产生的版本。"""
    op.execute("""
    CREATE TABLE platform.plant (
        id uuid PRIMARY KEY DEFAULT uuidv7(),
        key text NOT NULL UNIQUE, name text NOT NULL, revision bigint NOT NULL DEFAULT 1
    );
    CREATE TABLE platform.plant_grant_set (
        member_id uuid NOT NULL REFERENCES platform.member,
        domain_id uuid NOT NULL REFERENCES platform.domain,
        revision bigint NOT NULL, PRIMARY KEY (member_id,domain_id)
    );
    CREATE TABLE platform.plant_grant (
        member_id uuid NOT NULL, domain_id uuid NOT NULL,
        plant_id uuid NOT NULL REFERENCES platform.plant,
        PRIMARY KEY (member_id,domain_id,plant_id),
        FOREIGN KEY (member_id,domain_id) REFERENCES platform.plant_grant_set
    );
    CREATE TABLE platform.member_group (
        id uuid PRIMARY KEY DEFAULT uuidv7(), name text NOT NULL UNIQUE,
        revision bigint NOT NULL DEFAULT 1, members_revision bigint NOT NULL DEFAULT 0
    );
    CREATE TABLE platform.member_group_member (
        group_id uuid NOT NULL REFERENCES platform.member_group ON DELETE CASCADE,
        member_id uuid NOT NULL REFERENCES platform.member,
        PRIMARY KEY (group_id,member_id)
    );
    CREATE INDEX ix_groups_for_member ON platform.member_group_member(member_id);
    CREATE TABLE platform.sensitive_release_set (
        property_id uuid PRIMARY KEY, domain_id uuid NOT NULL REFERENCES platform.domain,
        revision bigint NOT NULL
    );
    CREATE TABLE platform.sensitive_release (
        property_id uuid NOT NULL REFERENCES platform.sensitive_release_set,
        role text CHECK (role IN ('reader','modeler')),
        group_id uuid REFERENCES platform.member_group ON DELETE CASCADE,
        CHECK (num_nonnulls(role,group_id)=1),
        UNIQUE NULLS NOT DISTINCT (property_id,role,group_id)
    );
    CREATE INDEX ix_release_by_group ON platform.sensitive_release(group_id)
    """)
