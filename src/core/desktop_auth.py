"""Desktop local token lifecycle and short-lived scoped ticket management.

Trust boundary:
- The master per-launch desktop token is shared only between the Tauri Rust host
  and this loopback-only Python sidecar. It is provisioned over private stdin
  (``--token-stdin``) or generated per launch in memory and never printed to
  stdout/stderr or placed in URLs.
- Browser-native streaming transports (``POST /api/run`` SSE and
  ``WS /api/executions/ws/{id}``) authenticate with single-use, short-lived,
  scope-bound tickets minted on demand by Rust via ``POST /api/desktop/tickets``.
- On shutdown or lifespan teardown, ``revoke_desktop_token()`` clears the master
  token and invalidates all outstanding tickets so subsequent requests fail closed.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import sys
import threading
import time
from dataclasses import dataclass
from typing import Literal, TextIO

from src.core.config import settings
from src.core.logging_config import (
    register_master_secret,
    register_runtime_secret,
    spend_runtime_secret,
)

DesktopTicketScope = Literal["run_stream", "execution_ws"]

DEFAULT_TICKET_TTL_SECONDS = 30.0
MAX_ACTIVE_TICKETS = 64
MIN_DESKTOP_TOKEN_LEN = 32
MAX_DESKTOP_TOKEN_LEN = 256
MAX_STDIN_TOKEN_BYTES = 4096
DESKTOP_IDENTITY_DOMAIN = "assembly-desktop-identity-v1"

_TOKEN_CHARS_RE = re.compile(r"^[A-Za-z0-9._~+/=-]+$")
_EXECUTION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_IDENTITY_CHALLENGE_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")


@dataclass(frozen=True)
class _ScopedTicket:
    scope: DesktopTicketScope
    execution_id: str | None
    expires_at: float


_lock = threading.Lock()
_tickets: dict[str, _ScopedTicket] = {}

if settings.desktop_token:
    register_master_secret(settings.desktop_token)


def _constant_time_equals(left: str, right: str) -> bool:
    """Constant-time string comparison safe for arbitrary Unicode inputs."""
    return secrets.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


def validate_desktop_token_format(token: str) -> str:
    """Validate and normalize a provisioned desktop token without echoing it."""
    if not isinstance(token, str):
        raise ValueError("Desktop token must be a string.")
    cleaned = token.strip()
    if cleaned.startswith("ASSEMBLY_TOKEN="):
        cleaned = cleaned.split("=", 1)[1].strip()
    if not (MIN_DESKTOP_TOKEN_LEN <= len(cleaned) <= MAX_DESKTOP_TOKEN_LEN):
        raise ValueError(
            f"Desktop token length must be between {MIN_DESKTOP_TOKEN_LEN} and "
            f"{MAX_DESKTOP_TOKEN_LEN} characters."
        )
    if not _TOKEN_CHARS_RE.fullmatch(cleaned):
        raise ValueError("Desktop token contains disallowed characters.")
    return cleaned


def read_desktop_token_from_stdin(stream: TextIO | None = None) -> str:
    """Read a single per-launch desktop token line from private stdin."""
    source = sys.stdin if stream is None else stream
    raw = source.readline(MAX_STDIN_TOKEN_BYTES + 1)
    if not raw:
        raise ValueError("Missing desktop token on stdin.")
    if len(raw) > MAX_STDIN_TOKEN_BYTES:
        raise ValueError("Desktop token stdin payload exceeds maximum size.")
    return validate_desktop_token_format(raw)


def configure_desktop_token(token: str) -> None:
    """Set the active per-launch desktop token and clear prior tickets."""
    validated = validate_desktop_token_format(token)
    with _lock:
        previous = settings.desktop_token
        if previous:
            register_master_secret(previous)
        settings.desktop_token = validated
        register_master_secret(validated)
        _tickets.clear()


def get_active_desktop_token() -> str:
    """Return the active master desktop token, or empty string if revoked/unset."""
    token = settings.desktop_token
    if not isinstance(token, str) or not token:
        return ""
    register_master_secret(token)
    return token


def verify_desktop_token(candidate: str | None) -> bool:
    """Constant-time validation of the master desktop token; fails closed if unset."""
    active = get_active_desktop_token()
    if not active or not isinstance(candidate, str) or not candidate:
        return False
    return _constant_time_equals(candidate, active)


def compute_desktop_identity_proof(nonce: str) -> str | None:
    """Compute an HMAC-SHA256 proof binding /health to the active desktop token."""
    if not isinstance(nonce, str) or not _IDENTITY_CHALLENGE_RE.fullmatch(nonce):
        return None
    active = get_active_desktop_token()
    if not active:
        return None
    message = f"{DESKTOP_IDENTITY_DOMAIN}:{nonce}".encode("utf-8")
    return hmac.new(active.encode("utf-8"), message, hashlib.sha256).hexdigest()


def _prune_expired_locked(now: float) -> None:
    expired = [key for key, record in _tickets.items() if record.expires_at <= now]
    for key in expired:
        del _tickets[key]
        spend_runtime_secret(key)


def mint_scoped_ticket(
    scope: DesktopTicketScope,
    execution_id: str | None = None,
    *,
    ttl_seconds: float = DEFAULT_TICKET_TTL_SECONDS,
) -> tuple[str, int]:
    """Mint a single-use, short-lived, scope-bound desktop auth ticket."""
    if not get_active_desktop_token():
        raise RuntimeError("Desktop token is not active.")
    if ttl_seconds <= 0:
        raise ValueError("Ticket TTL must be positive.")

    if scope == "execution_ws":
        if not execution_id or not _EXECUTION_ID_RE.fullmatch(execution_id):
            raise ValueError("Valid execution_id is required for execution_ws scope.")
        bound_execution_id: str | None = execution_id
    elif scope == "run_stream":
        if execution_id is not None:
            raise ValueError("execution_id is not permitted for run_stream scope.")
        bound_execution_id = None
    else:
        raise ValueError(f"Unsupported desktop ticket scope: {scope!r}")

    ticket = secrets.token_hex(32)
    now = time.monotonic()
    with _lock:
        _prune_expired_locked(now)
        if len(_tickets) >= MAX_ACTIVE_TICKETS:
            oldest_key = min(_tickets, key=lambda key: _tickets[key].expires_at)
            del _tickets[oldest_key]
            spend_runtime_secret(oldest_key)
        _tickets[ticket] = _ScopedTicket(
            scope=scope,
            execution_id=bound_execution_id,
            expires_at=now + ttl_seconds,
        )
        register_runtime_secret(ticket, ttl_seconds=ttl_seconds)

    return ticket, max(1, int(ttl_seconds))


def consume_scoped_ticket(
    candidate: str | None,
    scope: DesktopTicketScope,
    execution_id: str | None = None,
) -> bool:
    """Consume a single-use scoped ticket if valid, matching scope, and unexpired."""
    if not get_active_desktop_token():
        return False
    if not isinstance(candidate, str) or not candidate:
        return False

    now = time.monotonic()
    with _lock:
        _prune_expired_locked(now)
        matched_key: str | None = None
        for key, record in _tickets.items():
            if _constant_time_equals(candidate, key):
                if record.scope == scope and record.execution_id == execution_id:
                    matched_key = key
                break
        if matched_key is None:
            return False
        del _tickets[matched_key]
        spend_runtime_secret(matched_key)
        return True


def revoke_desktop_token() -> None:
    """Revoke the active master desktop token and all outstanding scoped tickets."""
    now = time.monotonic()
    with _lock:
        current = settings.desktop_token
        if current:
            register_master_secret(current)
        _prune_expired_locked(now)
        for ticket, record in _tickets.items():
            # Preserve TTL-bounded masks in _live_ticket_secrets for still-unexpired
            # tickets instead of flushing spent-ticket history out of the deque.
            register_runtime_secret(
                ticket,
                ttl_seconds=max(0.0, record.expires_at - now),
            )
        settings.desktop_token = ""
        _tickets.clear()


def active_ticket_count() -> int:
    """Return the count of currently unexpired scoped tickets (for diagnostics/tests)."""
    now = time.monotonic()
    with _lock:
        _prune_expired_locked(now)
        return len(_tickets)
