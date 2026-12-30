"""平台成员、登录尝试、网页会话以及平台首次初始化所需的状态。"""

from alembic import op

revision = "0005"
down_revision = "0004"


def upgrade() -> None:
    """三张单行表预先建好，业务事务只允许锁定和更新。"""
    op.execute("ALTER TABLE audit.record ALTER COLUMN actor TYPE text USING actor::text")
    op.execute("""
        CREATE TABLE platform.member (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            status text NOT NULL CHECK (status IN ('pending','active','disabled')),
            is_admin boolean NOT NULL DEFAULT false,
            name text NOT NULL, email text,
            first_login timestamptz, last_login timestamptz,
            revision bigint NOT NULL DEFAULT 1
        );
        CREATE TABLE platform.identity (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            issuer text NOT NULL, subject text NOT NULL,
            member_id uuid NOT NULL REFERENCES platform.member ON DELETE CASCADE,
            source text NOT NULL CHECK (source IN ('login','admin','bootstrap','cli')),
            UNIQUE (issuer,subject), UNIQUE (id,member_id)
        );
        CREATE INDEX ix_identity_member ON platform.identity(member_id);
        CREATE TABLE platform.domain (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            name text NOT NULL, description text NOT NULL DEFAULT '',
            owner_id uuid NOT NULL REFERENCES platform.member,
            is_public boolean NOT NULL DEFAULT false,
            revision bigint NOT NULL DEFAULT 1
        );
        CREATE UNIQUE INDEX uq_public_domain ON platform.domain(is_public) WHERE is_public;
        CREATE TABLE platform.platform_settings (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            product_name text NOT NULL DEFAULT 'Ontology Platform',
            business_timezone text, agent_url text,
            revision bigint NOT NULL DEFAULT 1
        );
        CREATE TABLE platform.bootstrap_state (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            initialized boolean NOT NULL DEFAULT false,
            initialized_at timestamptz, initialized_by uuid REFERENCES platform.member
        );
        CREATE TABLE platform.authz_generation (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            generation bigint NOT NULL DEFAULT 0
        );
        CREATE TABLE platform.web_session (
            digest bytea PRIMARY KEY,
            member_id uuid NOT NULL, identity_id uuid NOT NULL, csrf_token text NOT NULL,
            created_at timestamptz NOT NULL, last_seen timestamptz NOT NULL,
            expires_at timestamptz NOT NULL,
            FOREIGN KEY (identity_id,member_id)
                REFERENCES platform.identity(id,member_id) ON DELETE CASCADE
        );
        CREATE INDEX ix_web_session_member ON platform.web_session(member_id);
        CREATE INDEX ix_web_session_last_seen ON platform.web_session(last_seen);
        CREATE TABLE platform.login_attempt (
            state text PRIMARY KEY, nonce text NOT NULL, verifier text NOT NULL,
            browser_digest bytea NOT NULL, return_url text NOT NULL, created_at timestamptz NOT NULL
        );
        CREATE INDEX ix_login_attempt_created ON platform.login_attempt(created_at)
    """)
    for table in ("platform_settings", "bootstrap_state", "authz_generation"):
        op.execute(f"INSERT INTO platform.{table} DEFAULT VALUES")
        op.execute(f"REVOKE INSERT, DELETE ON platform.{table} FROM op_service")
