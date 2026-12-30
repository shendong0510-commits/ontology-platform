"""检查输入和命中记录按运行号留存。晚完成的检查不能覆盖较新的修订。"""

from alembic import op

revision = "0013"
down_revision = "0012"


def upgrade() -> None:
    """草稿、不同改动单与正式发布各自跟踪问题。重查保留原运行的引用。"""
    op.execute("""
        CREATE TABLE platform.check_run (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
            change_id uuid REFERENCES platform.change_set,
            revision bigint CHECK (revision > 0),
            release bigint NOT NULL REFERENCES platform.def_release,
            stage text NOT NULL CHECK (stage IN ('draft','submit','publish','published')),
            source_run uuid REFERENCES platform.check_run,
            manifest jsonb NOT NULL,
            fingerprint text NOT NULL,
            job_id uuid,
            state text NOT NULL DEFAULT 'queued'
                CHECK (state IN ('queued','running','complete','failed','timeout')),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            finished_at timestamptz,
            CHECK ((change_id IS NULL) = (revision IS NULL)),
            CHECK ((change_id IS NULL) = (stage = 'published')),
            CHECK ((finished_at IS NULL) = (state IN ('queued','running')))
        );
        CREATE INDEX ix_check_run_change ON platform.check_run
            (change_id, revision DESC, ordinal DESC) WHERE change_id IS NOT NULL;
        CREATE INDEX ix_check_run_release ON platform.check_run
            (release DESC, ordinal DESC) WHERE change_id IS NULL;
        CREATE TABLE platform.finding (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            change_id uuid REFERENCES platform.change_set,
            rule text NOT NULL,
            version text NOT NULL,
            definition_id uuid NOT NULL,
            stable_id uuid NOT NULL,
            pointer text NOT NULL,
            severity text NOT NULL CHECK (severity IN ('blocking','warning')),
            evidence_digest text NOT NULL,
            first_seen timestamptz NOT NULL,
            last_seen timestamptz NOT NULL,
            resolved_at timestamptz,
            UNIQUE NULLS NOT DISTINCT
                (change_id, rule, stable_id, pointer, evidence_digest)
        );
        CREATE INDEX ix_finding_open ON platform.finding (change_id, definition_id)
            WHERE resolved_at IS NULL;
        CREATE TABLE platform.check_run_finding (
            run_id uuid NOT NULL REFERENCES platform.check_run,
            finding_id uuid NOT NULL REFERENCES platform.finding,
            evidence jsonb NOT NULL,
            PRIMARY KEY (run_id, finding_id)
        );
        CREATE INDEX ix_finding_history ON platform.check_run_finding(finding_id);
        CREATE TABLE platform.finding_snooze (
            finding_id uuid PRIMARY KEY REFERENCES platform.finding,
            actor_id uuid NOT NULL REFERENCES platform.member,
            reason text NOT NULL CHECK (length(btrim(reason)) > 0),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            until_at timestamptz NOT NULL CHECK (until_at > created_at)
        );
        REVOKE UPDATE, DELETE ON platform.check_run_finding FROM op_service;
        REVOKE UPDATE, DELETE ON platform.check_run, platform.finding FROM op_service;
        GRANT UPDATE (state, job_id, finished_at) ON platform.check_run TO op_service;
        GRANT UPDATE (first_seen, last_seen, resolved_at) ON platform.finding TO op_service;
    """)
