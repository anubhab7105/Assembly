"""Assembly — quota-metadata freshness status (GET /api/providers/freshness).

Read-only: reports each provider's static quota-metadata freshness
(fresh/stale/missing/invalid/incomplete/disabled), the evidence
(source, verified date, expiry) and the provider's declared
verification capabilities. Never returns key material — it reads
models.yaml and in-process scheduler state only.
"""

from datetime import UTC, datetime, time, timedelta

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
    #: Absolute UTC instant (ISO 8601) of the server's *next* calendar
    #: midnight — the boundary at which ``date.today()`` flips
    #: server-side. Computed with the server's own timezone rules, not
    #: a UTC offset captured at request time, so a DST transition
    #: between now and midnight is handled by the zone database and
    #: clients never re-derive a stale boundary (CodeRabbit review).
    next_midnight_utc: str
    stale_providers: list[str]
    providers_by_state: ProvidersByState
    family_headroom: FamilyHeadroom
    providers: list[FreshnessProvider]
    scheduler: SchedulerStatus


def _next_server_midnight() -> datetime:
    """Absolute UTC instant of the server's next calendar midnight.

    ``datetime.combine`` on the server's own tzinfo resolves tomorrow's
    midnight with the zone's rules (DST-aware where the platform
    provides a zone database), so the boundary never has to be
    re-derived by clients from a UTC offset that can go stale across a
    DST transition.
    """
    now = datetime.now().astimezone()
    midnight = datetime.combine(
        now.date() + timedelta(days=1),
        time.min,
        tzinfo=now.tzinfo,
    )
    return midnight.astimezone(UTC)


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
        next_midnight_utc=_next_server_midnight().isoformat(),
        stale_providers=sweep.stale_providers,
        providers_by_state=sweep.providers_by_state,
        family_headroom=sweep.family_headroom,
        providers=providers,
        scheduler=scheduler_status,
    )
