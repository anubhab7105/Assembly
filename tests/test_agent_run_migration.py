"""agent_runs assignment/outcome migration: upgrade/downgrade on throwaway SQLite.

Runs the real revision upgrade()/downgrade() functions (no network, no
repo database) and asserts revision chaining, column creation, idempotency,
and downgrade cleanup.
"""

import importlib.util
import io
import sqlite3
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from sqlalchemy import Connection, create_engine, inspect, text
from sqlalchemy.orm import Session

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


def test_downgrade_preserves_foreign_key_children_with_pragma_fk_on(
    tmp_path: Path,
) -> None:
    """Downgrade must succeed on SQLite with PRAGMA foreign_keys=ON and agent_messages rows."""
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import event

    base_rev = _load_revision("base_rev_fk", "db244319c60b_baseline.py")
    engine = create_engine(f"sqlite:///{tmp_path}/fk_down.db")

    @event.listens_for(engine, "connect")
    def _enable_fk(dbapi_conn: Any, _record: Any) -> None:
        dbapi_conn.execute("PRAGMA foreign_keys=ON")

    with engine.begin() as conn:
        ctx = MigrationContext.configure(conn)
        with Operations.context(ctx):
            base_rev.upgrade()
            SCOPE.upgrade()
            AGENT_RUN_REV.upgrade()
        conn.execute(
            text(
                "INSERT INTO users (id, email, name, hashed_password) "
                "VALUES ('u1', 'u@example.com', 'User', 'hash')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO conversations (id, user_id, title) "
                "VALUES ('c1', 'u1', 'Title')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO executions (id, user_id, conversation_id, question, "
                "time_budget_minutes, status) VALUES ('e1', 'u1', 'c1', 'Q?', 5, 'completed')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO agent_runs (id, execution_id, agent_type, model, provider, "
                "assigned_model, assigned_provider, attempt_outcome, status) "
                "VALUES ('r1', 'e1', 'solver', 'm1', 'p1', 'm2', 'p2', 'failed', 'completed_historical')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO agent_messages (id, agent_run_id, round_number, "
                "message_type, content) VALUES ('msg1', 'r1', 0, 'solution', 'hi')"
            )
        )

    with engine.begin() as conn:
        ctx = MigrationContext.configure(conn)
        with Operations.context(ctx):
            AGENT_RUN_REV.downgrade()
        cols = _agent_run_columns(conn)
        for name in ("assigned_model", "assigned_provider", "attempt_outcome"):
            assert name not in cols
        fk_violations = conn.execute(text("PRAGMA foreign_key_check")).fetchall()
        assert fk_violations == []
        msg = conn.execute(
            text("SELECT id, agent_run_id FROM agent_messages WHERE id = 'msg1'")
        ).one()
        assert tuple(msg) == ("msg1", "r1")
    engine.dispose()


def test_downgrade_preserves_foreign_key_children_on_legacy_sqlite_recreate(
    tmp_path: Path,
) -> None:
    """Forced pre-3.35 batch recreation must preserve child rows with PRAGMA foreign_keys=ON."""
    from unittest.mock import patch

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import event

    base_rev = _load_revision("base_rev_fk_legacy", "db244319c60b_baseline.py")

    for mode in ("engine_begin", "alembic_env"):
        engine = create_engine(f"sqlite:///{tmp_path}/fk_legacy_{mode}.db")

        @event.listens_for(engine, "connect")
        def _enable_fk(dbapi_conn: Any, _record: Any) -> None:
            dbapi_conn.execute("PRAGMA foreign_keys=ON")

        with engine.begin() as conn:
            ctx = MigrationContext.configure(conn)
            with Operations.context(ctx):
                base_rev.upgrade()
                SCOPE.upgrade()
                AGENT_RUN_REV.upgrade()
            conn.execute(
                text(
                    "INSERT INTO users (id, email, name, hashed_password) "
                    "VALUES ('u1', 'u@example.com', 'User', 'hash')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO conversations (id, user_id, title) "
                    "VALUES ('c1', 'u1', 'Title')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO executions (id, user_id, conversation_id, question, "
                    "time_budget_minutes, status) VALUES ('e1', 'u1', 'c1', 'Q?', 5, 'completed')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO agent_runs (id, execution_id, agent_type, model, provider, "
                    "assigned_model, assigned_provider, attempt_outcome, status) "
                    "VALUES ('r1', 'e1', 'solver', 'm1', 'p1', 'm2', 'p2', 'failed', 'completed_historical')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO agent_messages (id, agent_run_id, round_number, "
                    "message_type, content) VALUES ('msg1', 'r1', 0, 'solution', 'hi')"
                )
            )

        with patch.object(
            AGENT_RUN_REV, "_supports_native_drop_column", return_value=False
        ):
            if mode == "engine_begin":
                with engine.begin() as conn:
                    ctx = MigrationContext.configure(conn)
                    with Operations.context(ctx):
                        AGENT_RUN_REV.downgrade()
                    assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
            else:
                with engine.connect() as conn:
                    ctx = MigrationContext.configure(conn)
                    with ctx.begin_transaction():
                        with Operations.context(ctx):
                            AGENT_RUN_REV.downgrade()
                    assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1

        with engine.connect() as conn:
            cols = _agent_run_columns(conn)
            for name in ("assigned_model", "assigned_provider", "attempt_outcome"):
                assert name not in cols
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
            assert conn.execute(text("PRAGMA foreign_key_check")).fetchall() == []
            msg = conn.execute(
                text("SELECT id, agent_run_id FROM agent_messages WHERE id = 'msg1'")
            ).one()
            assert tuple(msg) == ("msg1", "r1")
        engine.dispose()


@pytest.mark.parametrize("foreign_keys", ["ON", "OFF"])
@pytest.mark.parametrize("stage", ["copy", "rename"])
def test_legacy_downgrade_failure_keeps_data_and_can_be_retried(
    tmp_path: Path, stage: str, foreign_keys: str
) -> None:
    """A legacy batch recreate that dies midway loses nothing and does not block retry."""
    from unittest.mock import patch

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import event

    base_rev = _load_revision("base_rev_fk_retry", "db244319c60b_baseline.py")
    engine = create_engine(f"sqlite:///{tmp_path}/retry.db")

    @event.listens_for(engine, "connect")
    def _set_fk(dbapi_conn: Any, _record: Any) -> None:
        dbapi_conn.execute(f"PRAGMA foreign_keys={foreign_keys}")

    def _downgrade() -> None:
        with (
            patch.object(
                AGENT_RUN_REV, "_supports_native_drop_column", return_value=False
            ),
            engine.begin() as conn,
        ):
            try:
                with Operations.context(MigrationContext.configure(conn)):
                    AGENT_RUN_REV.downgrade()
            finally:
                fk_state = conn.exec_driver_sql("PRAGMA foreign_keys").scalar()
                assert fk_state == (1 if foreign_keys == "ON" else 0)

    def _children(conn: Connection) -> list[tuple[Any, ...]]:
        return [
            tuple(r)
            for r in conn.execute(text("SELECT id, agent_run_id FROM agent_messages"))
        ]

    with engine.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            base_rev.upgrade()
            SCOPE.upgrade()
            AGENT_RUN_REV.upgrade()
        for statement in (
            "INSERT INTO users (id, email, name, hashed_password) "
            "VALUES ('u1', 'u@example.com', 'User', 'hash')",
            "INSERT INTO conversations (id, user_id, title) VALUES ('c1', 'u1', 'T')",
            "INSERT INTO executions (id, user_id, conversation_id, question, "
            "time_budget_minutes, status) "
            "VALUES ('e1', 'u1', 'c1', 'Q?', 5, 'completed')",
            "INSERT INTO agent_runs (id, execution_id, agent_type, model, provider, "
            "assigned_model, assigned_provider, attempt_outcome, status) VALUES "
            "('r1', 'e1', 'solver', 'm1', 'p1', 'm2', 'p2', 'failed', "
            "'completed_historical')",
            "INSERT INTO agent_messages (id, agent_run_id, round_number, "
            "message_type, content) VALUES ('msg1', 'r1', 0, 'solution', 'hi')",
        ):
            conn.execute(text(statement))

    # "copy" fails with the INSERT's transaction already open; "rename" fails
    # after the original table has been dropped inside that transaction.
    hook, prefix = {
        "copy": ("after_cursor_execute", "INSERT INTO _alembic_tmp_agent_runs"),
        "rename": ("before_cursor_execute", "ALTER TABLE _alembic_tmp_agent_runs"),
    }[stage]
    hits: list[str] = []

    def _fail(
        _conn: Any, _cursor: Any, statement: str, _params: Any, _ctx: Any, _many: Any
    ) -> None:
        if " ".join(statement.replace('"', "").split()).startswith(prefix):
            hits.append(statement)
            raise RuntimeError("simulated disk failure")

    event.listen(engine, hook, _fail)
    with pytest.raises(RuntimeError, match="simulated disk failure"):
        _downgrade()
    event.remove(engine, hook, _fail)
    assert len(hits) == 1

    with engine.connect() as conn:
        row = conn.execute(
            text(
                "SELECT model, assigned_model, assigned_provider, attempt_outcome, "
                "status FROM agent_runs"
            )
        ).one()
        assert tuple(row) == ("m1", "m2", "p2", "failed", "completed_historical")
        assert _children(conn) == [("msg1", "r1")]

    _downgrade()

    with engine.connect() as conn:
        assert not set(AGENT_RUN_REV._NEW_COLUMNS) & set(_agent_run_columns(conn))
        row = conn.execute(text("SELECT id, model, status FROM agent_runs")).one()
        assert tuple(row) == ("r1", "m1", "completed_historical")
        assert _children(conn) == [("msg1", "r1")]
        assert conn.execute(text("PRAGMA foreign_key_check")).fetchall() == []
        assert not inspect(conn).has_table("_alembic_tmp_agent_runs")
    engine.dispose()


class _FlakyConnection(sqlite3.Connection):
    """SQLite connection whose commit or rollback fails while listed in `broken`."""

    broken: set[str] = set()

    def commit(self) -> None:
        if "commit" in self.broken:
            raise sqlite3.OperationalError("commit failed")
        super().commit()

    def rollback(self) -> None:
        if "rollback" in self.broken:
            raise sqlite3.OperationalError("rollback failed")
        super().rollback()


@pytest.mark.parametrize(
    ("batch_fails", "broken", "message"),
    [
        (False, {"commit"}, "commit failed"),
        (False, {"commit", "rollback"}, "rollback failed"),
        (True, {"rollback"}, "simulated disk failure"),
    ],
    ids=["commit", "commit-and-rollback", "batch-and-rollback"],
)
def test_failed_downgrade_cleanup_never_leaves_foreign_keys_off(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    batch_fails: bool,
    broken: set[str],
    message: str,
) -> None:
    """A pooled connection is restored or discarded.

    A batch error is kept; a failed commit stays chained if the rollback fails too.
    """
    from sqlalchemy import event

    monkeypatch.setattr(AGENT_RUN_REV, "_supports_native_drop_column", lambda: False)
    monkeypatch.setattr(_FlakyConnection, "broken", set())
    engine = create_engine(
        f"sqlite:///{tmp_path}/cleanup.db", connect_args={"factory": _FlakyConnection}
    )

    @event.listens_for(engine, "connect")
    def _set_fk(dbapi_conn: Any, _record: Any) -> None:
        dbapi_conn.execute("PRAGMA foreign_keys=ON")

    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE agent_runs (id VARCHAR PRIMARY KEY)"))
        _run("up", conn)
        conn.execute(text("INSERT INTO agent_runs (id) VALUES ('r1')"))

    @event.listens_for(engine, "before_cursor_execute")
    def _break(
        _conn: Any, _cursor: Any, statement: str, _params: Any, _ctx: Any, _many: Any
    ) -> None:
        # The recreate's transaction is open here and about to be completed.
        if statement.lstrip().startswith("ALTER TABLE _alembic_tmp_agent_runs"):
            _FlakyConnection.broken = broken
            if batch_fails:
                raise RuntimeError("simulated disk failure")

    with engine.connect() as conn:
        with pytest.raises((RuntimeError, sqlite3.OperationalError), match=message):
            _run("down", conn)
        _FlakyConnection.broken = set()
        assert conn.invalidated is ("rollback" in broken)
        if not conn.invalidated:
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
    event.remove(engine, "before_cursor_execute", _break)

    with engine.connect() as conn:
        assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
        assert set(AGENT_RUN_REV._NEW_COLUMNS) <= set(_agent_run_columns(conn))
        _run("down", conn)
        assert not set(AGENT_RUN_REV._NEW_COLUMNS) & set(_agent_run_columns(conn))
        assert conn.execute(text("SELECT id FROM agent_runs")).scalars().all() == ["r1"]
    engine.dispose()


def test_ensure_agent_run_columns_tolerates_concurrent_duplicate_column_race(
    tmp_path: Path,
) -> None:
    """Concurrent startup calls racing on ALTER TABLE ADD COLUMN must not crash."""
    from concurrent.futures import ThreadPoolExecutor
    from unittest.mock import patch

    import pytest
    from sqlalchemy.exc import OperationalError

    engine = create_engine(
        f"sqlite:///{tmp_path}/race.db", connect_args={"check_same_thread": False}
    )
    with engine.begin() as conn:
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

    # Deterministic race simulation: first inspect misses assigned_model,
    # another actor adds it before ALTER TABLE runs.
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE agent_runs ADD COLUMN assigned_model VARCHAR"))

    real_inspect = inspect
    calls = {"count": 0}

    class _StaleOnceInspector:
        def __init__(self, target: Any) -> None:
            self._real = real_inspect(target)

        def has_table(self, name: str) -> bool:
            return self._real.has_table(name)

        def get_columns(self, name: str) -> list[dict[str, Any]]:
            cols = self._real.get_columns(name)
            calls["count"] += 1
            if calls["count"] == 1:
                return [c for c in cols if c["name"] != "assigned_model"]
            return cols

    with patch("sqlalchemy.inspect", side_effect=lambda eng: _StaleOnceInspector(eng)):
        _ensure_agent_run_columns(engine)

    with engine.begin() as conn:
        cols = _agent_run_columns(conn)
        assert {"assigned_model", "assigned_provider", "attempt_outcome"}.issubset(cols)
    engine.dispose()

    # Multi-thread concurrent smoke test on a fresh pre-existing table.
    eng2 = create_engine(
        f"sqlite:///{tmp_path}/race_threads.db",
        connect_args={"check_same_thread": False},
    )
    with eng2.begin() as conn:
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
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(_ensure_agent_run_columns, eng2) for _ in range(4)]
        for fut in futs:
            fut.result()
    with eng2.begin() as conn:
        assert {"assigned_model", "assigned_provider", "attempt_outcome"}.issubset(
            _agent_run_columns(conn)
        )
    eng2.dispose()

    # Non-race OperationalError (column still absent) must propagate, not be swallowed.
    eng3 = create_engine(f"sqlite:///{tmp_path}/race_err.db")
    with eng3.begin() as conn:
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

    class _FailingBegin:
        def __enter__(self) -> Any:
            raise OperationalError("ALTER TABLE", {}, Exception("disk I/O error"))

        def __exit__(self, *args: Any) -> bool:
            return False

    with (
        patch.object(eng3, "begin", return_value=_FailingBegin()),
        pytest.raises(OperationalError),
    ):
        _ensure_agent_run_columns(eng3)
    eng3.dispose()


def test_persist_agent_runs_maps_assigned_only_to_not_run() -> None:
    """assigned_only defaults to not_run unless explicitly failed/not_run."""
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from src.api.executions import _persist_agent_runs

    from src.database.base import Base
    from src.database.models import AgentRun

    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(
        db,
        "exec-assigned-only-map",
        [
            {
                "agent_type": "solver",
                "role_description": "s1",
                "model": "m-1",
                "provider_name": "p-1",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "critic",
                "role_description": "c1",
                "model": "m-2",
                "provider_name": "p-2",
                "attempt_outcome": "failed",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "researcher",
                "role_description": "r1",
                "model": None,
                "provider_name": None,
                "assigned_model": "   ",
                "assigned_provider_name": "  ",
                "attempt_outcome": "  failed  ",
                "provenance_source": "assigned_only",
            },
        ],
    )
    db.commit()
    rows = (
        db.query(AgentRun)
        .filter(AgentRun.execution_id == "exec-assigned-only-map")
        .order_by(AgentRun.agent_type.asc())
        .all()
    )
    assert [(r.agent_type, r.status) for r in rows] == [
        ("critic", "failed"),
        ("researcher", "failed"),
        ("solver", "not_run"),
    ]
    assert [
        (r.assigned_provider, r.assigned_model, r.attempt_outcome) for r in rows
    ] == [
        ("p-2", "m-2", "failed"),
        (None, None, "failed"),
        ("p-1", "m-1", None),
    ]
    researcher_row = next(r for r in rows if r.agent_type == "researcher")
    assert researcher_row.model == ""
    assert researcher_row.provider == ""
    db.close()


def test_ensure_agent_run_columns_upgrades_legacy_sqlite_table() -> None:
    """_ensure_agent_run_columns adds nullable assignment/outcome columns safely."""
    from sqlalchemy import create_engine, inspect, text

    from src.database.base import _ensure_agent_run_columns

    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE agent_runs ("
                "id VARCHAR PRIMARY KEY, execution_id VARCHAR NOT NULL, "
                "agent_type VARCHAR NOT NULL, model VARCHAR NOT NULL, "
                "provider VARCHAR NOT NULL, status VARCHAR)"
            )
        )
    _ensure_agent_run_columns(engine)
    cols = {c["name"] for c in inspect(engine).get_columns("agent_runs")}
    assert {"assigned_model", "assigned_provider", "attempt_outcome"}.issubset(cols)
    # Idempotent on second call.
    _ensure_agent_run_columns(engine)
    engine.dispose()


async def test_failed_partial_execution_persists_real_attempt_outcomes(
    monkeypatch: pytest.MonkeyPatch, db_session: Session
) -> None:
    """A real failed_partial run must not store its failed solver as completed."""
    from src.api.executions import _persist_agent_runs
    from src.database.models import AgentRun
    from src.providers.errors import ProviderError
    from tests.test_failed_agent_missing_contributions import (
        _make_agent,
        _run_orchestrator_scenario,
    )

    solver = _make_agent(
        "solver_1", "solver", family="openai", result=ProviderError("openai", "down")
    )
    critic = _make_agent("critic_1", "critic", family="anthropic")
    result, _, _ = await _run_orchestrator_scenario(monkeypatch, [solver, critic])
    assert result.status == "failed_partial"

    _persist_agent_runs(
        db_session, "exec-partial", result.routing, result.agent_outcomes
    )
    db_session.commit()
    rows = {row.agent_type: row for row in db_session.query(AgentRun).all()}
    assert rows["solver"].status == "failed"
    assert rows["solver"].attempt_outcome == "failed"
    assert rows["critic"].status == "completed"


def test_success_outcome_keyed_by_agent_id_is_not_attributed(
    db_session: Session,
) -> None:
    """agent_outcomes cannot show that the listed replacement model succeeded."""
    from src.api.executions import _persist_agent_runs
    from src.database.models import AgentRun

    _persist_agent_runs(
        db_session,
        "exec-ambiguous",
        [
            {
                "agent_id": "a1",
                "agent_type": "solver",
                "model": "m",
                "provider_name": "p",
            }
        ],
        [{"agent_id": "a1", "role": "solver", "outcome": "primary_success"}],
    )
    db_session.commit()
    row = db_session.query(AgentRun).one()
    assert row.attempt_outcome is None


def test_blank_attempt_outcome_does_not_hide_a_failed_agent(
    db_session: Session,
) -> None:
    """A whitespace-only outcome in the routing entry counts as missing."""
    from src.api.executions import _persist_agent_runs
    from src.database.models import AgentRun

    _persist_agent_runs(
        db_session,
        "exec-blank",
        [
            {
                "agent_id": "a1",
                "agent_type": "solver",
                "model": "m",
                "provider_name": "p",
                "attempt_outcome": "  ",
            }
        ],
        [{"agent_id": "a1", "role": "solver", "outcome": "failed"}],
    )
    db_session.commit()
    row = db_session.query(AgentRun).one()
    assert (row.status, row.attempt_outcome) == ("failed", "failed")


def test_blank_assigned_model_does_not_hide_agent_outcomes(
    db_session: Session,
) -> None:
    """A whitespace-only assigned model in the routing entry counts as missing."""
    from src.api.executions import _persist_agent_runs
    from src.database.models import AgentRun

    _persist_agent_runs(
        db_session,
        "exec-blank-model",
        [
            {
                "agent_id": "a1",
                "agent_type": "solver",
                "model": "m",
                "provider_name": "p",
                "assigned_model": "  ",
            }
        ],
        [
            {
                "agent_id": "a1",
                "role": "solver",
                "outcome": "primary_success",
                "model": "m-used",
                "provider_name": "p-used",
                "attempt_model": "m-tried",
                "attempt_provider_name": "p-tried",
                "latest_attempt_failed": True,
            }
        ],
    )
    db_session.commit()
    row = db_session.query(AgentRun).one()
    assert (row.status, row.model, row.provider) == (
        "completed_historical",
        "m-used",
        "p-used",
    )
    assert (row.assigned_model, row.assigned_provider, row.attempt_outcome) == (
        "m-tried",
        "p-tried",
        "failed",
    )


def test_init_db_upgrades_an_existing_database(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """App startup itself must add the columns to a database made before them."""
    from src.core.config import settings
    from src.database import base
    from src.database.models import AgentRun, Execution

    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    base.Base.metadata.create_all(engine)
    with engine.begin() as conn:
        _run("down", conn)
        assert not set(AGENT_RUN_REV._NEW_COLUMNS) & set(_agent_run_columns(conn))
    monkeypatch.setattr(settings, "app_mode", "dev")
    monkeypatch.setattr(base, "_engine", engine)

    base.init_db()

    with Session(engine) as db:
        db.add(Execution(id="e1", question="q", time_budget_minutes=3))
        db.add(
            AgentRun(
                id="r1",
                execution_id="e1",
                agent_type="solver",
                model="m",
                provider="p",
                attempt_outcome="failed",
            )
        )
        db.commit()
        assert db.query(AgentRun).one().attempt_outcome == "failed"
    engine.dispose()


def test_explicit_routing_provenance_wins_over_agent_outcomes(
    db_session: Session,
) -> None:
    """Model names in agent_outcomes only fill gaps in the routing metadata."""
    from src.api.executions import _persist_agent_runs
    from src.database.models import AgentRun

    _persist_agent_runs(
        db_session,
        "exec-explicit",
        [
            {
                "agent_id": "a1",
                "agent_type": "solver",
                "model": "m-old",
                "provider_name": "p-old",
                "assigned_model": "m-new",
                "assigned_provider_name": "p-new",
                "attempt_outcome": "not_run",
                "provenance_source": "historical_completed",
            }
        ],
        [
            {
                "agent_id": "a1",
                "role": "solver",
                "outcome": "primary_success",
                "model": "m-other",
                "provider_name": "p-other",
                "attempt_model": "m-other",
                "attempt_provider_name": "p-other",
            }
        ],
    )
    db_session.commit()
    row = db_session.query(AgentRun).one()
    assert (row.model, row.provider) == ("m-old", "p-old")
    assert (row.assigned_model, row.assigned_provider) == ("m-new", "p-new")
    assert (row.status, row.attempt_outcome) == ("completed_historical", "not_run")
