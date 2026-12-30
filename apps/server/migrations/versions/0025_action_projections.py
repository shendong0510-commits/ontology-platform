"""保留行动提交顺序和属性历史，为湖表联查提供最小只读投影。"""

from alembic import op

revision = "0025"
down_revision = "0024"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE action_data.commit_counter (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            commit_seq bigint NOT NULL CHECK (commit_seq >= 0)
        );
        INSERT INTO action_data.commit_counter (commit_seq) VALUES (0);

        CREATE TABLE action_data.created_object (
            object_type uuid NOT NULL,
            object_key text NOT NULL,
            plant_key text,
            commit_seq bigint NOT NULL CHECK (commit_seq > 0),
            operation_id uuid NOT NULL,
            PRIMARY KEY (object_type, object_key)
        );

        CREATE TABLE action_data.property_edit (
            object_type uuid NOT NULL,
            property_id uuid NOT NULL,
            object_key text NOT NULL,
            value_text text,
            release bigint NOT NULL REFERENCES platform.def_release,
            commit_seq bigint NOT NULL CHECK (commit_seq > 0),
            operation_id uuid NOT NULL
        );
        CREATE UNIQUE INDEX ix_property_edit_history
            ON action_data.property_edit (object_type, property_id, object_key, commit_seq DESC);
        CREATE INDEX ix_property_edit_target
            ON action_data.property_edit (object_type, object_key, commit_seq DESC);

        REVOKE UPDATE, DELETE ON action_data.created_object, action_data.property_edit FROM op_service;
        REVOKE INSERT, UPDATE, DELETE ON action_data.commit_counter FROM op_service;
        GRANT UPDATE (commit_seq) ON action_data.commit_counter TO op_service;

        CREATE VIEW action_data.created_object_v AS
            SELECT object_type::text AS type_id, object_key, plant_key, commit_seq
            FROM action_data.created_object;
        CREATE VIEW action_data.property_edit_v AS
            SELECT object_type::text AS type_id, object_key, property_id::text AS property_id,
                   value_text, commit_seq
            FROM action_data.property_edit;
        REVOKE ALL ON action_data.created_object_v, action_data.property_edit_v FROM op_service;
        GRANT SELECT ON action_data.created_object_v, action_data.property_edit_v TO op_doris
    """)
