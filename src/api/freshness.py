"""Assembly — quota-metadata freshness status (GET /api/providers/freshness).

Read-only: reports each provider's static quota-metadata freshness
(fresh/stale/missing/invalid/incomplete/disabled), the evidence
(source, verified date, expiry) and the provider's declared
verification capabilities. Never returns key material — it reads
models.yaml and in-process scheduler state only.
"""

from datetime import datetime

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from src.providers.config import (
    QUOTA_METADATA_MAX_AGE_DAYS,
    load_models_config,
)
from src.providers.freshness import (
    DEFAULT_REFRESH_INTERVAL_HOURS,
    DEFAULT_REFRESH_JITTER,
    FreshnessScheduler,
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
    #: Server UTC offset in minutes at classification time — lets
    #: clients compute the server's *current* calendar date exactly
    #: (the date `date.today()` yields server-side) so re-checks fire
    #: at the server's calendar boundary, not an elapsed interval.
    tz_offset_minutes: int
    stale_providers: list[str]
    providers: list[FreshnessProvider]
    scheduler: SchedulerStatus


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
        tz_offset_minutes=int(
            datetime.now().astimezone().utcoffset().total_seconds() // 60
        ),
        stale_providers=sweep.stale_providers,
        providers=providers,
        scheduler=scheduler_status,
    )
