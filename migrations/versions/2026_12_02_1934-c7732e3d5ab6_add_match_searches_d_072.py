"""add match searches: finished searches for matching analytics (D-072)

Revision ID: c7732e3d5ab6
Revises: 1fcdd430a432
Create Date: 2026-12-02 19:34:02.393463+00:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c7732e3d5ab6"
down_revision: str | Sequence[str] | None = "1fcdd430a432"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "match_searches",
        sa.Column("id", sa.BigInteger(), sa.Identity(always=False), nullable=False),
        sa.Column("paid", sa.Boolean(), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("outcome", sa.String(length=16), nullable=False),
        sa.CheckConstraint(
            "outcome IN ('matched', 'timed_out', 'cancelled', 'ended')",
            name=op.f("ck_match_searches_outcome"),
        ),
        sa.CheckConstraint("ended_at >= started_at", name=op.f("ck_match_searches_order")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_match_searches")),
    )
    op.create_index("ix_match_searches_ended_at", "match_searches", ["ended_at"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_match_searches_ended_at", table_name="match_searches")
    op.drop_table("match_searches")
