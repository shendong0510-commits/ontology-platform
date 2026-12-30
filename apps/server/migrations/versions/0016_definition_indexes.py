"""给当前发布维护按项、名称、引用和表用途的索引。历史版本继续按区间读取。"""

from alembic import op

revision = "0016"
down_revision = "0015"


def upgrade() -> None:
    """首个正式发布前建立索引。定义间的引用在整单生效后一次核对。"""
    op.execute("""
        CREATE TABLE platform.def_current (
            stable_id uuid PRIMARY KEY,
            parent_id uuid,
            domain_id uuid NOT NULL REFERENCES platform.domain,
            kind text NOT NULL,
            status text NOT NULL,
            visibility text NOT NULL,
            label text NOT NULL,
            name text NOT NULL,
            aliases text[] NOT NULL
        );
        CREATE INDEX ix_def_current_domain ON platform.def_current(domain_id,kind,label);
        CREATE TABLE platform.def_name (
            namespace text NOT NULL,
            api_name text NOT NULL CHECK (api_name=lower(api_name)),
            stable_id uuid NOT NULL,
            PRIMARY KEY (namespace,api_name)
        );
        CREATE INDEX ix_def_name_owner ON platform.def_name(stable_id);
        CREATE TABLE platform.def_ref (
            source_id uuid NOT NULL,
            target_id uuid NOT NULL,
            kind text NOT NULL,
            PRIMARY KEY(source_id,target_id,kind)
        );
        CREATE INDEX ix_def_ref_target ON platform.def_ref(target_id);
        CREATE TABLE platform.def_table_use (
            table_id uuid PRIMARY KEY,
            stable_id uuid NOT NULL,
            role text NOT NULL CHECK (role IN ('primary','extension','joinTable')),
            digest text NOT NULL
        );
        CREATE INDEX ix_def_table_use_owner ON platform.def_table_use(stable_id)
    """)
