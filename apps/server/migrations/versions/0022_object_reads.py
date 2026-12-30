"""固定读取清单，按首次读取月份保存回执和每页证据。"""

from alembic import op

revision = "0022"
down_revision = "0021"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE platform.read_manifest (
            id uuid PRIMARY KEY, opened_at timestamptz NOT NULL, actor uuid NOT NULL,
            application uuid, release bigint NOT NULL, generation bigint NOT NULL,
            commit_seq bigint NOT NULL CHECK (commit_seq >= 0), points jsonb NOT NULL
        );
        CREATE TABLE platform.receipt (
            id uuid NOT NULL, read_at timestamptz NOT NULL,
            actor uuid NOT NULL, application uuid, purpose text, source text NOT NULL,
            tool text NOT NULL, request jsonb NOT NULL, request_digest text NOT NULL,
            manifest uuid NOT NULL REFERENCES platform.read_manifest, release bigint NOT NULL,
            snapshots jsonb NOT NULL, definitions jsonb NOT NULL, row_scope jsonb NOT NULL,
            page_size int NOT NULL, total bigint, complete boolean NOT NULL,
            pages int NOT NULL, result_digest text NOT NULL, cutoff timestamptz,
            PRIMARY KEY (read_at,id)
        ) PARTITION BY RANGE (read_at);
        CREATE INDEX ix_receipt_id ON platform.receipt(id);
        CREATE INDEX ix_receipt_manifest ON platform.receipt(manifest);
        CREATE TABLE platform.receipt_page (
            receipt uuid NOT NULL, first_read timestamptz NOT NULL, page int NOT NULL,
            cursor_digest text, row_count int NOT NULL, digest text NOT NULL,
            read_at timestamptz NOT NULL, PRIMARY KEY (first_read,receipt,page),
            FOREIGN KEY (first_read,receipt) REFERENCES platform.receipt
        ) PARTITION BY RANGE (first_read);
        CREATE TABLE platform.usage_hit (
            resource uuid NOT NULL, use_kind text NOT NULL,
            actor uuid NOT NULL, application uuid, source text NOT NULL,
            dedup text NOT NULL, occurred_at timestamptz NOT NULL,
            PRIMARY KEY (dedup,resource)
        );
        CREATE INDEX ix_usage_hit_time ON platform.usage_hit(occurred_at);
        REVOKE UPDATE ON platform.read_manifest,platform.receipt_page,platform.receipt
            FROM op_service;
        GRANT UPDATE (complete,pages,result_digest) ON platform.receipt TO op_service
    """)
    op.execute("""
        CREATE FUNCTION platform.ensure_receipt_partitions() RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET timezone = 'UTC'
        AS $$
        DECLARE
            first_day date;
            parent_name text;
            part_name text;
        BEGIN
            PERFORM pg_advisory_xact_lock('platform.receipt'::regclass::oid::bigint);
            FOR i IN 0..2 LOOP
                first_day := date_trunc('month',clock_timestamp()) + make_interval(months => i);
                FOREACH parent_name IN ARRAY ARRAY['receipt','receipt_page'] LOOP
                    part_name := parent_name || '_' || to_char(first_day,'YYYYMM');
                    IF to_regclass('platform.' || part_name) IS NULL THEN
                        EXECUTE format(
                            'CREATE TABLE platform.%I PARTITION OF platform.%I
                             FOR VALUES FROM (%L) TO (%L)',
                            part_name, parent_name, first_day, first_day + interval '1 month');
                        EXECUTE format('REVOKE ALL ON platform.%I FROM op_service', part_name);
                    END IF;
                END LOOP;
            END LOOP;
        END $$
    """)
    op.execute("REVOKE ALL ON FUNCTION platform.ensure_receipt_partitions() FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION platform.ensure_receipt_partitions() TO op_service")
    op.execute("SELECT platform.ensure_receipt_partitions()")
