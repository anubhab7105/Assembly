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
    providers: list[ProviderFreshness] = Field(default_factory=list)

    @property
    def stale_providers(self) -> list[str]:
        """Provider ids whose enabled metadata is not safe to plan with."""
        return [
            p.provider_id
            for p in self.providers
            if p.enabled and p.state != STATE_FRESH
        ]


def _classify_state(
    spec: ProviderSpec,
    issue: str | None,
    *,
    today: date,
    max_age_days: int,
) -> str:
    """Map a provider to one freshness state without duplicating policy.

    The authoritative pass/fail verdict comes from provider_limits_issue;
    this only labels *why* it failed so the UI can say missing vs stale
    vs incomplete instead of a single generic warning.
    """
    if not spec.enabled:
        return STATE_DISABLED
    if issue is None:
        return STATE_FRESH
    if spec.quota_source is None or spec.quota_last_verified is None:
        return STATE_MISSING
    if spec.quota_last_verified > today:
        return STATE_INVALID
    expires_on = spec.quota_last_verified + timedelta(days=max_age_days)
    if today > expires_on:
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
        issue = (
            provider_limits_issue(
                provider_id, spec, today=current, max_age_days=max_age_days
            )
            if spec.enabled
            else None
        )
        state = _classify_state(
            spec, issue, today=current, max_age_days=max_age_days
        )
        expires_on = (
            spec.quota_last_verified + timedelta(days=max_age_days)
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

    async def run_sweep(self) -> FreshnessSweep:
        """Run one freshness pass and record/report the result."""
        sweep = sweep_freshness(self._load_config())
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
            except (FileNotFoundError, ValueError, TypeError) as exc:
                # Catalog trouble is a degraded-check problem, not a
                # reason to kill the scheduler: retry on the next tick.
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
