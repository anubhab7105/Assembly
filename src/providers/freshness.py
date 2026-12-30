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
from datetime import UTC, date, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from src.core.logging_config import logger
from src.providers.config import (
    METADATA_FAILURE_STATES,
    QUOTA_METADATA_MAX_AGE_DAYS,
    STATE_DISABLED,
    STATE_FRESH,
    STATE_INCOMPLETE,
    STATE_INVALID,
    STATE_MISSING,
    STATE_STALE,
    ModelsConfig,
    ProviderSpec,
    classify_provider_limits_state,
    format_metadata_exclusion_summary,
    load_models_config,
    provider_limits_issue,
    safe_quota_expiry,
)
from src.providers.router import (
    CORE_DIVERSITY_ROLES,
    FAMILY_GATE_THRESHOLDS,
    MIN_FAMILIES_TO_START,
)

#: Re-check metadata every 24h while the backend is running (scope B.3).
DEFAULT_REFRESH_INTERVAL_HOURS = 24.0
#: ±10% jitter on the interval so periodic checks never fire in bursts.
DEFAULT_REFRESH_JITTER = 0.1

__all__ = [
    "DEFAULT_REFRESH_INTERVAL_HOURS",
    "DEFAULT_REFRESH_JITTER",
    "STATE_DISABLED",
    "STATE_FRESH",
    "STATE_INCOMPLETE",
    "STATE_INVALID",
    "STATE_MISSING",
    "STATE_STALE",
    "FamilyHeadroom",
    "FreshnessScheduler",
    "FreshnessSweep",
    "ProviderFreshness",
    "ProvidersByState",
    "sweep_freshness",
]


class ProviderFreshness(BaseModel):
    """One provider's static quota-metadata freshness verdict."""

    provider_id: str
    enabled: bool
    state: str
    routable: bool
    families: list[str] = Field(default_factory=list)
    quota_source: str | None = None
    quota_last_verified: str | None = None
    stale_after_days: int = QUOTA_METADATA_MAX_AGE_DAYS
    expires_on: str | None = None
    #: Safe, actionable reason (reuses the shared router/catalog policy
    #: text so every surface states the same problem the same way).
    issue: str | None = None


class ProvidersByState(BaseModel):
    """Catalog providers grouped by quota-metadata readiness state."""

    fresh: list[str] = Field(default_factory=list)
    stale: list[str] = Field(default_factory=list)
    missing: list[str] = Field(default_factory=list)
    invalid: list[str] = Field(default_factory=list)
    incomplete: list[str] = Field(default_factory=list)
    disabled: list[str] = Field(default_factory=list)


class FamilyHeadroom(BaseModel):
    """Routable solver/critic model-family headroom across the static catalog."""

    level: Literal["OK", "WARN", "BLOCKED"]
    families_ready: list[str] = Field(default_factory=list)
    families_count: int = 0
    routable_providers_count: int = 0
    roles_ready: list[str] = Field(default_factory=list)
    missing_roles: list[str] = Field(default_factory=list)
    minimum_families: int = MIN_FAMILIES_TO_START
    recommended_families: int = FAMILY_GATE_THRESHOLDS["ok"]
    headroom_above_minimum: int = 0
    low_headroom: bool = False
    blocked: bool = False
    warning: str | None = None
    reasons: list[str] = Field(default_factory=list)


class FreshnessSweep(BaseModel):
    """Result of one freshness pass over the whole catalog."""

    checked_at: datetime
    #: Server calendar date the states were classified against — the
    #: authoritative comparison date for `today > expires_on`. Exposed so
    #: clients mirror the backend's classification instead of guessing
    #: with their own (possibly timezone-skewed) local calendar date.
    classified_on: date
    providers: list[ProviderFreshness] = Field(default_factory=list)
    providers_by_state: ProvidersByState = Field(default_factory=ProvidersByState)
    family_headroom: FamilyHeadroom = Field(
        default_factory=lambda: FamilyHeadroom(
            level="BLOCKED", low_headroom=True, blocked=True
        )
    )

    @property
    def stale_providers(self) -> list[str]:
        """Provider ids whose enabled metadata is not safe to plan with."""
        return [
            p.provider_id
            for p in self.providers
            if p.enabled and p.state != STATE_FRESH
        ]


def _core_families(spec: ProviderSpec) -> list[str]:
    """Distinct solver/critic model families declared on a provider (catalog order)."""
    return list(
        dict.fromkeys(
            model.family
            for model in spec.models
            if CORE_DIVERSITY_ROLES.intersection(model.roles)
        )
    )


def _group_providers_by_state(
    providers: list[ProviderFreshness],
) -> ProvidersByState:
    grouped: dict[str, list[str]] = {
        STATE_FRESH: [],
        STATE_STALE: [],
        STATE_MISSING: [],
        STATE_INVALID: [],
        STATE_INCOMPLETE: [],
        STATE_DISABLED: [],
    }
    for entry in providers:
        bucket = grouped.get(entry.state)
        if bucket is not None:
            bucket.append(entry.provider_id)
    return ProvidersByState(**grouped)


def _excluded_for_headroom(
    config: ModelsConfig,
    providers: list[ProviderFreshness],
    *,
    ready_families: set[str],
    required_roles: set[str] | None = None,
    need_more_families: bool = False,
) -> dict[str, list[str]]:
    """Enabled non-fresh providers relevant to a family-headroom gap."""
    excluded: dict[str, list[str]] = {}
    for entry in providers:
        if not entry.enabled or entry.state not in METADATA_FAILURE_STATES:
            continue
        spec = config.providers[entry.provider_id]
        if required_roles is not None:
            covers_missing_role = any(
                required_roles.intersection(model.roles) for model in spec.models
            )
            adds_distinct_family = need_more_families and any(
                CORE_DIVERSITY_ROLES.intersection(model.roles)
                and model.family not in ready_families
                for model in spec.models
            )
            relevant = covers_missing_role or adds_distinct_family
        else:
            relevant = any(
                CORE_DIVERSITY_ROLES.intersection(model.roles)
                and model.family not in ready_families
                for model in spec.models
            )
        if relevant:
            excluded.setdefault(entry.state, []).append(entry.provider_id)
    return excluded


def _evaluate_family_headroom(
    config: ModelsConfig,
    providers: list[ProviderFreshness],
) -> FamilyHeadroom:
    """Compute distinct routable solver/critic family headroom using router rules."""
    families: list[str] = []
    routable_providers: set[str] = set()
    roles_ready: set[str] = set()
    for entry in providers:
        if not entry.routable:
            continue
        spec = config.providers[entry.provider_id]
        for model in spec.models:
            core_roles = CORE_DIVERSITY_ROLES.intersection(model.roles)
            if not core_roles:
                continue
            routable_providers.add(entry.provider_id)
            roles_ready.update(core_roles)
            if model.family not in families:
                families.append(model.family)

    ok_at = FAMILY_GATE_THRESHOLDS["ok"]
    warn_at = FAMILY_GATE_THRESHOLDS["warn"]
    count = len(families)
    missing_roles = sorted(CORE_DIVERSITY_ROLES - roles_ready)

    excluded_by_state = _excluded_for_headroom(
        config,
        providers,
        ready_families=set(families),
        required_roles=set(missing_roles) if missing_roles else None,
        need_more_families=bool(missing_roles) and count < warn_at,
    )
    excluded_summary = format_metadata_exclusion_summary(excluded_by_state)
    metadata_note = (
        f" Excluded by quota metadata — {excluded_summary}." if excluded_summary else ""
    )

    if missing_roles:
        missing_role_set = set(missing_roles)
        excluded_roles = {
            role
            for pids in excluded_by_state.values()
            for pid in pids
            for model in config.providers[pid].models
            for role in CORE_DIVERSITY_ROLES.intersection(model.roles)
        }
        excluded_families = {
            model.family
            for pids in excluded_by_state.values()
            for pid in pids
            for model in config.providers[pid].models
            if CORE_DIVERSITY_ROLES.intersection(model.roles)
        }
        potential_families = set(families) | excluded_families
        family_shortfall = len(potential_families) < warn_at
        covered_missing_roles = missing_role_set & excluded_roles
        if not covered_missing_roles:
            if not excluded_summary:
                if family_shortfall:
                    remediation = (
                        "Runs are blocked until enabled catalog models cover them "
                        f"and provide at least {warn_at} distinct usable model families."
                    )
                else:
                    remediation = (
                        "Runs are blocked until enabled catalog models cover them."
                    )
            else:
                remediation = (
                    "Runs are blocked until enabled catalog models cover the missing "
                    f"role(s) and provide at least {warn_at} distinct usable model families; "
                    "refreshing metadata-excluded providers only adds another distinct family "
                    "and will not supply the missing role(s)."
                )
                metadata_note = (
                    " Additional distinct family excluded by quota metadata — "
                    f"{excluded_summary}."
                )
        elif missing_role_set <= excluded_roles:
            if family_shortfall:
                remediation = (
                    "Runs are blocked until verified quota metadata covers them "
                    "and another distinct model family is enabled "
                    f"(at least {warn_at} distinct usable model families required)."
                )
            elif count < warn_at:
                # Covering the role(s) alone may still leave too few families.
                remediation = (
                    "Runs are blocked until verified quota metadata covers them "
                    f"and restores at least {warn_at} distinct usable model families."
                )
            else:
                remediation = (
                    "Runs are blocked until verified quota metadata covers them."
                )
        else:
            # Only some missing roles are covered, so no family is ready yet.
            remediation = (
                "Runs are blocked until enabled catalog models and verified "
                "quota metadata cover them and provide at least "
                f"{warn_at} distinct usable model families."
            )
        warning = (
            "No usable model is available for the required "
            + " and ".join(missing_roles)
            + f" role(s). {remediation}"
            + metadata_note
        )
        return FamilyHeadroom(
            level="BLOCKED",
            families_ready=families,
            families_count=count,
            routable_providers_count=len(routable_providers),
            roles_ready=sorted(roles_ready),
            missing_roles=missing_roles,
            minimum_families=warn_at,
            recommended_families=ok_at,
            headroom_above_minimum=max(0, count - warn_at),
            low_headroom=True,
            blocked=True,
            warning=warning,
            reasons=[warning],
        )

    if count < warn_at:
        warning = (
            f"Only {count} distinct solver/critic model "
            f"{'family is' if count == 1 else 'families are'} ready ({', '.join(families) or 'none'}). "
            f"Assembly requires at least {warn_at} distinct usable model families to run."
            + metadata_note
        )
        return FamilyHeadroom(
            level="BLOCKED",
            families_ready=families,
            families_count=count,
            routable_providers_count=len(routable_providers),
            roles_ready=sorted(roles_ready),
            missing_roles=[],
            minimum_families=warn_at,
            recommended_families=ok_at,
            headroom_above_minimum=0,
            low_headroom=True,
            blocked=True,
            warning=warning,
            reasons=[warning],
        )

    if count == warn_at:
        warning = (
            f"Low model-family headroom: only {count} distinct solver/critic model "
            f"families ready ({', '.join(families)}), leaving no spare family above "
            f"the minimum of {warn_at} ({ok_at} recommended)." + metadata_note
        )
        return FamilyHeadroom(
            level="WARN",
            families_ready=families,
            families_count=count,
            routable_providers_count=len(routable_providers),
            roles_ready=sorted(roles_ready),
            missing_roles=[],
            minimum_families=warn_at,
            recommended_families=ok_at,
            headroom_above_minimum=0,
            low_headroom=True,
            blocked=False,
            warning=warning,
            reasons=[warning],
        )

    headroom = count - warn_at
    reasons = [
        f"{count} distinct solver/critic model families ready: {', '.join(families)}."
    ]
    if headroom == 1:
        reasons.append(
            f"Only 1 spare model family remains above the minimum of {warn_at}."
            + metadata_note
        )
    return FamilyHeadroom(
        level="OK",
        families_ready=families,
        families_count=count,
        routable_providers_count=len(routable_providers),
        roles_ready=sorted(roles_ready),
        missing_roles=[],
        minimum_families=warn_at,
        recommended_families=ok_at,
        headroom_above_minimum=headroom,
        low_headroom=False,
        blocked=False,
        warning=None,
        reasons=reasons,
    )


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
                    families=[],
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
        state = classify_provider_limits_state(
            spec, issue, today=current, max_age_days=max_age_days
        )
        expires_on = (
            safe_quota_expiry(spec.quota_last_verified, max_age_days)
            if spec.quota_last_verified is not None
            else None
        )
        providers.append(
            ProviderFreshness(
                provider_id=provider_id,
                enabled=spec.enabled,
                state=state,
                routable=spec.enabled and issue is None,
                families=_core_families(spec),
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
        providers_by_state=_group_providers_by_state(providers),
        family_headroom=_evaluate_family_headroom(config, providers),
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
        headroom = sweep.family_headroom
        if headroom.level == "BLOCKED":
            logger.error(
                f"Model-family headroom BLOCKED ({headroom.families_count} ready): "
                f"{headroom.warning}"
            )
        elif headroom.level == "WARN":
            logger.warning(
                f"Model-family headroom WARN ({headroom.families_count} ready): "
                f"{headroom.warning}"
            )
        elif headroom.headroom_above_minimum == 1 and len(headroom.reasons) > 1:
            logger.info(f"Model-family headroom note: {headroom.reasons[1]}")
        logger.info(
            "Quota-metadata freshness sweep complete: "
            f"{len(sweep.providers)} providers, "
            f"{len(sweep.stale_providers)} not ready for routing, "
            f"family headroom {headroom.level} ({headroom.families_count} ready)"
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
