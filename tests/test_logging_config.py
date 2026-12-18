"""Regression tests for live and spent ticket masking in src/core/logging_config.py."""

import secrets

import pytest

from src.core.config import settings
from src.core.desktop_auth import (
    configure_desktop_token,
    consume_scoped_ticket,
    mint_scoped_ticket,
    revoke_desktop_token,
)
from src.core.logging_config import (
    _SPENT_TICKET_HISTORY_MAX,
    _live_ticket_secrets,
    _ticket_secrets,
    clear_runtime_secrets,
    mask_text,
    register_runtime_secret,
    spend_runtime_secret,
)


@pytest.fixture(autouse=True)
def reset_secret_masking_state(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(settings, "desktop_token", "")
    clear_runtime_secrets()
    yield
    revoke_desktop_token()
    clear_runtime_secrets()


def test_live_desktop_ticket_stays_masked_after_newer_tickets_minted_and_consumed() -> (
    None
):
    master = secrets.token_hex(32)
    configure_desktop_token(master)

    live_ticket, _ = mint_scoped_ticket("run_stream", ttl_seconds=120.0)

    # Mint and consume more than the bounded spent-ticket history (64).
    for _ in range(_SPENT_TICKET_HISTORY_MAX + 15):
        spent_ticket, _ = mint_scoped_ticket("run_stream", ttl_seconds=120.0)
        assert consume_scoped_ticket(spent_ticket, scope="run_stream")

    assert len(_ticket_secrets) == _SPENT_TICKET_HISTORY_MAX
    # Git-context exempts 64-hex SHAs from generic regex masking, so masking
    # here proves the scrubber still holds an exact mask for the live ticket.
    redacted = mask_text(f"git log commit {live_ticket} deployed")
    assert live_ticket not in redacted
    assert "***" in redacted

    # Consuming the old live ticket must refresh it in spent-ticket masking history
    # rather than losing exact redaction upon removal from the active ticket table.
    assert consume_scoped_ticket(live_ticket, scope="run_stream")
    redacted_after_consume = mask_text(f"git log commit {live_ticket} deployed")
    assert live_ticket not in redacted_after_consume
    assert "***" in redacted_after_consume


def test_live_ticket_masks_persist_until_expiry_independently_of_spent_history(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 1000.0
    monkeypatch.setattr("src.core.logging_config.time.monotonic", lambda: now)

    live_ticket = "live-short-ticket-1234"
    register_runtime_secret(live_ticket, ttl_seconds=30.0)

    spent_tickets: list[str] = []
    for idx in range(_SPENT_TICKET_HISTORY_MAX + 20):
        spent = f"spent-ticket-{idx:04d}-abcdef"
        register_runtime_secret(spent, ttl_seconds=30.0)
        spend_runtime_secret(spent)
        spent_tickets.append(spent)

    # Spent-ticket history remains bounded while live ticket is still masked.
    assert len(_ticket_secrets) == _SPENT_TICKET_HISTORY_MAX
    assert live_ticket in _live_ticket_secrets
    assert mask_text(f"leaked {live_ticket} here") == "leaked *** here"
    assert spent_tickets[0] not in _ticket_secrets
    assert mask_text(f"recent {spent_tickets[-1]}") == "recent ***"

    # Once the live ticket expires, its live mask is pruned.
    now = 1031.0
    assert mask_text(f"expired {live_ticket} here") == f"expired {live_ticket} here"
    assert live_ticket not in _live_ticket_secrets


def test_revoke_desktop_token_keeps_unexpired_masks_without_evicting_spent_history() -> (
    None
):
    master = secrets.token_hex(32)
    configure_desktop_token(master)

    spent_tickets: list[str] = []
    for _ in range(_SPENT_TICKET_HISTORY_MAX):
        spent, _ = mint_scoped_ticket("run_stream", ttl_seconds=120.0)
        assert consume_scoped_ticket(spent, scope="run_stream")
        spent_tickets.append(spent)

    outstanding = [
        mint_scoped_ticket("run_stream", ttl_seconds=120.0)[0] for _ in range(10)
    ]

    revoke_desktop_token()

    # All previously spent tickets remain in the bounded deque, and all
    # revoked unexpired tickets stay masked via _live_ticket_secrets.
    assert len(_ticket_secrets) == _SPENT_TICKET_HISTORY_MAX
    assert spent_tickets[0] in _ticket_secrets
    for ticket in outstanding:
        assert ticket in _live_ticket_secrets
        redacted = mask_text(f"git log commit {ticket} deployed")
        assert ticket not in redacted
        assert "***" in redacted
