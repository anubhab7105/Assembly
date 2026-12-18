"""Regression tests for FastAPI lifespan cleanup in src/main.py."""

import asyncio
import secrets
from unittest.mock import AsyncMock, patch

import pytest

from src.api.freshness import get_scheduler, set_scheduler
from src.core.config import settings
from src.core.desktop_auth import (
    active_ticket_count,
    configure_desktop_token,
    mint_scoped_ticket,
    revoke_desktop_token,
)
from src.core.logging_config import clear_runtime_secrets
from src.main import app, lifespan


@pytest.fixture()
def desktop_lifespan_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(settings, "desktop_token", "")
    monkeypatch.setenv("QUOTA_SALT", "test-lifespan-salt")
    clear_runtime_secrets()
    set_scheduler(None)
    yield
    revoke_desktop_token()
    clear_runtime_secrets()
    set_scheduler(None)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: RuntimeError("lifespan body failure"),
        lambda: asyncio.CancelledError("lifespan cancelled"),
    ],
)
async def test_lifespan_runs_cleanup_and_revokes_token_when_yield_raises(
    desktop_lifespan_env: None,
    exc_factory,
) -> None:
    master = secrets.token_hex(32)
    configure_desktop_token(master)
    ticket, _ = mint_scoped_ticket("run_stream")

    stop_mock = AsyncMock()
    close_ws_mock = AsyncMock()

    with (
        patch("src.providers.freshness.FreshnessScheduler.start"),
        patch("src.providers.freshness.FreshnessScheduler.stop", new=stop_mock),
        patch("src.api.executions.close_all_websockets", new=close_ws_mock),
    ):
        with pytest.raises(BaseException) as exc_info:
            async with lifespan(app):
                assert get_scheduler() is not None
                assert settings.desktop_token == master
                assert active_ticket_count() == 1
                raise exc_factory()

    assert exc_info.type in (RuntimeError, asyncio.CancelledError)
    stop_mock.assert_awaited_once()
    close_ws_mock.assert_awaited_once_with(reason="Server shutting down")
    assert get_scheduler() is None
    assert settings.desktop_token == ""
    assert active_ticket_count() == 0
    assert ticket


@pytest.mark.asyncio
async def test_lifespan_startup_reconciles_interrupted_executions_and_orphan_cancel(
    desktop_lifespan_env: None,
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    import src.api.executions as exec_mod
    import src.database.base as db_base
    from src.database.base import Base, get_db
    from src.database.models import Execution

    db_file = tmp_path / "lifespan-reconcile.db"
    engine = create_engine(f"sqlite:///{db_file}")
    session_local = sessionmaker(bind=engine)
    monkeypatch.setattr(db_base, "engine", engine)
    monkeypatch.setattr(db_base, "SessionLocal", session_local)
    monkeypatch.setattr(exec_mod, "SessionLocal", session_local)
    monkeypatch.setattr(
        db_base, "init_db", lambda: Base.metadata.create_all(bind=engine)
    )

    Base.metadata.create_all(bind=engine)
    db = session_local()
    try:
        db.add(
            Execution(
                id="orphan-running-exec",
                question="interrupted run?",
                time_budget_minutes=3,
                status="running",
            )
        )
        db.add(
            Execution(
                id="already-done-exec",
                question="finished run?",
                time_budget_minutes=3,
                status="completed",
            )
        )
        db.commit()
    finally:
        db.close()

    def override_get_db():
        s = session_local()
        try:
            yield s
        finally:
            s.close()

    app.dependency_overrides[get_db] = override_get_db
    try:
        with (
            patch("src.providers.freshness.FreshnessScheduler.start"),
            patch("src.providers.freshness.FreshnessScheduler.stop", new=AsyncMock()),
        ):
            async with lifespan(app):
                db = session_local()
                try:
                    orphan = (
                        db.query(Execution)
                        .filter(Execution.id == "orphan-running-exec")
                        .one()
                    )
                    done = (
                        db.query(Execution)
                        .filter(Execution.id == "already-done-exec")
                        .one()
                    )
                    assert orphan.status == "failed"
                    assert orphan.completed_at is not None
                    assert done.status == "completed"

                    # If an un-reconciled active row without a live task receives /cancel,
                    # it must settle immediately to cancelled rather than hanging as cancelling.
                    db.add(
                        Execution(
                            id="untracked-active-exec",
                            question="missing task?",
                            time_budget_minutes=3,
                            status="running",
                        )
                    )
                    db.commit()
                finally:
                    db.close()

                token = secrets.token_hex(32)
                configure_desktop_token(token)
                async with AsyncClient(
                    transport=ASGITransport(app=app, client=("127.0.0.1", 50000)),
                    base_url="http://test",
                ) as client:
                    cancel_res = await client.post(
                        "/api/executions/untracked-active-exec/cancel",
                        headers={"X-Assembly-Token": token},
                    )
                assert cancel_res.status_code == 200
                assert cancel_res.json() == {
                    "id": "untracked-active-exec",
                    "status": "cancelled",
                }
    finally:
        app.dependency_overrides.pop(get_db, None)


@pytest.mark.asyncio
async def test_lifespan_closes_websockets_when_task_wait_is_cancelled(
    desktop_lifespan_env: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import src.api.executions as exec_mod

    master = secrets.token_hex(32)
    configure_desktop_token(master)
    close_ws_mock = AsyncMock()
    pending_task = asyncio.create_task(asyncio.sleep(60))
    monkeypatch.setitem(exec_mod._run_tasks, "exec-wait-cancel", pending_task)

    async def cancel_wait(*_args, **_kwargs):
        raise asyncio.CancelledError("shutdown wait cancelled")

    try:
        with (
            patch("src.providers.freshness.FreshnessScheduler.start"),
            patch("src.providers.freshness.FreshnessScheduler.stop", new=AsyncMock()),
            patch("src.api.executions.close_all_websockets", new=close_ws_mock),
            patch("src.main.asyncio.wait", side_effect=cancel_wait),
        ):
            with pytest.raises(asyncio.CancelledError):
                async with lifespan(app):
                    pass
    finally:
        if not pending_task.done():
            pending_task.cancel()
            await asyncio.gather(pending_task, return_exceptions=True)

    close_ws_mock.assert_awaited_once_with(reason="Server shutting down")
    assert settings.desktop_token == ""
