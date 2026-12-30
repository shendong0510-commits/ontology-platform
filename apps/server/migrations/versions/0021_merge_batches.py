"""回退来源、整单合并批次和可复用的逐字段选择。"""

from alembic import op

revision = "0021"
down_revision = "0020"


def upgrade() -> None:
    """移除项保留原文指针供核权和派审，候选视图按标记排除它。"""
    op.execute("""
        ALTER TABLE platform.change_set
            ADD COLUMN rollback_of bigint REFERENCES platform.release_record(release);
        ALTER TABLE platform.change_draft
            ADD COLUMN is_removal boolean NOT NULL DEFAULT false;
        CREATE TABLE platform.merge_batch (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            change_id uuid NOT NULL REFERENCES platform.change_set,
            source_revision bigint NOT NULL CHECK (source_revision > 0),
            target_release bigint NOT NULL REFERENCES platform.def_release CHECK (target_release > 0),
            kind text NOT NULL CHECK (kind IN ('rebase','rollback')),
            status text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','completed','superseded')),
            revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE UNIQUE INDEX ix_merge_pending ON platform.merge_batch(change_id)
            WHERE status='pending';
        CREATE TABLE platform.merge_conflict (
            id uuid PRIMARY KEY DEFAULT uuidv7(),
            batch_id uuid NOT NULL REFERENCES platform.merge_batch,
            stable_id uuid NOT NULL,
            pointer text NOT NULL,
            base_id uuid,
            current_id uuid,
            draft_id uuid,
            decision jsonb,
            chosen_by uuid REFERENCES platform.member,
            UNIQUE (batch_id,stable_id,pointer),
            FOREIGN KEY (stable_id,base_id) REFERENCES platform.def_content(stable_id,id),
            FOREIGN KEY (stable_id,current_id) REFERENCES platform.def_content(stable_id,id),
            FOREIGN KEY (stable_id,draft_id) REFERENCES platform.def_content(stable_id,id),
            CHECK ((decision IS NULL)=(chosen_by IS NULL))
        );
        REVOKE DELETE ON platform.merge_batch, platform.merge_conflict FROM op_service
    """)
