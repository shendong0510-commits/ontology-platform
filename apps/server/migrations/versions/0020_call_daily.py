"""按 UTC 日汇总每个应用的工具调用结果。"""

from alembic import op

revision = "0020"
down_revision = "0019"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE platform.call_daily (
            application uuid NOT NULL REFERENCES platform.consumer_app,
            day date NOT NULL,
            tool text NOT NULL,
            result text NOT NULL,
            calls bigint NOT NULL CHECK (calls > 0),
            PRIMARY KEY (application, day, tool, result)
        )
    """)
