"""Assembly — quota-metadata freshness sweep and background scheduler.

Issue #39 scope B: the backend itself must notice when a provider's
quota metadata is missing, invalid or too old to trust for capacity
planning — at startup (without blocking it) and periodically while the
application is active (with jitter so checks never burst).

The sweep only *observes and reports* the static catalog (models.yaml).
It never edits the file and never invents limits: refreshing stale
metadata is an operator action recorded as a reviewed configuration
change, not a silent runtime rewrite (scope D.1/D.6). The scheduler is
deliberately lightweight asyncio — no external service, no database,
no network calls; it reuses the shared staleness policy from
src/providers/config.py so the router, catalog and this module can
never disagree about what "fresh" means.
"""

from __future__ import annotations

import asyncio
import random
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any

from pydantic import BaseModel, Field

from src.core.logging_config import logger
from src.providers.config import (
    QUOTA_METADATA_MAX_AGE_DAYS,
    ModelsConfig,
    ProviderSpec,
    load_models_config,
    provider_limits_issue,
)

#: Re-check metadata every 24h while the backend is running (scope B.3).
DEFAULT_REFRESH_INTERVAL_HOURS = 24.0
#: ±10% jitter on the interval so periodic checks never fire in bursts.
DEFAULT_REFRESH_JITTER = 0.1

#: Readiness states exposed to the frontend (scope E.2 vocabulary).
STATE_FRESH = "fresh"
STATE_STALE = "stale"
STATE_MISSING = "missing"
STATE_INVALID = "invalid"
STATE_INCOMPLETE = "incomplete"
STATE_DISABLED = "disabled"


class ProviderFreshness(BaseModel):
    """One provider's static quota-metadata freshness verdict."""

    provider_id: str
    enabled: bool
    state: str
    routable: bool
    quota_source: str | None = None
    quota_last_verified: str | None = None
    stale_after_days: int = QUOTA_METADATA_MAX_AGE_DAYS
    expires_on: str | None = None
    #: Safe, actionable reason (reuses the shared router/catalog policy
    #: text so every surface states the same problem the same way).
    issue: str | None = None


class FreshnessSweep(BaseModel):
    """Result of one freshness pass over the whole catalog."""

    checked_at: datetime
    #: Server calendar date the states were classified against — the
    #: authoritative comparison date for `today > expires_on`. Exposed so
    #: clients mirror the backend's classification instead of guessing
    #: with their own (possibly timezone-skewed) local calendar date.
    classified_on: date
    providers: list[ProviderFreshness] = Field(default_factory=list)

    @property
    def stale_providers(self) -> list[str]:
        """Provider ids whose enabled metadata is not safe to plan with."""
        return [
            p.provider_id
            for p in self.providers
            if p.enabled and p.state != STATE_FRESH
        ]


def _source_is_documented(source: str | None) -> bool:
    """Mirror the shared policy's quota_source validity check exactly.

    See ``_quota_source_is_documented`` logic in src/providers/config.py:
    an HTTPS URL or a documented dashboard location. Kept in sync so the
    freshness classifier and the router/catalog policy can never
    disagree about *why* a source is rejected.
    """
    if source is None:
        return False
    stripped = source.strip()
    return stripped.startswith("https://") or stripped.lower().startswith(
        ("ai studio:", "dashboard:", "provider console:")
    )


def _safe_expiry(verified: date, max_age_days: int) -> date | None:
    """Expiry date when representable; None for extreme dates.

    A schema-valid date such as 9999-12-31 overflows date arithmetic and
    must not fail the whole sweep/endpoint — the shared policy already
    classifies such rows as invalid or stale on its own terms.
    """
    try:
        return verified + timedelta(days=max_age_days)
    except OverflowError:
        return None


def _classify_state(
    spec: ProviderSpec,
    issue: str | None,
    *,
    today: date,
    max_age_days: int,
) -> str:
    """Map a provider to one freshness state without duplicating policy.

    The authoritative pass/fail verdict comes from provider_limits_issue;
    this only labels *why* it failed, in the same order the shared
    policy evaluates (missing source/date, then invalid source/future
    date, then staleness, then missing limit values), so the UI can say
    missing vs invalid vs stale vs incomplete instead of one generic
    warning. ``incomplete`` is reserved for missing limit values.
    """
    if not spec.enabled:
        return STATE_DISABLED
    if issue is None:
        return STATE_FRESH
    # Mirror the shared policy's missing-branch exactly: a None, empty or
    # whitespace-only source is MISSING (add quota_source), not INVALID.
    if (
        not spec.quota_source
        or not spec.quota_source.strip()
        or spec.quota_last_verified is None
    ):
        return STATE_MISSING
    if not _source_is_documented(spec.quota_source):
        return STATE_INVALID
    if spec.quota_last_verified > today:
        return STATE_INVALID
    expires_on = _safe_expiry(spec.quota_last_verified, max_age_days)
    if expires_on is not None and today > expires_on:
        return STATE_STALE
    return STATE_INCOMPLETE


def sweep_freshness(
    config: ModelsConfig,
    *,
    today: date | None = None,
    max_age_days: int = QUOTA_METADATA_MAX_AGE_DAYS,
) -> FreshnessSweep:
    """Classify every catalog provider's quota metadata freshness.

    Pure local computation: config validation only, no network, no keys.
    """
    current = today or date.today()
    providers: list[ProviderFreshness] = []
    for provider_id, spec in config.providers.items():
        if spec.enabled and not spec.models:
            # The shared quota policy only iterates models, so an enabled
            # provider with zero models would otherwise pass validation
            # while contributing no capacity. models.yaml schema does not
            # forbid this shape, so report it explicitly instead of
            # treating skipped validation as success.
            providers.append(
                ProviderFreshness(
                    provider_id=provider_id,
                    enabled=True,
                    state=STATE_INCOMPLETE,
                    routable=False,
                    quota_source=spec.quota_source,
                    quota_last_verified=(
                        spec.quota_last_verified.isoformat()
                        if spec.quota_last_verified is not None
                        else None
                    ),
                    stale_after_days=max_age_days,
                    expires_on=None,
                    issue=(
                        f"NO MODELS CONFIGURED for provider {provider_id!r}: "
                        "add at least one model or set enabled: false"
                    ),
                )
            )
            continue
        issue = (
            provider_limits_issue(
                provider_id, spec, today=current, max_age_days=max_age_days
            )
            if spec.enabled
            else None
        )
        state = _classify_state(spec, issue, today=current, max_age_days=max_age_days)
        expires_on = (
            _safe_expiry(spec.quota_last_verified, max_age_days)
            if spec.quota_last_verified is not None
            else None
        )
        providers.append(
            ProviderFreshness(
                provider_id=provider_id,
                enabled=spec.enabled,
                state=state,
                routable=spec.enabled and issue is None,
                quota_source=spec.quota_source,
                quota_last_verified=(
                    spec.quota_last_verified.isoformat()
                    if spec.quota_last_verified is not None
                    else None
                ),
                stale_after_days=max_age_days,
                expires_on=expires_on.isoformat() if expires_on else None,
                issue=issue,
            )
        )
    return FreshnessSweep(
        checked_at=datetime.now(UTC).replace(microsecond=0),
        classified_on=current,
        providers=providers,
    )


class FreshnessScheduler:
    """Background freshness checker owned by the app lifespan.

    Runs entirely inside the existing local Python backend: one asyncio
    task, no threads, no services, no persistence. Startup never blocks —
    ``start()`` only spawns the task; the first sweep happens inside it.
    """

    def __init__(
        self,
        *,
        interval_hours: float = DEFAULT_REFRESH_INTERVAL_HOURS,
        jitter: float = DEFAULT_REFRESH_JITTER,
        load_config: Callable[[], ModelsConfig] = load_models_config,
        sleep: Callable[[float], Any] = asyncio.sleep,
        rng: Callable[[float, float], float] = random.uniform,
    ) -> None:
        self._interval_hours = interval_hours
        self._jitter = jitter
        self._load_config = load_config
        self._sleep = sleep
        self._rng = rng
        self._task: asyncio.Task[None] | None = None
        self._stopping = False
        #: Last completed sweep (None until the first one finishes).
        self.last_sweep: FreshnessSweep | None = None
        self.sweep_count = 0

    def _next_delay_seconds(self) -> float:
        """Interval plus symmetric jitter, bounded so checks never burst."""
        seconds = self._interval_hours * 3600.0
        spread = seconds * self._jitter
        return seconds + self._rng(-spread, spread)

    @property
    def running(self) -> bool:
        """True only while the background task exists and is unfinished.

        Registration alone is not liveness: a stopped or failed scheduler
        must report False so the UI never shows a dead checker as active.
        """
        return self._task is not None and not self._task.done()

    async def run_sweep(self) -> FreshnessSweep:
        """Run one freshness pass and record/report the result.

        The catalog load is synchronous disk I/O + YAML parsing, so it is
        offloaded off the event loop ("never block the event loop").
        """
        config = await asyncio.to_thread(self._load_config)
        sweep = sweep_freshness(config)
        self.last_sweep = sweep
        self.sweep_count += 1
        for entry in sweep.providers:
            if entry.provider_id in sweep.stale_providers:
                logger.warning(
                    f"Quota metadata not ready for {entry.provider_id!r} "
                    f"(state: {entry.state}): {entry.issue}"
                )
        logger.info(
            "Quota-metadata freshness sweep complete: "
            f"{len(sweep.providers)} providers, "
            f"{len(sweep.stale_providers)} not ready for routing"
        )
        return sweep

    async def _loop(self) -> None:
        while not self._stopping:
            try:
                await self.run_sweep()
            except asyncio.CancelledError:
                raise
            except (OSError, ValueError, TypeError) as exc:
                # Catalog trouble — including unreadable-file OSError
                # variants such as PermissionError — is a degraded-check
                # problem, not a reason to kill the scheduler: retry on
                # the next tick so periodic checks keep running.
                logger.error(f"Quota-metadata freshness sweep failed: {exc}")
            if self._stopping:
                break
            await self._sleep(self._next_delay_seconds())

    def start(self) -> None:
        """Spawn the background loop; never blocks and never sweeps inline."""
        if self._task is not None and not self._task.done():
            return
        self._stopping = False
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        """Cancel the loop and wait for it to unwind (shutdown path)."""
        self._stopping = True
        task = self._task
        self._task = None
        if task is None:
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
