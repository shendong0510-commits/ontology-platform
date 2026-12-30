"""定义正文只追加，草稿指针和发布区间分别决定每次读取的版本。"""

from alembic import op

revision = "0011"
down_revision = "0010"


def upgrade() -> None:
    """发布 0 是空本体。草稿和历史都以稳定标识关联同一份不可变正文。"""
    op.execute("""
        CREATE TABLE platform.def_content (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            stable_id uuid NOT NULL,
            domain_id uuid NOT NULL REFERENCES platform.domain,
            kind text NOT NULL,
            body jsonb NOT NULL,
            digest text NOT NULL,
            schema_version integer NOT NULL CHECK (schema_version > 0),
            saved_by uuid NOT NULL REFERENCES platform.member,
            saved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
            UNIQUE (stable_id, id),
            CHECK (body @> jsonb_build_object(
                'stableId', stable_id, 'domainId', domain_id, 'kind', kind))
        );
        CREATE FUNCTION platform.reject_definition_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION '定义内容和发布记录只允许追加';
        END $$;
        CREATE TRIGGER immutable_content BEFORE UPDATE OR DELETE ON platform.def_content
            FOR EACH ROW EXECUTE FUNCTION platform.reject_definition_change();

        CREATE TABLE platform.def_release (
            release bigint PRIMARY KEY CHECK (release >= 0),
            released_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        INSERT INTO platform.def_release (release) VALUES (0);
        CREATE TRIGGER immutable_release BEFORE UPDATE OR DELETE ON platform.def_release
            FOR EACH ROW EXECUTE FUNCTION platform.reject_definition_change();
        CREATE TABLE platform.def_head (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            release bigint NOT NULL REFERENCES platform.def_release
        );
        INSERT INTO platform.def_head (release) VALUES (0);

        CREATE TABLE platform.def_release_item (
            stable_id uuid NOT NULL,
            parent_id uuid,
            content_id uuid NOT NULL REFERENCES platform.def_content,
            effective_digest text NOT NULL,
            start_release bigint NOT NULL REFERENCES platform.def_release,
            end_release bigint REFERENCES platform.def_release,
            PRIMARY KEY (stable_id, start_release),
            CHECK (end_release > start_release)
        );
        CREATE UNIQUE INDEX ix_def_release_item_current
            ON platform.def_release_item (stable_id) WHERE end_release IS NULL;

        CREATE TABLE platform.change_draft (
            change_id uuid NOT NULL REFERENCES platform.change_set,
            stable_id uuid NOT NULL,
            content_id uuid NOT NULL,
            revision bigint NOT NULL CHECK (revision > 0),
            base_release bigint NOT NULL CHECK (base_release >= 0),
            is_open boolean NOT NULL DEFAULT true,
            PRIMARY KEY (change_id, stable_id),
            FOREIGN KEY (stable_id, content_id) REFERENCES platform.def_content (stable_id, id)
        );
        CREATE INDEX ix_change_draft_open_item
            ON platform.change_draft (stable_id, change_id) WHERE is_open;
        REVOKE UPDATE, DELETE ON platform.def_content, platform.def_release FROM op_service;
        REVOKE DELETE ON platform.def_head, platform.def_release_item FROM op_service
    """)
