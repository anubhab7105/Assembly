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
