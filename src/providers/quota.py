"""
Assembly — per-key, per-model quota limiter (free-tier survival).

Tracks request counts per (provider, key fingerprint, bucket) for sliding
per-minute / per-day windows using per-model limits from models.yaml,
enforces a per-provider asyncio concurrency cap, persists daily counters
in the quota_usage table so they survive restarts, and exposes remaining
capacity to the planner and the status endpoint.

Buckets: a model with scope "model" gets its own bucket (the model id);
a model with scope "account" shares its provider's "" bucket (e.g. the
OpenRouter free daily cap spans all free models on one key). Cooldowns
after a 429 are always per (provider, key, model): a rate-limited model
cools down without consuming or resetting any bucket window.

The raw key is NEVER stored: only a salted SHA-256 prefix (16 hex chars)
identifies a key in memory and in the database.
"""

import asyncio
import hashlib
import os
import time
from collections import deque
from collections.abc import Callable
from contextvars import ContextVar, Token
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Self

from src.core.logging_config import logger

DAY_SECONDS = 24 * 3600
DEFAULT_COOLDOWN_SECONDS = 60.0
MAX_COOLDOWN_SECONDS = 3600.0

# Account-scope bucket id: shared by every account-scoped model on one key.
ACCOUNT_BUCKET = ""


def today_str() -> str:
    """Current day in UTC (YYYY-MM-DD). UTC keeps day boundaries
    identical on desktop and hosted machines in any timezone."""
    return datetime.now(UTC).date().isoformat()


class QuotaExhausted(Exception):
    """Raised when a key may not be used right now (cooldown or quota spent)."""

    def __init__(
        self, provider: str, key_id: str, reason: str, retry_after: float = 0.0
    ) -> None:
        super().__init__(f"{provider}: quota exhausted ({reason})")
        self.provider = provider
        self.key_id = key_id
        self.reason = reason
        self.retry_after = retry_after


#: Constant salts are forbidden: fingerprints must never mix keys across
#: deployments with a guessable value.
_FORBIDDEN_SALTS = frozenset({"", "assembly-dev-quota"})

#: Cached per-process salt (web/dev when QUOTA_SALT is unset).
_process_salt: str | None = None


def _explicit_salt() -> str:
    """QUOTA_SALT from the environment or settings ("" when unset)."""
    salt = os.environ.get("QUOTA_SALT", "")
    if salt:
        return salt
    try:
        from src.core.config import settings
        from src.core.keystore import reveal

        return reveal(settings.quota_salt)
    except Exception:  # noqa: BLE001 — quota must never crash
        return ""


def _desktop_salt_path() -> Path:
    """File holding the desktop installation's persistent quota salt."""
    try:
        import platformdirs

        data_dir = Path(platformdirs.user_data_dir("Assembly", "Assembly"))
    except Exception:  # noqa: BLE001 — fall back to temp dir
        import tempfile

        data_dir = Path(tempfile.gettempdir()) / "assembly"
    return data_dir / "quota_salt"


def _read_or_create_desktop_salt() -> str:
    """Load the desktop salt file, creating it once with tight permissions."""
    import secrets
    import stat

    path = _desktop_salt_path()
    try:
        existing = path.read_text(encoding="utf-8").strip()
    except OSError:
        existing = ""
    if existing:
        return existing
    value = secrets.token_hex(32)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(path, flags, 0o600)
        try:
            os.write(fd, value.encode("utf-8"))
        finally:
            os.close(fd)
        if os.name == "posix":
            os.chmod(path, 0o600 | stat.S_IRUSR | stat.S_IWUSR)
    except FileExistsError:
        # Raced creation: read the winner's value.
        try:
            return path.read_text(encoding="utf-8").strip()
        except OSError:
            return value
    except OSError as exc:
        logger.warning(f"Quota   │ desktop salt file unwritable: {exc}")
    return value


def reset_quota_salt_cache() -> None:
    """Drop the cached per-process salt (tests only)."""
    global _process_salt
    _process_salt = None


def get_quota_salt() -> str:
    """Effective fingerprint salt for the current APP_MODE.

    Precedence: explicit QUOTA_SALT (any mode) → web: random per-process →
    desktop: random once, persisted in the app-data folder → dev: random
    per-process. Never returns an empty or constant salt; raises
    RuntimeError if no salt can be produced (startup assertion).
    """
    import secrets

    explicit = _explicit_salt()
    if explicit and explicit not in _FORBIDDEN_SALTS:
        return explicit
    try:
        from src.core.config import settings

        mode = settings.app_mode
    except Exception:  # noqa: BLE001 — unknown mode degrades to dev
        mode = "dev"
    if mode == "desktop":
        salt = _read_or_create_desktop_salt()
    else:
        global _process_salt
        if not _process_salt:
            _process_salt = secrets.token_hex(32)
        salt = _process_salt
    if not salt or salt in _FORBIDDEN_SALTS:
        raise RuntimeError("Quota salt misconfigured: refusing empty or constant salt.")
    return salt


def _default_salt() -> str:
    """Back-compat entry point for fingerprint_key (see get_quota_salt)."""
    return get_quota_salt()


def fingerprint_key(key: Any, salt: str | None = None) -> str:
    """Salted SHA-256 prefix identifying a key without storing it."""
    from src.core.keystore import reveal

    raw = reveal(key)
    digest = hashlib.sha256(f"{salt or _default_salt()}:{raw}".encode()).hexdigest()
    return digest[:16]


class QuotaLease:
    """Held concurrency slot + recorded usage. Release when the call ends."""

    def __init__(
        self,
        limiter: "QuotaLimiter",
        provider: str,
        slot: asyncio.Semaphore,
        *,
        key_id: str = "",
        bucket: str = "",
        recorded_ts: float = 0.0,
        est_tokens: int = 0,
        track_day: bool = False,
        day: str = "",
    ) -> None:
        self._limiter = limiter
        self._provider = provider
        self._slot = slot
        self._key_id = key_id
        self._bucket = bucket
        self._recorded_ts = recorded_ts
        self._est_tokens = max(0, int(est_tokens))
        self._track_day = track_day
        self._day = day
        self._settled = False
        self._released = False

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, exc_type: object, *args: object) -> None:
        # Free the reservation only when the call is known NOT to have spent
        # tokens. A connect/DNS/pool failure means it never left the machine
        # (``dispatched is False``). Any other failure is ambiguous: a read
        # timeout or 5xx may have consumed tokens, and a terminal 429/Auth
        # error may follow an earlier ambiguous retry attempt. Keep the
        # upfront ``est_tokens`` reservation unless every attempt was known
        # not to have been dispatched. Callers that know the real usage
        # settle explicitly with ``lease.settle(...)``.
        exc = args[0] if args else None
        if not self._settled and getattr(exc, "dispatched", None) is False:
            self.settle(0)
            self._limiter._refund_call(
                self._provider,
                self._key_id,
                self._bucket,
                self._recorded_ts,
                self._track_day,
                self._day,
            )
        self.release()

    def settle(self, actual_tokens: int) -> None:
        """Replace the upfront est_tokens reservation with actual measured usage."""
        if self._settled:
            return
        self._settled = True
        self._limiter._adjust_tokens(
            self._provider,
            self._key_id,
            self._bucket,
            self._recorded_ts,
            self._est_tokens,
            max(0, int(actual_tokens)),
            self._track_day,
            self._day,
        )

    def release(self) -> None:
        if not self._released:
            self._released = True
            self._limiter._release_slot(self._provider)
            self._slot.release()


class QuotaLimiter:
    """Sliding-window RPM/TPM + daily RPD + cooldowns + concurrency caps.

    All quota state is keyed (provider, key fingerprint, bucket); model
    cooldowns are keyed (provider, key fingerprint, model id).
    """

    def __init__(
        self,
        config: Any = None,
        session_factory: Callable[[], Any] | None = None,
        window_seconds: float = 60.0,
        max_wait_seconds: float = 120.0,
        max_in_flight: int = 5,
    ) -> None:
        from src.providers.config import load_models_config

        self._config = config or load_models_config()
        self._session_factory = session_factory
        self._window = window_seconds
        self._max_wait = max_wait_seconds
        self._max_in_flight = max(1, max_in_flight)
        self._minute_calls: dict[tuple[str, str, str], deque[float]] = {}
        self._minute_tokens: dict[tuple[str, str, str], deque[tuple[float, int]]] = {}
        self._cooldowns: dict[tuple[str, str, str], float] = {}
        self._slots: dict[str, asyncio.Semaphore] = {}
        self._in_flight: dict[str, int] = {}
        self._warned_unknown_pairs: set[tuple[str, str]] = set()
        self._day_counts: dict[tuple[str, str, str, str], list[int]] = {}
        # Events set when a bucket's capacity is freed (refund) so RPM
        # waiters are promptly woken instead of sleeping to the window edge.
        self._wake_events: dict[tuple[str, str, str], asyncio.Event] = {}
        # Buckets whose initial debit was durably committed to the database.
        # Settlement/refund only touches DB rows for committed debits, so a
        # failed initial write preserves historical usage.
        self._committed_debits: set[tuple[str, str, str, str]] = set()
        # Client usage is task-local rather than process-wide mutable state.
        self._snapshot: ContextVar[dict[tuple[str, str, str, str], tuple[int, int]]] = (
            ContextVar(
                f"assembly_quota_snapshot_{id(self)}",
                default={},  # noqa: B039 — read-only default; replaced via set()/reset()
            )
        )

    # ── internal helpers ─────────────────────────────────────────────

    def _lookup(self, provider: str, model_id: str) -> tuple[Any, str, str]:
        """(limits, scope, bucket) for one catalog model.

        Unknown (provider, model) pairs fail open (None limits = no
        windows): quota must never break runs — routing only ever emits
        catalog models, so anything else is a test double or a custom
        provider outside the catalog.
        """
        try:
            limits = self._config.limits_of(provider, model_id)
            scope = self._config.scope_of(provider, model_id)
        except (KeyError, AttributeError):
            if (provider, model_id) not in self._warned_unknown_pairs:
                self._warned_unknown_pairs.add((provider, model_id))
                logger.warning(
                    f"Quota   │ unknown (provider, model) pair "
                    f"{provider}/{model_id} — no limits enforced (fail-open)"
                )
            return None, "model", model_id
        bucket = model_id if scope == "model" else ACCOUNT_BUCKET
        return limits, scope, bucket

    @staticmethod
    def _int_or_none(value: Any) -> int | None:
        """An enforceable int limit, or None for null/"unlimited"."""
        if isinstance(value, bool):
            return None
        return value if isinstance(value, int) else None

    def _prune(self, provider: str, key_id: str, bucket: str, now: float) -> None:
        calls = self._minute_calls.setdefault((provider, key_id, bucket), deque())
        while calls and calls[0] <= now - self._window:
            calls.popleft()
        tokens = self._minute_tokens.setdefault((provider, key_id, bucket), deque())
        while tokens and tokens[0][0] <= now - self._window:
            tokens.popleft()

    def _cooldown_left(self, provider: str, key_id: str, model_id: str) -> float:
        return max(
            0.0,
            self._cooldowns.get((provider, key_id, model_id), 0.0) - time.monotonic(),
        )

    def _session(self) -> Any:
        from src.core.config import settings

        if settings.is_web:
            raise RuntimeError("stateless web: no database session")
        if self._session_factory is not None:
            return self._session_factory()
        from src.database.base import SessionLocal

        return SessionLocal()

    # ── client usage snapshot (stateless web) ────────────────────────
    # The browser tracks daily usage in IndexedDB and sends it with each
    # run. The limiter takes max(in-memory, snapshot) per bucket, so a
    # restarted server never under-counts a key it cannot see.

    def set_usage_snapshot(
        self, entries: Any, *, owner_key_ids: dict[str, str] | None = None
    ) -> Token:
        """Bind client usage to this async request and the provider keys it supplied.

        Client entries omit fingerprints, so only provider/model entries tied to
        fingerprints from this request are accepted. Snapshots are advisory lower
        bounds; server-memory/database counters remain independently authoritative.
        """
        # Include source model in the key so account-scope buckets can sum usage
        # across distinct models while duplicate entries cannot amplify a model.
        merged: dict[tuple[str, str, str, str], tuple[int, int]] = {}
        owner_key_ids = owner_key_ids or {}
        for entry in entries or []:
            try:
                if isinstance(entry, dict):
                    provider = str(entry.get("provider", ""))
                    model = str(entry.get("model", ""))
                    count = max(0, int(entry.get("count", 0) or 0))
                    tokens = max(0, int(entry.get("tokens", 0) or 0))
                else:
                    provider = str(getattr(entry, "provider", ""))
                    model = str(getattr(entry, "model", ""))
                    count = max(0, int(getattr(entry, "count", 0) or 0))
                    tokens = max(0, int(getattr(entry, "tokens", 0) or 0))
            except (TypeError, ValueError, OverflowError):
                continue
            key_id = owner_key_ids.get(provider)
            if not provider or not model or not key_id:
                continue
            limits, _scope, bucket = self._lookup(provider, model)
            if limits is None:
                continue
            rpd = self._int_or_none(limits.rpd)
            tpd = self._int_or_none(limits.tpd)
            # Guard against unbounded browser values. Where catalog limits exist,
            # those documented provider budgets provide the upper bound.
            count = min(count, rpd) if rpd is not None else min(count, 100_000)
            tokens = min(tokens, tpd) if tpd is not None else min(tokens, 100_000_000)
            snapshot_key = (provider, key_id, bucket, model)
            previous = merged.get(snapshot_key, (0, 0))
            merged[snapshot_key] = (max(previous[0], count), max(previous[1], tokens))
        return self._snapshot.set(merged)

    def reset_usage_snapshot(self, token: Token) -> None:
        """Restore only the calling task's previous snapshot state."""
        self._snapshot.reset(token)

    def _snapshot_for(self, provider: str, key_id: str, bucket: str) -> tuple[int, int]:
        snap = self._snapshot.get()
        if bucket != ACCOUNT_BUCKET:
            return snap.get((provider, key_id, bucket, bucket), (0, 0))
        # Account-scope quota is shared across models for this provider key.
        entries = [
            counts
            for (p, kid, entry_bucket, _model), counts in snap.items()
            if p == provider and kid == key_id and entry_bucket == ACCOUNT_BUCKET
        ]
        return sum(c for c, _t in entries), sum(t for _c, t in entries)

    def _today_counters(
        self,
        provider: str,
        key_id: str,
        bucket: str,
        *,
        day: str | None = None,
    ) -> tuple[int, int]:
        """(calls, tokens) spent on one UTC day: max(memory, snapshot, DB).

        Web mode has no DB: day-scoped memory + client snapshot only.
        Desktop adds persisted rows. Fail-open: a DB error reads as
        memory+snapshot for the requested UTC day.
        """
        counter_day = day or today_str()
        mem = self._day_counts.get((provider, key_id, bucket, counter_day), [0, 0])
        mem_c, mem_t = mem[0], mem[1]
        snap_c, snap_t = self._snapshot_for(provider, key_id, bucket)
        best_c, best_t = max(mem_c, snap_c), max(mem_t, snap_t)
        try:
            from src.core.config import settings

            if settings.is_web:
                return best_c, best_t
            from src.database.models import QuotaUsage

            db = self._session()
            try:
                row = (
                    db.query(QuotaUsage)
                    .filter(
                        QuotaUsage.provider == provider,
                        QuotaUsage.key_fingerprint == key_id,
                        QuotaUsage.day == counter_day,
                        QuotaUsage.model_id == bucket,
                    )
                    .first()
                )
                if row is None:
                    return best_c, best_t
                return max(best_c, row.count or 0), max(best_t, row.tokens or 0)
            finally:
                db.close()
        except RuntimeError:
            return best_c, best_t
        except Exception as exc:  # noqa: BLE001 — quota must never break runs
            logger.warning(f"Quota   │ day-counter read failed: {exc}")
            return best_c, best_t

    def _record(
        self,
        provider: str,
        key_id: str,
        bucket: str,
        est_tokens: int,
        track_day: bool,
        *,
        day: str | None = None,
    ) -> float:
        now = time.monotonic()
        self._minute_calls.setdefault((provider, key_id, bucket), deque()).append(now)
        if est_tokens > 0:
            self._minute_tokens.setdefault((provider, key_id, bucket), deque()).append(
                (now, est_tokens)
            )
        if not track_day:
            return now
        # Admission and debit share the same UTC date, even at midnight.
        counter_day = day or today_str()
        slot = self._day_counts.setdefault(
            (provider, key_id, bucket, counter_day), [0, 0]
        )
        slot[0] += 1
        slot[1] += max(0, est_tokens)
        try:
            from src.core.config import settings

            if settings.is_web:
                return now
            from src.database.models import QuotaUsage

            db = self._session()
            try:
                row = (
                    db.query(QuotaUsage)
                    .filter(
                        QuotaUsage.provider == provider,
                        QuotaUsage.key_fingerprint == key_id,
                        QuotaUsage.day == counter_day,
                        QuotaUsage.model_id == bucket,
                    )
                    .first()
                )
                if row is None:
                    row = QuotaUsage(
                        provider=provider,
                        key_fingerprint=key_id,
                        day=counter_day,
                        model_id=bucket,
                    )
                    db.add(row)
                row.count = (row.count or 0) + 1
                row.tokens = (row.tokens or 0) + max(0, est_tokens)
                db.commit()
                # Mark this debit as durably committed so later settlement or
                # refund may adjust this row. Distinguish from the cleanup
                # commit below, which must not make a failed debit look committed.
                self._committed_debits.add((provider, key_id, bucket, counter_day))
                # Drop rows older than yesterday; fingerprints rotate anyway.
                cutoff = (datetime.now(UTC).date() - timedelta(days=2)).isoformat()
                db.query(QuotaUsage).filter(QuotaUsage.day < cutoff).delete()
                db.commit()
            finally:
                db.close()
        except Exception as exc:  # noqa: BLE001 — quota must never break runs
            logger.warning(f"Quota   │ day-counter write failed: {exc}")
        return now

    def _refund_call(
        self,
        provider: str,
        key_id: str,
        bucket: str,
        recorded_ts: float,
        track_day: bool,
        day: str,
    ) -> None:
        """Remove a call reservation that never reached the provider."""
        wake_key = (provider, key_id, bucket)
        q = self._minute_calls.get(wake_key)
        if q:
            updated = deque()
            removed = False
            for ts in q:
                if not removed and ts == recorded_ts:
                    removed = True
                else:
                    updated.append(ts)
            self._minute_calls[wake_key] = updated
            # Wake any RPM waiter blocked on this bucket: capacity is free now.
            event = self._wake_events.get(wake_key)
            if event is not None:
                event.set()
        if not track_day:
            return
        counter_day = day or today_str()
        slot = self._day_counts.get((provider, key_id, bucket, counter_day))
        if slot is not None:
            slot[0] = max(0, slot[0] - 1)
        # Only refund a DB row whose initial debit was durably committed; a
        # failed initial write must leave historical usage intact.
        if (provider, key_id, bucket, counter_day) not in self._committed_debits:
            return
        try:
            from src.core.config import settings

            if settings.is_web:
                return
            from src.database.models import QuotaUsage

            db = self._session()
            try:
                row = (
                    db.query(QuotaUsage)
                    .filter(
                        QuotaUsage.provider == provider,
                        QuotaUsage.key_fingerprint == key_id,
                        QuotaUsage.day == counter_day,
                        QuotaUsage.model_id == bucket,
                    )
                    .first()
                )
                if row is not None:
                    row.count = max(0, (row.count or 0) - 1)
                    db.commit()
            finally:
                db.close()
        except Exception as exc:  # noqa: BLE001 — quota must never break runs
            logger.warning(f"Quota   │ day-counter call refund failed: {exc}")

    def _adjust_tokens(
        self,
        provider: str,
        key_id: str,
        bucket: str,
        recorded_ts: float,
        est_tokens: int,
        actual_tokens: int,
        track_day: bool,
        day: str,
    ) -> None:
        """Replace an upfront token reservation with actual usage (or 0 on failure)."""
        if est_tokens == actual_tokens:
            return
        tokens_q = self._minute_tokens.get((provider, key_id, bucket))
        if tokens_q:
            updated = deque()
            replaced = False
            for ts, val in tokens_q:
                if not replaced and ts == recorded_ts and val == est_tokens:
                    replaced = True
                    if actual_tokens > 0:
                        updated.append((ts, actual_tokens))
                else:
                    updated.append((ts, val))
            self._minute_tokens[(provider, key_id, bucket)] = updated
        if not track_day:
            return
        delta = actual_tokens - est_tokens
        counter_day = day or today_str()
        slot = self._day_counts.get((provider, key_id, bucket, counter_day))
        if slot is not None:
            slot[1] = max(0, slot[1] + delta)
        # Only settle against a DB row whose initial debit committed; a failed
        # initial write preserves historical usage instead of corrupting it.
        if (provider, key_id, bucket, counter_day) not in self._committed_debits:
            return
        try:
            from src.core.config import settings

            if settings.is_web:
                return
            from src.database.models import QuotaUsage

            db = self._session()
            try:
                row = (
                    db.query(QuotaUsage)
                    .filter(
                        QuotaUsage.provider == provider,
                        QuotaUsage.key_fingerprint == key_id,
                        QuotaUsage.day == counter_day,
                        QuotaUsage.model_id == bucket,
                    )
                    .first()
                )
                if row is not None:
                    row.tokens = max(0, (row.tokens or 0) + delta)
                    db.commit()
            finally:
                db.close()
        except Exception as exc:  # noqa: BLE001 — quota must never break runs
            logger.warning(f"Quota   │ day-counter settle failed: {exc}")

    def bucket_load(self, provider: str, key_id: str, model_id: str) -> tuple[int, int]:
        """Current sliding-window (calls, tokens) load for routing load spread."""
        if not key_id:
            return (0, 0)
        _limits, _scope, bucket = self._lookup(provider, model_id)
        self._prune(provider, key_id, bucket, time.monotonic())
        calls = len(self._minute_calls.get((provider, key_id, bucket), deque()))
        tokens = sum(
            t for _, t in self._minute_tokens.get((provider, key_id, bucket), deque())
        )
        return (calls, tokens)

    def _check_daily_quota(
        self,
        provider: str,
        key_id: str,
        bucket: str,
        est_tokens: int,
        *,
        rpd: int | None,
        tpd: int | None,
        day: str,
    ) -> None:
        """Reject a daily reservation that would exceed a known UTC-day cap.

        Call before quota waits and again immediately before _record. This
        method is synchronous so the final check and debit can be atomic
        with respect to other coroutines on this event loop.
        """
        if rpd is None and tpd is None:
            return
        used_calls, used_tokens = self._today_counters(
            provider, key_id, bucket, day=day
        )
        if rpd is not None and used_calls >= rpd:
            raise QuotaExhausted(provider, key_id, "daily quota spent")
        if tpd is not None and used_tokens + est_tokens > tpd:
            raise QuotaExhausted(
                provider,
                key_id,
                f"daily token budget spent ({used_tokens} of {tpd} "
                "tokens used) — try tomorrow or a smaller max_tokens",
            )

    def _slot_for(self, provider: str) -> asyncio.Semaphore:
        slot = self._slots.get(provider)
        if slot is None:
            slot = asyncio.Semaphore(self._max_in_flight)
            self._slots[provider] = slot
        return slot

    def _release_slot(self, provider: str) -> None:
        self._in_flight[provider] = max(0, self._in_flight.get(provider, 1) - 1)

    async def _wait_for_room(
        self,
        used: int,
        limit: int,
        provider: str,
        key_id: str,
        bucket: str,
        deadline: float,
        what: str,
    ) -> None:
        """Sleep until the sliding window frees a slot, or raise on timeout.

        A refund frees capacity before the oldest call's expiry; wake waiters
        via a per-bucket event so refunded capacity is promptly available
        instead of sleeping to the window edge. The deadline is always
        rechecked on every iteration.
        """
        wake_key = (provider, key_id, bucket)
        event = self._wake_events.setdefault(wake_key, asyncio.Event())
        while used >= limit:
            now = time.monotonic()
            if now >= deadline:
                raise QuotaExhausted(provider, key_id, f"{what} window full")
            calls = self._minute_calls.get((provider, key_id, bucket), deque())
            wake_at = (calls[0] + self._window) if calls else now
            sleep_for = max(0.0, min(wake_at - now, deadline - now) + 0.05)
            woke = False
            try:
                woke = await asyncio.wait_for(event.wait(), timeout=sleep_for)
            except TimeoutError:
                woke = False
            if woke:
                event.clear()
            self._prune(provider, key_id, bucket, time.monotonic())
            calls = self._minute_calls.get((provider, key_id, bucket), deque())
            used = len(calls)

    # ── public API ───────────────────────────────────────────────────

    async def acquire(
        self, provider: str, key_id: str, model_id: str, est_tokens: int = 0
    ) -> QuotaLease:
        """Take a concurrency slot + record usage. Waits on full windows
        (bounded by max_wait_seconds), raises QuotaExhausted on cooldown,
        spent daily quota, or wait timeout. A single request estimated
        above the model's tpm is rejected before sending. Use as
        `async with await limiter.acquire(...)`."""
        now = time.monotonic()
        left = self._cooldown_left(provider, key_id, model_id)
        if left > 0:
            raise QuotaExhausted(provider, key_id, "cooling down", retry_after=left)
        limits, _scope, bucket = self._lookup(provider, model_id)
        rpm = self._int_or_none(limits.rpm) if limits is not None else None
        rpd = self._int_or_none(limits.rpd) if limits is not None else None
        tpm = self._int_or_none(limits.tpm) if limits is not None else None
        tpd = self._int_or_none(limits.tpd) if limits is not None else None
        if tpm is not None and est_tokens > tpm:
            raise QuotaExhausted(
                provider,
                key_id,
                f"estimated {est_tokens} tokens exceed the {model_id} "
                f"tpm limit of {tpm} — reduce max_tokens",
            )
        if tpd is not None and est_tokens > tpd:
            raise QuotaExhausted(
                provider,
                key_id,
                f"estimated {est_tokens} tokens exceed the {model_id} "
                f"daily token budget of {tpd} — reduce max_tokens",
            )
        admission_day = today_str()
        self._check_daily_quota(
            provider,
            key_id,
            bucket,
            est_tokens,
            rpd=rpd,
            tpd=tpd,
            day=admission_day,
        )
        deadline = now + self._max_wait
        if rpm is not None:
            self._prune(provider, key_id, bucket, now)
            used = len(self._minute_calls.get((provider, key_id, bucket), deque()))
            await self._wait_for_room(
                used, rpm, provider, key_id, bucket, deadline, "rpm"
            )
        if tpm is not None and est_tokens > 0:
            self._prune(provider, key_id, bucket, time.monotonic())
            spent = sum(
                t
                for _, t in self._minute_tokens.get((provider, key_id, bucket), deque())
            )
            while spent + est_tokens > tpm and time.monotonic() < deadline:
                await asyncio.sleep(0.5)
                self._prune(provider, key_id, bucket, time.monotonic())
                spent = sum(
                    t
                    for _, t in self._minute_tokens.get(
                        (provider, key_id, bucket), deque()
                    )
                )
            if spent + est_tokens > tpm:
                raise QuotaExhausted(provider, key_id, "tpm window full")
        # A cooldown may have landed while waiting: re-check before recording.
        left = self._cooldown_left(provider, key_id, model_id)
        if left > 0:
            raise QuotaExhausted(provider, key_id, "cooling down", retry_after=left)
        slot = self._slot_for(provider)
        await slot.acquire()
        try:
            self._in_flight[provider] = self._in_flight.get(provider, 0) + 1
            # The semaphore wait above may have let another request spend the
            # remaining daily quota. Recheck and debit synchronously with no
            # await between them, using one UTC day for both operations.
            reservation_day = today_str()
            self._check_daily_quota(
                provider,
                key_id,
                bucket,
                est_tokens,
                rpd=rpd,
                tpd=tpd,
                day=reservation_day,
            )
            track_day = rpd is not None or tpd is not None
            recorded_ts = self._record(
                provider,
                key_id,
                bucket,
                est_tokens,
                track_day,
                day=reservation_day,
            )
        except BaseException:
            # A cancellation landing here must not leak the semaphore permit
            # or the in-flight counter (today: no await sits between acquire
            # and return, so this is defense-in-depth for future edits).
            self._in_flight[provider] = max(0, self._in_flight.get(provider, 1) - 1)
            slot.release()
            raise
        return QuotaLease(
            self,
            provider,
            slot,
            key_id=key_id,
            bucket=bucket,
            recorded_ts=recorded_ts,
            est_tokens=est_tokens,
            track_day=track_day,
            day=reservation_day,
        )

    def report_429(
        self,
        provider: str,
        key_id: str,
        model_id: str,
        retry_after: float | None = None,
    ) -> None:
        """Put one model on cooldown after a 429. Names only are ever logged.

        Only the model's cooldown is set (honoring Retry-After): bucket
        windows are neither consumed nor reset, so sibling models on an
        account-scope key keep serving.
        """
        wait = (
            retry_after if retry_after and retry_after > 0 else DEFAULT_COOLDOWN_SECONDS
        )
        self._cooldowns[(provider, key_id, model_id)] = time.monotonic() + min(
            wait, MAX_COOLDOWN_SECONDS
        )
        logger.info(
            f"Quota   │ {provider}/{model_id} cooling down "
            f"for {min(wait, MAX_COOLDOWN_SECONDS):.0f}s"
        )

    def is_exhausted(self, provider: str, key_id: str, model_id: str) -> bool:
        """True when a model must be skipped: cooling down or bucket spent.
        A full per-minute window is transient (acquire waits), not exhaustion."""
        if self._cooldown_left(provider, key_id, model_id) > 0:
            return True
        try:
            limits, _scope, bucket = self._lookup(provider, model_id)
        except KeyError:
            return True
        if limits is None:
            return False
        rpd = self._int_or_none(limits.rpd)
        tpd = self._int_or_none(limits.tpd)
        if rpd is None and tpd is None:
            return False
        used_calls, used_tokens = self._today_counters(provider, key_id, bucket)
        return (rpd is not None and used_calls >= rpd) or (
            tpd is not None and used_tokens >= tpd
        )

    def remaining(self, provider: str, key_id: str, model_id: str) -> dict[str, Any]:
        """Remaining capacity snapshot for one model for planner/status views."""
        now = time.monotonic()
        try:
            limits, scope, bucket = self._lookup(provider, model_id)
        except KeyError:
            limits, scope, bucket = None, "model", model_id
        if limits is None:
            return {
                "rpm_limit": None,
                "rpm_remaining": None,
                "tpm_limit": None,
                "tpm_remaining": None,
                "rpd_limit": None,
                "rpd_remaining": None,
                "tpd_limit": None,
                "tpd_remaining": None,
                "cooldown_seconds": 0.0,
                "in_flight": self._in_flight.get(provider, 0),
                "scope": "model",
                "model": model_id,
            }
        self._prune(provider, key_id, bucket, now)
        rpm = self._int_or_none(limits.rpm)
        tpm = self._int_or_none(limits.tpm)
        rpd = self._int_or_none(limits.rpd)
        tpd = self._int_or_none(limits.tpd)
        out: dict[str, Any] = {
            "rpm_limit": None,
            "rpm_remaining": None,
            "tpm_limit": None,
            "tpm_remaining": None,
            "rpd_limit": None,
            "rpd_remaining": None,
            "tpd_limit": None,
            "tpd_remaining": None,
            "cooldown_seconds": round(
                self._cooldown_left(provider, key_id, model_id), 1
            ),
            "in_flight": self._in_flight.get(provider, 0),
            "scope": scope,
            "model": model_id,
        }
        if rpm is not None:
            out["rpm_limit"] = rpm
            out["rpm_remaining"] = max(
                0,
                rpm - len(self._minute_calls.get((provider, key_id, bucket), deque())),
            )
        if tpm is not None:
            spent = sum(
                t
                for _, t in self._minute_tokens.get((provider, key_id, bucket), deque())
            )
            out["tpm_limit"] = tpm
            out["tpm_remaining"] = max(0, tpm - spent)
        if rpd is not None:
            used_calls, _ = self._today_counters(provider, key_id, bucket)
            out["rpd_limit"] = rpd
            out["rpd_remaining"] = max(0, rpd - used_calls)
        if tpd is not None:
            _, used_tokens = self._today_counters(provider, key_id, bucket)
            out["tpd_limit"] = tpd
            out["tpd_remaining"] = max(0, tpd - used_tokens)
        return out

    def reset(self) -> None:
        """Drop in-memory windows, cooldowns, day counts and current-task snapshot."""
        self._minute_calls.clear()
        self._minute_tokens.clear()
        self._cooldowns.clear()
        self._slots.clear()
        self._in_flight.clear()
        self._day_counts.clear()
        self._snapshot.set({})


_limiter: QuotaLimiter | None = None


def get_limiter(**kwargs: Any) -> QuotaLimiter:
    """Process-wide limiter shared by router, providers, and status views."""
    global _limiter
    if _limiter is None:
        _limiter = QuotaLimiter(**kwargs)
    return _limiter
