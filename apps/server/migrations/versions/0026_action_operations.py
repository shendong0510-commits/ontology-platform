"""按成员、应用和意图保留行动结果。传输重试只增加尝试，不改写首次效果。"""

from alembic import op

revision = "0026"
down_revision = "0025"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE platform.action_operation (
            id uuid PRIMARY KEY,
            actor uuid NOT NULL REFERENCES platform.member,
            application uuid,
            purpose text,
            source text NOT NULL CHECK (source IN ('browse','api','agent')),
            intent_id text NOT NULL,
            action_id uuid NOT NULL,
            release bigint NOT NULL REFERENCES platform.def_release,
            action_version bigint NOT NULL,
            condition_version bigint NOT NULL,
            main_type uuid NOT NULL,
            main_key text NOT NULL,
            main_plant text,
            target_key text NOT NULL,
            business_zone text,
            original jsonb NOT NULL,
            digest text NOT NULL,
            confirmation_id uuid NOT NULL UNIQUE,
            status text NOT NULL CHECK (status IN ('applied','invalid')),
            conditions jsonb NOT NULL,
            parameter_errors jsonb NOT NULL,
            run text,
            evidence uuid[] NOT NULL,
            receipt uuid NOT NULL,
            commit_seq bigint UNIQUE,
            applied_at timestamptz,
            notification_required boolean NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            CHECK ((status='applied')=(commit_seq IS NOT NULL)),
            CHECK ((status='applied')=(applied_at IS NOT NULL)),
            UNIQUE NULLS NOT DISTINCT (actor,application,intent_id)
        );
        CREATE INDEX ix_action_created ON platform.action_operation (created_at DESC, id);
        CREATE INDEX ix_action_type ON platform.action_operation (action_id, created_at DESC);
        CREATE INDEX ix_action_actor ON platform.action_operation (actor, created_at DESC);
        CREATE INDEX ix_action_main ON platform.action_operation (main_type, main_key);

        CREATE TABLE platform.action_attempt (
            operation_id uuid NOT NULL REFERENCES platform.action_operation,
            attempt_id text NOT NULL,
            request_id uuid NOT NULL,
            received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            replayed boolean NOT NULL,
            PRIMARY KEY (operation_id,attempt_id)
        );
        REVOKE UPDATE, DELETE ON platform.action_operation, platform.action_attempt FROM op_service
    """)
