"""审计按 UTC 月份分区，维护入口只允许补齐固定的三个月。"""

from alembic import op

revision = "0002"
down_revision = "0001"


def upgrade() -> None:
    """记录与业务同事务写入，服务进程只有读、追加及补分区的权限。"""
    op.execute("""
        CREATE TABLE audit.record (
            occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            id uuid NOT NULL DEFAULT uuidv7(),
            actor uuid, effective_actor uuid, application uuid,
            operation text NOT NULL, object_ref text NOT NULL,
            before_digest text, after_digest text,
            decision text NOT NULL, reason text NOT NULL,
            request_id uuid NOT NULL, trace_id text NOT NULL,
            CONSTRAINT pk_record PRIMARY KEY (occurred_at, id)
        ) PARTITION BY RANGE (occurred_at)
    """)
    op.execute("CREATE INDEX ix_record_id ON audit.record (id)")
    op.execute("""
        CREATE FUNCTION audit.reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION '审计记录只允许追加';
        END $$
    """)
    op.execute("""
        CREATE TRIGGER immutable_record BEFORE UPDATE OR DELETE ON audit.record
        FOR EACH ROW EXECUTE FUNCTION audit.reject_change()
    """)
    op.execute("""
        CREATE FUNCTION audit.ensure_partitions() RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, pg_temp SET timezone = 'UTC'
        AS $$
        DECLARE
            start_month date := date_trunc('month', clock_timestamp())::date;
            first_day date;
            partition_name text;
        BEGIN
            PERFORM pg_advisory_xact_lock('audit.record'::regclass::oid::bigint);
            FOR i IN 0..2 LOOP
                first_day := start_month + make_interval(months => i);
                partition_name := 'record_' || to_char(first_day, 'YYYYMM');
                IF to_regclass('audit.' || partition_name) IS NULL THEN
                    EXECUTE format(
                        'CREATE TABLE audit.%I PARTITION OF audit.record FOR VALUES FROM (%L) TO (%L)',
                        partition_name, first_day, first_day + interval '1 month'
                    );
                END IF;
            END LOOP;
        END $$
    """)
    op.execute("REVOKE ALL ON FUNCTION audit.ensure_partitions() FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION audit.ensure_partitions() TO op_service")
    op.execute("SELECT audit.ensure_partitions()")
