"""消费应用、身份客户端与按稳定标识保存的开放范围。"""

from alembic import op

revision = "0018"
down_revision = "0017"


def upgrade() -> None:
    """客户端移除后保留撤销标记，重新登记时换编号并限制令牌的签发时间。"""
    op.execute("""
        CREATE TABLE platform.consumer_app (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            api_name text NOT NULL UNIQUE CHECK (lower(api_name)<>'self'),
            name text NOT NULL,
            description text NOT NULL DEFAULT '',
            owner_id uuid NOT NULL REFERENCES platform.member,
            status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
            run_url_template text,
            revision bigint NOT NULL DEFAULT 1,
            change_seq bigint NOT NULL DEFAULT 0,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE TABLE platform.consumer_client (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            issuer text NOT NULL,
            client_id text NOT NULL,
            app_id uuid NOT NULL REFERENCES platform.consumer_app,
            purpose text NOT NULL CHECK (purpose IN ('app_read','agent_read','submit')),
            registered_by uuid NOT NULL REFERENCES platform.member,
            registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            removed_at timestamptz,
            valid_after bigint,
            UNIQUE (issuer,client_id)
        );
        CREATE INDEX ix_consumer_client_app ON platform.consumer_client(app_id,id)
            WHERE removed_at IS NULL;
        CREATE TABLE platform.consumer_grant (
            app_id uuid NOT NULL REFERENCES platform.consumer_app,
            resource_id uuid NOT NULL,
            kind text NOT NULL CHECK (kind IN ('objectType','linkType','interface')),
            domain_id uuid NOT NULL REFERENCES platform.domain,
            operations text[] NOT NULL CHECK (cardinality(operations)>0),
            properties uuid[] NOT NULL,
            revision bigint NOT NULL,
            PRIMARY KEY(app_id,resource_id)
        );
        CREATE INDEX ix_consumer_resource ON platform.consumer_grant(resource_id);
        CREATE INDEX ix_consumer_properties ON platform.consumer_grant USING gin(properties);
        CREATE TABLE platform.consumer_change (
            app_id uuid NOT NULL REFERENCES platform.consumer_app,
            seq bigint NOT NULL,
            kind text NOT NULL CHECK (kind IN ('release','grants','status')),
            release bigint NOT NULL REFERENCES platform.def_release,
            summary jsonb NOT NULL,
            tools_changed boolean NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY(app_id,seq)
        );
        REVOKE DELETE ON platform.consumer_app,platform.consumer_client FROM op_service;
        REVOKE UPDATE ON platform.consumer_change FROM op_service
    """)
