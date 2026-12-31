"""Assembly — quota-metadata freshness status (GET /api/providers/freshness).

Read-only: reports each provider's static quota-metadata freshness
(fresh/stale/missing/invalid/incomplete/disabled), the evidence
(source, verified date, expiry) and the provider's declared
verification capabilities. Never returns key material — it reads
models.yaml and in-process scheduler state only.
"""

from datetime import UTC, date, datetime, time, timedelta, tzinfo

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from src.providers.config import (
    QUOTA_METADATA_MAX_AGE_DAYS,
    load_models_config,
)
from src.providers.freshness import (
    DEFAULT_REFRESH_INTERVAL_HOURS,
    DEFAULT_REFRESH_JITTER,
    FamilyHeadroom,
    FreshnessScheduler,
    ProvidersByState,
    sweep_freshness,
)
from src.providers.verification import (
    ProviderVerificationCapabilities,
    provider_capabilities,
)

router = APIRouter(prefix="/api/providers", tags=["freshness"])

#: Set by the app lifespan (src.main) while the backend runs; None in
#: tests that do not boot the full application.
_scheduler: FreshnessScheduler | None = None


def set_scheduler(scheduler: FreshnessScheduler | None) -> None:
    """Bind the lifespan-owned scheduler so the endpoint can report it."""
    global _scheduler
    _scheduler = scheduler


def get_scheduler() -> FreshnessScheduler | None:
    return _scheduler


class FreshnessProvider(BaseModel):
    """One provider's freshness verdict plus its declared capabilities."""

    provider_id: str
    enabled: bool
    state: str
    routable: bool
    families: list[str] = Field(default_factory=list)
    quota_source: str | None = None
    quota_last_verified: str | None = None
    stale_after_days: int = QUOTA_METADATA_MAX_AGE_DAYS
    expires_on: str | None = None
    issue: str | None = None
    capabilities: ProviderVerificationCapabilities


class SchedulerStatus(BaseModel):
    """Background freshness-scheduler visibility for the UI."""

    running: bool
    refresh_interval_hours: float = DEFAULT_REFRESH_INTERVAL_HOURS
    refresh_jitter: float = DEFAULT_REFRESH_JITTER
    sweep_count: int = 0
    last_sweep_at: str | None = None


class FreshnessResponse(BaseModel):
    checked_at: str
    #: Server calendar date the states were classified with (ISO date) —
    #: lets clients reuse the backend's own comparison date for expiry
    #: checks instead of their local clock (timezone-skew safety).
    classified_on: str
    #: Absolute UTC instant (ISO 8601) of the server's first midnight
    #: *after the classification date* — the boundary at which
    #: ``date.today()`` flips past the classified day server-side.
    #: Derived from the sweep's own ``classified_on`` (not the request
    #: clock), so a response that crossed midnight mid-request carries an
    #: already-passed boundary and clients can re-check immediately; and
    #: resolved with the server's zone rules at the target instant (not
    #: a fixed offset captured now), so a DST transition at local
    #: midnight cannot misplace it (CodeRabbit/codex reviews).
    next_midnight_utc: str
    stale_providers: list[str]
    providers_by_state: ProvidersByState
    family_headroom: FamilyHeadroom
    providers: list[FreshnessProvider]
    scheduler: SchedulerStatus


def _next_server_midnight(after: date, tz: tzinfo | None = None) -> datetime:
    """UTC instant when the server's local calendar first passes ``after``.

    Two review findings are addressed here:

    * **Derived from the classification date, not ``now``** (CodeRabbit):
      a request that spans the server's midnight would otherwise pair
      yesterday's classified states with the midnight of *tomorrow*,
      leaving stale verdicts displayed for almost a day. Anchoring to
      the classified date means such a response carries a boundary that
      has already passed, which clients treat as "re-check now".
    * **Resolved with the server's zone rules at the target instant**
      (codex): ``datetime.now().astimezone().tzinfo`` is a fixed-offset
      tzinfo, so ``datetime.combine`` on it freezes the pre-transition
      offset around a DST shift at local midnight (e.g.
      America/Santiago). Instead the boundary is bisected with
      ``astimezone`` — which applies the zone's DST rules per
      instant — so a nonexistent midnight (spring-forward) resolves to
      the transition instant, and a repeated one (fall-back) to the
      first instant of the new day.

    ``tz`` defaults to the server's OS zone (``astimezone(None)`` is the
    platform lookup, exactly what the endpoint needs); an injected
    ``ZoneInfo`` exists so the regression tests can pin a
    DST-transitioning zone deterministically instead of relying on the
    build machine's local zone.

    The result carries second resolution and no microseconds, matching
    the sweep's own ``checked_at`` precision.
    """
    target = after + timedelta(days=1)
    now_off = datetime.now(UTC).astimezone(tz).utcoffset() or timedelta(0)
    # Bracket the boundary around the current-offset estimate. Real zone
    # transitions shift offsets by at most 2h, so ±3h spans the first
    # instant of the target day; the expansion loops below still repair
    # the bracket if that assumption is ever violated. ``astimezone(tz)``
    # with no target zone consults the OS's rules for *that* instant, a
    # ZoneInfo consults its own — both resolve the target date's rules.
    lo = datetime.combine(target, time.min, tzinfo=UTC) - now_off - timedelta(hours=3)
    while lo.astimezone(tz).date() >= target:
        lo -= timedelta(hours=3)
    hi = lo + timedelta(hours=3)
    for _ in range(16):
        if hi.astimezone(tz).date() >= target:
            break
        hi += timedelta(hours=3)
    else:
        # A zone that jumps a whole day past the bracket (none known)
        # degrades to the fixed-offset estimate rather than looping.
        return (datetime.combine(target, time.min, tzinfo=UTC) - now_off).replace(
            microsecond=0
        )
    # Bisect to the first instant (second resolution) whose local date
    # is the target day: that is when ``date.today()`` server-side first
    # yields a date past ``after``.
    while hi - lo > timedelta(seconds=1):
        mid = lo + (hi - lo) / 2
        if mid.astimezone(tz).date() < target:
            lo = mid
        else:
            hi = mid
    return hi.replace(microsecond=0)


@router.get("/freshness")
def provider_freshness_status() -> FreshnessResponse:
    """Freshness of static quota metadata for every catalog provider."""
    try:
        config = load_models_config()
    except (OSError, ValueError, TypeError):
        # OSError covers missing/unreadable-file variants (including
        # PermissionError); the endpoint degrades to 503 instead of a 500.
        raise HTTPException(
            status_code=503,
            detail="Server catalog is unavailable; try again.",
        ) from None
    sweep = sweep_freshness(config)
    scheduler = get_scheduler()
    scheduler_status = SchedulerStatus(
        # Liveness, not registration: a stopped or failed scheduler
        # reports False so the UI never shows a dead checker as active.
        running=scheduler.running if scheduler else False,
        sweep_count=scheduler.sweep_count if scheduler else 0,
        last_sweep_at=(
            scheduler.last_sweep.checked_at.isoformat()
            if scheduler and scheduler.last_sweep
            else None
        ),
    )
    providers = [
        FreshnessProvider(
            **entry.model_dump(),
            capabilities=provider_capabilities(entry.provider_id),
        )
        for entry in sweep.providers
    ]
    return FreshnessResponse(
        checked_at=sweep.checked_at.isoformat(),
        classified_on=sweep.classified_on.isoformat(),
        next_midnight_utc=_next_server_midnight(sweep.classified_on).isoformat(),
        stale_providers=sweep.stale_providers,
        providers_by_state=sweep.providers_by_state,
        family_headroom=sweep.family_headroom,
        providers=providers,
        scheduler=scheduler_status,
    )
