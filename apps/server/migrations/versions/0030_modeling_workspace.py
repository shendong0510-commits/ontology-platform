"""分组色标随分组固定。每名作者在每个分组最多有一张自动续用的工作草稿。"""

from alembic import op

revision = "0030"
down_revision = "0029"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.domain ADD COLUMN color_slot bigint GENERATED ALWAYS AS IDENTITY;
        UPDATE platform.domain SET name='公共分组', revision=revision+1
            WHERE is_public AND name='公共域' AND revision=1;
        ALTER TABLE platform.change_set ADD COLUMN is_working boolean NOT NULL DEFAULT false;
        CREATE UNIQUE INDEX uq_working_draft ON platform.change_set(author_id, main_domain_id)
            WHERE is_working
    """)
