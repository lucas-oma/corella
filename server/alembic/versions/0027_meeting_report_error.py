"""meetings.report_error — why the last report run failed

Revision ID: 0027
Revises: 0026
Create Date: 2026-12-03

Set when report generation fails (LLM error such as no credits, bad JSON,
empty summary), cleared on the next successful run. Lets the meeting page
show the failure and offer Retry instead of polling a report that will
never arrive. Nullable; existing rows stay NULL.
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0027"
down_revision: str | None = "0026"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("meetings", sa.Column("report_error", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("meetings", "report_error")
