"""agent_run assignment and outcome columns

Revision ID: e7b2c4a91d05
Revises: c41a9e2f7b3d
Create Date: 2026-12-26

Add nullable assigned_model, assigned_provider, and attempt_outcome columns to
agent_runs so desktop execution history preserves the latest replacement
assignment and outcome separately from historical contribution attribution.
Idempotent with init_db()'s _ensure_agent_run_columns().
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e7b2c4a91d05"
down_revision: str | None = "c41a9e2f7b3d"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NEW_COLUMNS: tuple[str, ...] = (
    "assigned_model",
    "assigned_provider",
    "attempt_outcome",
)


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table("agent_runs"):
        return
    existing = {col["name"] for col in inspector.get_columns("agent_runs")}
    for name in _NEW_COLUMNS:
        if name not in existing:
            op.add_column("agent_runs", sa.Column(name, sa.String(), nullable=True))


def downgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table("agent_runs"):
        return
    existing = {col["name"] for col in inspector.get_columns("agent_runs")}
    present = [name for name in _NEW_COLUMNS if name in existing]
    if not present:
        return
    with op.batch_alter_table("agent_runs") as batch_op:
        for name in present:
            batch_op.drop_column(name)
