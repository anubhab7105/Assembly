"""agent_runs assignment/outcome migration: upgrade/downgrade on throwaway SQLite.

Runs the real revision upgrade()/downgrade() functions (no network, no
repo database) and asserts revision chaining, column creation, idempotency,
and downgrade cleanup.
"""

import importlib.util
import io
from pathlib import Path
from types import ModuleType
from typing import Any

from sqlalchemy import Connection, create_engine, inspect, text

from src.database.base import _ensure_agent_run_columns

PROJECT_ROOT = Path(__file__).resolve().parent.parent
VERSIONS = PROJECT_ROOT / "alembic" / "versions"


def _load_revision(alias: str, filename: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(alias, VERSIONS / filename)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SCOPE = _load_revision("scope_rev", "c41a9e2f7b3d_quota_model_scope.py")
AGENT_RUN_REV = _load_revision(
    "agent_run_rev", "e7b2c4a91d05_agent_run_assignment_columns.py"
)


def _run(direction: str, conn: Connection) -> None:
    """Run one revision function with the op proxy bound to conn."""
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    ctx = MigrationContext.configure(conn)
    with Operations.context(ctx):
        if direction == "up":
            AGENT_RUN_REV.upgrade()
        else:
            AGENT_RUN_REV.downgrade()


def _agent_run_columns(conn: Connection) -> dict[str, Any]:
    return {col["name"]: col for col in inspect(conn).get_columns("agent_runs")}


def test_revision_chain() -> None:
    assert AGENT_RUN_REV.down_revision == SCOPE.revision == "c41a9e2f7b3d"
    assert AGENT_RUN_REV.revision != SCOPE.revision


def test_upgrade_adds_columns_and_is_idempotent(tmp_path: Path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path}/mig.db")
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE agent_runs ("
                "id VARCHAR NOT NULL PRIMARY KEY, "
                "execution_id VARCHAR NOT NULL, "
                "agent_type VARCHAR NOT NULL, "
                "role_description VARCHAR, "
                "model VARCHAR NOT NULL, "
                "provider VARCHAR NOT NULL, "
                "input_tokens INTEGER, "
                "output_tokens INTEGER, "
                "status VARCHAR, "
                "confidence FLOAT, "
                "started_at DATETIME, "
                "completed_at DATETIME)"
            )
        )
        conn.execute(
            text(
                "INSERT INTO agent_runs "
                "(id, execution_id, agent_type, role_description, model, provider, status) "
                "VALUES ('r1', 'e1', 'solver', 's1', 'm1', 'p1', 'completed')"
            )
        )
        _run("up", conn)
        cols = _agent_run_columns(conn)
        for name in ("assigned_model", "assigned_provider", "attempt_outcome"):
            assert name in cols
            assert cols[name]["nullable"] is True
        row = (
            conn.execute(text("SELECT * FROM agent_runs WHERE id = 'r1'"))
            .mappings()
            .one()
        )
        assert (row["model"], row["provider"], row["status"]) == (
            "m1",
            "p1",
            "completed",
        )
        assert (
            row["assigned_model"],
            row["assigned_provider"],
            row["attempt_outcome"],
        ) == (None, None, None)

        # Idempotent on repeat run.
        _run("up", conn)
        row_after = (
            conn.execute(text("SELECT * FROM agent_runs WHERE id = 'r1'"))
            .mappings()
            .one()
        )
        assert (row_after["model"], row_after["provider"], row_after["status"]) == (
            "m1",
            "p1",
            "completed",
        )
    engine.dispose()

    # Idempotent when _ensure_agent_run_columns() already added the columns.
    pre_engine = create_engine(f"sqlite:///{tmp_path}/pre.db")
    with pre_engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE agent_runs ("
                "id VARCHAR NOT NULL PRIMARY KEY, "
                "execution_id VARCHAR NOT NULL, "
                "agent_type VARCHAR NOT NULL, "
                "model VARCHAR NOT NULL, "
                "provider VARCHAR NOT NULL)"
            )
        )
    _ensure_agent_run_columns(pre_engine)
    with pre_engine.begin() as conn:
        _run("up", conn)
        cols = _agent_run_columns(conn)
        assert {"assigned_model", "assigned_provider", "attempt_outcome"}.issubset(cols)
    pre_engine.dispose()


def test_downgrade_drops_columns_and_is_idempotent(tmp_path: Path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path}/mig_down.db")
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE agent_runs ("
                "id VARCHAR NOT NULL PRIMARY KEY, "
                "execution_id VARCHAR NOT NULL, "
                "agent_type VARCHAR NOT NULL, "
                "role_description VARCHAR, "
                "model VARCHAR NOT NULL, "
                "provider VARCHAR NOT NULL, "
                "assigned_model VARCHAR, "
                "assigned_provider VARCHAR, "
                "attempt_outcome VARCHAR, "
                "input_tokens INTEGER, "
                "output_tokens INTEGER, "
                "status VARCHAR, "
                "confidence FLOAT, "
                "started_at DATETIME, "
                "completed_at DATETIME)"
            )
        )
        conn.execute(
            text(
                "INSERT INTO agent_runs "
                "(id, execution_id, agent_type, model, provider, "
                "assigned_model, assigned_provider, attempt_outcome, status) "
                "VALUES ('r1', 'e1', 'critic', 'm1', 'p1', 'm2', 'p2', 'failed', 'completed_historical')"
            )
        )
        _run("down", conn)
        cols = _agent_run_columns(conn)
        for name in ("assigned_model", "assigned_provider", "attempt_outcome"):
            assert name not in cols
        row = (
            conn.execute(text("SELECT * FROM agent_runs WHERE id = 'r1'"))
            .mappings()
            .one()
        )
        assert (row["model"], row["provider"], row["status"]) == (
            "m1",
            "p1",
            "completed_historical",
        )

        # Idempotent on repeat downgrade.
        _run("down", conn)
        cols_after = _agent_run_columns(conn)
        for name in ("assigned_model", "assigned_provider", "attempt_outcome"):
            assert name not in cols_after
    engine.dispose()


def test_offline_sql_generation() -> None:
    """Offline --sql mode emits ADD/DROP COLUMN statements without reflection."""
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    buf = io.StringIO()
    ctx = MigrationContext.configure(
        dialect_name="sqlite",
        opts={
            "as_sql": True,
            "output_buffer": buf,
            "literal_binds": True,
            "render_as_batch": True,
        },
    )
    with Operations.context(ctx):
        AGENT_RUN_REV.upgrade()
        AGENT_RUN_REV.downgrade()
    sql = buf.getvalue()
    for name in ("assigned_model", "assigned_provider", "attempt_outcome"):
        assert f"ADD COLUMN {name}" in sql
        assert f"DROP COLUMN {name}" in sql
