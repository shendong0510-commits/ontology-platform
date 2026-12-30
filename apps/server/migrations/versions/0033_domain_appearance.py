"""分组外观、可见对象计数与空分组的删除保护。"""

from alembic import op

revision = "0033"
down_revision = "0032"


def upgrade() -> None:
    op.execute("""
        ALTER TABLE platform.domain
            ADD COLUMN color_hue smallint CHECK (color_hue BETWEEN 0 AND 359),
            ADD COLUMN icon text CHECK (icon IN (
                'folder','layers','box','truck','factory','store',
                'users','chart','globe','briefcase','tag','network'
            ));

        CREATE VIEW platform.domain_object AS
            SELECT domain_id,stable_id,true AS published
            FROM platform.def_current WHERE kind='objectType'
            UNION ALL
            SELECT c.domain_id,c.stable_id,false
            FROM platform.change_draft d JOIN platform.def_content c ON c.id=d.content_id
            WHERE d.is_open AND NOT d.is_removal AND c.kind='objectType';

        ALTER TABLE platform.graph_view DROP CONSTRAINT graph_view_domain_id_fkey,
            ADD FOREIGN KEY (domain_id) REFERENCES platform.domain;

        -- 服务账号无权删除改动单。只有删除分组时，才能一并清理未使用的自动草稿。
        -- 使用过的单据、检查记录、个人视图和非空布局仍受外键保护。
        CREATE FUNCTION platform.cleanup_empty_domain() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
            DELETE FROM platform.change_set c
            WHERE c.main_domain_id=OLD.id AND c.is_working AND c.status='draft'
                AND cardinality(c.item_domains)=0
                AND NOT EXISTS (SELECT FROM platform.change_draft d WHERE d.change_id=c.id);
            DELETE FROM platform.graph_layout WHERE domain_id=OLD.id AND positions='{}'::jsonb;
            DELETE FROM platform.plant_grant_set s WHERE s.domain_id=OLD.id AND NOT EXISTS (
                SELECT FROM platform.plant_grant g
                WHERE g.domain_id=s.domain_id AND g.member_id=s.member_id
            );
            RETURN OLD;
        END $$;
        REVOKE ALL ON FUNCTION platform.cleanup_empty_domain() FROM PUBLIC;
        CREATE TRIGGER cleanup_empty_domain BEFORE DELETE ON platform.domain
            FOR EACH ROW WHEN (NOT OLD.is_public)
            EXECUTE FUNCTION platform.cleanup_empty_domain()
    """)
