"""
Assembly — Logging Configuration

Structured logging with execution-level context, plus a KeyMaskingFilter
that scrubs anything resembling an API key from every record that passes
through the assembly logger AND the root logger (so third-party HTTP/SDK
debug output is covered too).

What is masked:
- Authorization / x-api-key headers (whole header value, incl. Bearer).
- Values of fields named key/api_key/provider_keys/authorization/token/
  secret/password (JSON `"key": "v"`, `key=v`, `Key: v` shapes).
- Known provider prefixes (AIza, gsk_, csk-, sk-or-, xai-, hf_, tvly-, …).
- Long opaque tokens (40+ base64-ish chars: JWT segments, hex digests).

Deliberately NOT matched: `tokens_used`-style counters (the field pattern
requires `:`/`=` right after the name), UUIDs (36 chars < 40), model and
provider names. Traceback frames are code, not values — frame locals are
never printed by the default formatter, so exc_info is safe to keep.
"""

import json
import logging
import re
import sys
import threading
import time
from collections import deque

MASK = "***"
_RUNTIME_SECRET_MIN_LEN = 12
# Bounded FIFO/MRU exact-mask history for recently spent/expired single-use tickets
# (replay is rejected once consumed/expired, and memory stays bounded across runs).
_SPENT_TICKET_HISTORY_MAX = 64
_runtime_secrets_lock = threading.Lock()
_master_secrets: set[str] = set()
_live_ticket_secrets: dict[str, float] = {}
_ticket_secrets: deque[str] = deque(maxlen=_SPENT_TICKET_HISTORY_MAX)


def _prune_expired_live_tickets_locked(now: float) -> None:
    expired = [
        secret
        for secret, expires_at in _live_ticket_secrets.items()
        if expires_at <= now
    ]
    for secret in expired:
        del _live_ticket_secrets[secret]


def _get_live_desktop_tickets() -> tuple[str, ...]:
    """Return unexpired, unconsumed desktop tickets from desktop_auth if loaded."""
    desktop_auth = sys.modules.get("src.core.desktop_auth")
    if desktop_auth is None:
        return ()
    lock = getattr(desktop_auth, "_lock", None)
    tickets = getattr(desktop_auth, "_tickets", None)
    if lock is None or not isinstance(tickets, dict):
        return ()
    clock = getattr(desktop_auth, "time", time)
    now = clock.monotonic()
    with lock:
        return tuple(
            key
            for key, record in tickets.items()
            if getattr(record, "expires_at", 0.0) > now
        )


def register_master_secret(secret: str) -> None:
    """Register an active/revoked master desktop token outside bounded ticket eviction."""
    if not isinstance(secret, str) or len(secret) < _RUNTIME_SECRET_MIN_LEN:
        return
    with _runtime_secrets_lock:
        _master_secrets.add(secret)
        _live_ticket_secrets.pop(secret, None)


def register_runtime_secret(
    secret: str,
    *,
    ttl_seconds: float | None = None,
    expires_at: float | None = None,
) -> None:
    """Register a short-lived runtime secret (e.g. scoped ticket) for log masking."""
    if not isinstance(secret, str) or len(secret) < _RUNTIME_SECRET_MIN_LEN:
        return
    now = time.monotonic()
    deadline: float | None = None
    if expires_at is not None:
        deadline = expires_at
    elif ttl_seconds is not None:
        deadline = now + ttl_seconds

    with _runtime_secrets_lock:
        _prune_expired_live_tickets_locked(now)
        if secret in _master_secrets:
            return
        if deadline is not None:
            if deadline > now:
                _live_ticket_secrets[secret] = deadline
            else:
                _live_ticket_secrets.pop(secret, None)
            return
        if secret in _ticket_secrets:
            _ticket_secrets.remove(secret)
        _ticket_secrets.append(secret)


def spend_runtime_secret(secret: str) -> None:
    """Move a live runtime secret into the bounded spent-ticket history."""
    if not isinstance(secret, str) or len(secret) < _RUNTIME_SECRET_MIN_LEN:
        return
    with _runtime_secrets_lock:
        _live_ticket_secrets.pop(secret, None)
        if secret in _master_secrets:
            return
        if secret in _ticket_secrets:
            _ticket_secrets.remove(secret)
        _ticket_secrets.append(secret)


def clear_runtime_secrets() -> None:
    """Clear registered runtime secrets (intended for isolated unit tests)."""
    with _runtime_secrets_lock:
        _master_secrets.clear()
        _live_ticket_secrets.clear()
        _ticket_secrets.clear()


# Header values: the whole value goes, Bearer scheme included.
_HEADER_RES = (
    re.compile(r"(?i)(authorization\s*:\s*(?:bearer\s+)?)(\S+)"),
    re.compile(r"(?i)(x-api-key\s*:\s*)(\S+)"),
    re.compile(r"(?i)(x-assembly-token\s*:\s*)(\S+)"),
)

# Field values: "api_key": "v" / api_key=v / Api-Key: v
_FIELD_NAMES = (
    r"api[_-]?key|provider[_-]?keys?|authorization|x-api-key|x-assembly-token"
    r"|assembly[_-]?token|desktop[_-]?token|desktop[_-]?ticket"
    r"|access[_-]?token|refresh[_-]?token|secret|password|bearer"
)
_FIELD_RE = re.compile(
    rf"(?i)(['\"]?(?:{_FIELD_NAMES})['\"]?\s*[:=]\s*)(['\"]?)([^\s'\",}}\]]+)"
)

# Field values that are inline dicts/lists: mask the whole container
# (single nesting level covers request-body echoes like
# provider_keys={'groq': '...'}). Applied before the scalar pattern.
_NESTED_RE = re.compile(
    rf"(?i)(['\"]?(?:{_FIELD_NAMES})['\"]?\s*[:=]\s*)(\{{[^}}]*\}}|\[[^\]]*\])"
)
_PREFIX_RE = re.compile(
    r"AIza[0-9A-Za-z\-_]{20,}"
    r"|gsk_[0-9A-Za-z]{10,}"
    r"|csk-[0-9A-Za-z\-_]{10,}"
    r"|sk-or-[0-9A-Za-z\-_]{10,}"
    r"|xai-[0-9A-Za-z]{10,}"
    r"|hf_[0-9A-Za-z]{10,}"
    r"|tvly-[0-9A-Za-z\-_]{10,}"
    r"|sk-[A-Za-z0-9\-_]{10,}"
)

# Long opaque blobs (JWT segments, signed payloads). Keep Git object IDs only
# when they appear in Git context (e.g. `git log` or `commit <sha>`), while
# masking other secret-like long tokens such as hex API keys.
# NOTE: `/` is excluded so provider/model IDs (e.g.
# `openrouter/nvidia/nemotron-3-super-120b-a12b:free`, 44 chars) are never
# masked — names-only attribution must survive logging (N-03).
_LONG_TOKEN_RE = re.compile(r"\b[A-Za-z0-9_\-+=]{40,}\b")
_GIT_CONTEXT_RE = re.compile(r"(?i)\b(?:git\s+log|commit|sha|hash)\b")


def _is_git_object_id(token: str, text: str, start: int) -> bool:
    """Return True for a Git commit/object ID appearing in Git log context."""
    if not re.fullmatch(r"[0-9a-fA-F]{7,64}", token):
        return False
    context_start = max(0, start - 80)
    context_end = min(len(text), start + len(token) + 80)
    return bool(_GIT_CONTEXT_RE.search(text[context_start:context_end]))


def mask_text(text: str) -> str:
    """Scrub key-like material from a log line. Pure function."""
    if not isinstance(text, str):
        return text
    masked = text
    # Collect live desktop tickets before locking _runtime_secrets_lock so we
    # never nest _runtime_secrets_lock -> desktop_auth._lock.
    live_desktop_tickets = _get_live_desktop_tickets()
    now = time.monotonic()
    with _runtime_secrets_lock:
        _prune_expired_live_tickets_locked(now)
        secrets_snapshot = sorted(
            {
                *_master_secrets,
                *_live_ticket_secrets,
                *live_desktop_tickets,
                *_ticket_secrets,
            },
            key=len,
            reverse=True,
        )
    for secret in secrets_snapshot:
        if secret and secret in masked:
            masked = masked.replace(secret, MASK)
    for pattern in _HEADER_RES:
        masked = pattern.sub(rf"\g<1>{MASK}", masked)
    masked = _NESTED_RE.sub(rf"\g<1>{MASK}", masked)
    masked = _FIELD_RE.sub(rf"\g<1>\g<2>{MASK}", masked)
    masked = _PREFIX_RE.sub(MASK, masked)

    def _mask_long_token(match: re.Match[str]) -> str:
        token = match.group(0)
        if _is_git_object_id(token, masked, match.start()):
            return token
        return MASK

    masked = _LONG_TOKEN_RE.sub(_mask_long_token, masked)
    return masked


class KeyMaskingFilter(logging.Filter):
    """Logging filter that rewrites the rendered message, never drops it."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:  # noqa: BLE001 — a broken format must not break logging
            return True
        record.msg = mask_text(message)
        record.args = None
        return True


def _attach_masking(target: logging.Logger) -> None:
    """Add the filter once (idempotent across reloads)."""
    if not getattr(target, "_assembly_masking_attached", False):
        target.addFilter(KeyMaskingFilter())
        target._assembly_masking_attached = True  # type: ignore[attr-defined]


# Third-party loggers whose HTTP/SDK debug output can carry credentials.
# (Logger filters only apply at the record's origin logger, so the root
# logger alone is not enough — each of these gets the filter directly.)
_THIRD_PARTY_LOGGERS = (
    "httpx",
    "httpcore",
    "urllib3",
    "groq",
    "openai",
    "google",
    "googleapiclient",
    "huggingface_hub",
    "keyring",
)


def setup_logging(level: str = "INFO") -> logging.Logger:
    """Configure and return the application logger."""

    logger = logging.getLogger("assembly")
    logger.setLevel(getattr(logging, level.upper(), logging.INFO))

    # Masking first: it must apply no matter how handlers are configured.
    _attach_masking(logger)
    _attach_masking(logging.getLogger())
    for name in _THIRD_PARTY_LOGGERS:
        _attach_masking(logging.getLogger(name))

    # Avoid duplicate handlers on reload
    if logger.handlers:
        return logger

    import os

    is_production = os.environ.get("APP_ENV", "development") == "production"

    if is_production:

        class JSONFormatter(logging.Formatter):
            def format(self, record):
                log_record = {
                    "time": self.formatTime(record, self.datefmt),
                    "level": record.levelname,
                    "name": record.name,
                    "message": record.getMessage(),
                }
                if record.exc_info:
                    log_record["exc_info"] = self.formatException(record.exc_info)
                return json.dumps(log_record)

        formatter = JSONFormatter()
    else:
        formatter = logging.Formatter(
            fmt="%(asctime)s | %(levelname)-8s | %(name)-20s | %(message)s",
            datefmt="%H:%M:%S",
        )

    # Force UTF-8 encoding on Windows to avoid cp1252 issues
    import io

    stream = io.TextIOWrapper(
        sys.stdout.buffer, encoding="utf-8", errors="replace", line_buffering=True
    )
    console_handler = logging.StreamHandler(stream)
    console_handler.setFormatter(formatter)
    logger.addHandler(console_handler)

    return logger


# ── Module-level logger ──────────────────────────────────────────────
logger = setup_logging()
