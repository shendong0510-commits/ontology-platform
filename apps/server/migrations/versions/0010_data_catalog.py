"""目录、不可变结构、快照谱系和选表统计，只保存元数据与计数。"""

from alembic import op

revision = "0010"
down_revision = "0009"


def upgrade() -> None:
    """已替换的表保留独立编号。观察序号与快照号分开，回滚允许重复观察。"""
    op.execute("""
    ALTER TABLE platform.data_connection
        ADD COLUMN synced_at timestamptz,
        ADD COLUMN sync_error text,
        ADD COLUMN discovered_namespaces text[] NOT NULL DEFAULT '{}';

    CREATE TABLE platform.data_table (
        id uuid PRIMARY KEY DEFAULT uuidv7(),
        connection_id uuid NOT NULL REFERENCES platform.data_connection,
        namespace text NOT NULL,
        name text NOT NULL,
        table_uuid uuid,
        status text NOT NULL CHECK (status IN ('listed','replaced','missing')),
        identity_state text NOT NULL CHECK (identity_state IN ('confirmed','pending')),
        confirmed_seq bigint NOT NULL DEFAULT 0,
        confirmation jsonb,
        previous_id uuid REFERENCES platform.data_table,
        schema_id text NOT NULL,
        schema_source text NOT NULL CHECK (schema_source IN ('doris','metadata')),
        metadata_version text NOT NULL,
        format_version integer,
        partitions text[] NOT NULL,
        source_timezone text,
        main_snapshot bigint,
        estimated_rows bigint,
        changes jsonb NOT NULL DEFAULT '[]',
        warning text,
        revision bigint NOT NULL DEFAULT 1,
        synced_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE UNIQUE INDEX ux_data_table_location ON platform.data_table(connection_id, namespace, name)
        WHERE status <> 'replaced';
    CREATE UNIQUE INDEX ux_data_table_uuid ON platform.data_table(table_uuid);
    CREATE INDEX ix_data_table_page ON platform.data_table(namespace, name, id);

    CREATE TABLE platform.data_schema (
        table_id uuid NOT NULL REFERENCES platform.data_table,
        schema_id text NOT NULL,
        columns jsonb NOT NULL,
        source text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(table_id, schema_id)
    );
    CREATE TABLE platform.data_snapshot (
        table_id uuid NOT NULL REFERENCES platform.data_table,
        snapshot_id bigint NOT NULL,
        parent_id bigint,
        committed_at timestamptz NOT NULL,
        operation text NOT NULL,
        estimated_rows bigint,
        schema_id text,
        PRIMARY KEY(table_id, snapshot_id),
        FOREIGN KEY(table_id, schema_id) REFERENCES platform.data_schema
    );
    CREATE TABLE platform.data_main_change (
        table_id uuid NOT NULL,
        seq bigint NOT NULL,
        snapshot_id bigint NOT NULL,
        observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(table_id, seq),
        FOREIGN KEY(table_id, snapshot_id) REFERENCES platform.data_snapshot
    );
    CREATE TABLE platform.data_scan_result (
        table_id uuid NOT NULL,
        snapshot_id bigint NOT NULL,
        digest text NOT NULL,
        result jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(table_id, snapshot_id, digest),
        FOREIGN KEY(table_id, snapshot_id) REFERENCES platform.data_snapshot
    );
    """)
