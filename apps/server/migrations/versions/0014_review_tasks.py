"""冻结送审版并按资源和责任域记录每一项决定。"""

from alembic import op

revision = "0014"
down_revision = "0013"


def upgrade() -> None:
    """保留历版正文指针与审核依据。待审任务不绑定人，批准沿用只能指向同单同项同域。"""
    op.execute("""
        ALTER TABLE platform.change_set DROP CONSTRAINT change_set_status_check;
        ALTER TABLE platform.change_set ADD CHECK (
            status IN ('draft','in_review','approved','rejected','abandoned')
        );

        CREATE TABLE platform.change_submission (
            change_id uuid NOT NULL REFERENCES platform.change_set,
            version integer NOT NULL CHECK (version > 0),
            revision bigint NOT NULL CHECK (revision > 0),
            base_release bigint NOT NULL REFERENCES platform.def_release,
            run_id uuid NOT NULL REFERENCES platform.check_run,
            submitted_by uuid NOT NULL REFERENCES platform.member,
            submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            direct_reason text CHECK (length(btrim(direct_reason)) > 0),
            PRIMARY KEY (change_id,version),
            UNIQUE (change_id,revision)
        );
        CREATE TABLE platform.change_submission_item (
            change_id uuid NOT NULL,
            version integer NOT NULL,
            stable_id uuid NOT NULL,
            kind text NOT NULL,
            domain_id uuid NOT NULL REFERENCES platform.domain,
            content_id uuid,
            body_digest text,
            base_digest text,
            effective_digest text,
            dependencies uuid[] NOT NULL,
            read_domains uuid[] NOT NULL,
            automatic boolean NOT NULL,
            PRIMARY KEY (change_id,version,stable_id),
            FOREIGN KEY (change_id,version)
                REFERENCES platform.change_submission,
            FOREIGN KEY (stable_id,content_id)
                REFERENCES platform.def_content(stable_id,id),
            CHECK (domain_id=ANY(read_domains)),
            CHECK ((content_id IS NULL AND body_digest IS NULL AND base_digest IS NOT NULL
                       AND effective_digest IS NULL)
                OR (content_id IS NOT NULL AND body_digest IS NOT NULL
                       AND effective_digest IS NOT NULL)),
            CHECK (NOT automatic OR kind='linkType')
        );

        CREATE TABLE platform.approval_task (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            change_id uuid NOT NULL,
            version integer NOT NULL,
            stable_id uuid NOT NULL,
            domain_id uuid NOT NULL REFERENCES platform.domain,
            status text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','rejected','cancelled','reused')),
            decided_by uuid REFERENCES platform.member,
            decided_at timestamptz,
            comment text,
            reused_from uuid REFERENCES platform.approval_task,
            UNIQUE (change_id,version,stable_id,domain_id),
            FOREIGN KEY (change_id,version,stable_id)
                REFERENCES platform.change_submission_item,
            CHECK ((status IN ('pending','cancelled') AND decided_by IS NULL AND comment IS NULL)
                OR (status IN ('approved','rejected','reused') AND decided_by IS NOT NULL)),
            CHECK ((status='pending') = (decided_at IS NULL)),
            CHECK ((status='reused') = (reused_from IS NOT NULL)),
            CHECK (status<>'rejected' OR length(btrim(coalesce(comment,'')))>0)
        );
        CREATE INDEX ix_review_pending_domain ON platform.approval_task(domain_id,id)
            WHERE status='pending';
        CREATE INDEX ix_review_pending ON platform.approval_task(id)
            WHERE status='pending';
        CREATE FUNCTION platform.guard_approval_decision() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF OLD.status<>'pending' OR NEW.status NOT IN ('approved','rejected','cancelled') THEN
                RAISE EXCEPTION '只能处理待审任务，已记录的决定不能改写';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER keep_approval_decision BEFORE UPDATE ON platform.approval_task
            FOR EACH ROW EXECUTE FUNCTION platform.guard_approval_decision();
        REVOKE UPDATE, DELETE ON platform.change_submission, platform.change_submission_item
            FROM op_service;
        REVOKE UPDATE, DELETE ON platform.approval_task FROM op_service;
        GRANT UPDATE (status,decided_by,decided_at,comment) ON platform.approval_task
            TO op_service
    """)
