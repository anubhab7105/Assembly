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

from alembic import context, op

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


def _is_offline_mode() -> bool:
    try:
        return bool(context.is_offline_mode())
    except NameError:
        # Direct unit-test invocation via MigrationContext/Operations without EnvironmentContext.
        return bool(op.get_context().as_sql)


def upgrade() -> None:
    if _is_offline_mode():
        for name in _NEW_COLUMNS:
            op.add_column("agent_runs", sa.Column(name, sa.String(), nullable=True))
        return
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table("agent_runs"):
        return
    existing = {col["name"] for col in inspector.get_columns("agent_runs")}
    for name in _NEW_COLUMNS:
        if name not in existing:
            op.add_column("agent_runs", sa.Column(name, sa.String(), nullable=True))


def _supports_native_drop_column() -> bool:
    """True when the bound dialect supports ALTER TABLE ... DROP COLUMN directly."""
    bind = op.get_bind()
    if bind.dialect.name != "sqlite":
        return True
    version_info = getattr(bind.dialect, "server_version_info", None)
    return isinstance(version_info, tuple) and version_info >= (3, 35, 0)


def downgrade() -> None:
    if _is_offline_mode():
        with op.batch_alter_table("agent_runs", recreate="never") as batch_op:
            for name in _NEW_COLUMNS:
                batch_op.drop_column(name)
        return
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if not inspector.has_table("agent_runs"):
        return
    existing = {col["name"] for col in inspector.get_columns("agent_runs")}
    present = [name for name in _NEW_COLUMNS if name in existing]
    if not present:
        return
    if _supports_native_drop_column():
        with op.batch_alter_table("agent_runs", recreate="never") as batch_op:
            for name in present:
                batch_op.drop_column(name)
        return
    fk_was_on = bind.dialect.name == "sqlite" and bool(
        bind.exec_driver_sql("PRAGMA foreign_keys").scalar()
    )
    raw = bind.connection.dbapi_connection if fk_was_on else None
    if fk_was_on:
        # Toggle outside SQLite's transaction at DBAPI level so both
        # engine.begin() and Alembic env.py transaction contexts work.
        if raw is not None and raw.in_transaction:
            raw.commit()
        bind.exec_driver_sql("PRAGMA foreign_keys=OFF")
    failed = False
    try:
        # pysqlite commits batch's CREATE TABLE before the copy starts, so an
        # earlier failed downgrade can leave this copy next to an intact
        # agent_runs (checked above) and block every retry.
        op.execute("DROP TABLE IF EXISTS _alembic_tmp_agent_runs")
        with op.batch_alter_table("agent_runs", recreate="auto") as batch_op:
            for name in present:
                batch_op.drop_column(name)
    except BaseException:
        failed = True
        if fk_was_on and raw is not None and raw.in_transaction:
            raw.rollback()
        raise
    finally:
        if fk_was_on:
            if not failed and raw is not None and raw.in_transaction:
                raw.commit()
            bind.exec_driver_sql("PRAGMA foreign_keys=ON")
