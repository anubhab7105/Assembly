"""
Assembly — family-aware model router (config-driven).

All model ids, families, roles, limits, and endpoints come from
models.yaml — nothing is hard-coded here. Candidate order follows the
catalog: provider order, then model order inside each provider (list the
fastest/cheapest model first; tight budgets automatically get fast models).

Diversity is counted by MODEL FAMILY, never by provider: two providers
serving the same family are one vote, one failure domain, one bias.

Runs are gated on distinct usable solver/critic families: >=3 OK, 2 WARN, fewer than 2 BLOCKED.
"""

from collections.abc import Collection, Mapping
from dataclasses import dataclass, field, replace
from datetime import date
from typing import Any

from pydantic import BaseModel, ConfigDict, SecretStr

from src.core.keystore import get_keystore, reveal
from src.core.logging_config import logger
from src.orchestration.capacity import AVG_TOKENS_PER_CALL
from src.providers.base import AIProvider
from src.providers.config import (
    LimitsNotFilledError,
    ModelsConfig,
    ProviderSpec,
    classify_provider_limits_state,
    format_metadata_exclusion_summary,
    load_models_config,
    provider_limits_issue,
    validate_provider_limits,
)
from src.providers.quota import fingerprint_key, get_limiter
from src.providers.registry import get_provider

MIN_REQUIRED_PROVIDERS = 3  # Deprecated: kept for imports; the live gate is
# FAMILY_GATE_THRESHOLDS below (PRD FR-10, D3 counts families, not providers).
MIN_AFFORDABLE_CALLS = 2  # a routed provider should afford solve + critique

# Family-diversity gate (PRD FR-10, D3): one constant, no scattered literals.
# >= OK → run; == WARN_AT → run with visible warning; fewer than WARN_AT → BLOCKED.
CORE_DIVERSITY_ROLES: frozenset[str] = frozenset({"solver", "critic"})
FAMILY_GATE_THRESHOLDS: dict[str, int] = {"ok": 3, "warn": 2}
MIN_FAMILIES_TO_START = FAMILY_GATE_THRESHOLDS["warn"]

# Key prefixes that mean "not configured" (mirrors Settings.has_provider).
_PLACEHOLDER_PREFIXES = (
    "sk-your",
    "your-",
    "gsk_your",
    "hf_your",
    "csk_your",
    "xpl_your",
    "nvapi-your",
)


@dataclass
class RoutingDecision:
    """One routed agent: where it runs, why, and for which role."""

    provider: AIProvider
    model: str
    provider_name: str
    family: str = ""
    role: str = ""
    reason: str = ""
    forbid_families: tuple[str, ...] = ()


# Back-compat alias (same shape plus role/reason defaults).
ModelAssignment = RoutingDecision


@dataclass
class TeamRouting:
    """Whole-team routing outcome with diversity health."""

    decisions: list[RoutingDecision] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    degraded: bool = False
    families: list[str] = field(default_factory=list)


@dataclass
class DiversityGate:
    """Family-count gate verdict (PRD FR-10, D3).

    Levels: OK (>=3 families) → run; WARN (2) → run with visible warning;
    BLOCKED (<2) → refuse with a clear, actionable message.
    """

    level: str = "BLOCKED"
    families_ready: list[str] = field(default_factory=list)
    families_count: int = 0
    providers_count: int = 0
    roles_ready: list[str] = field(default_factory=list)
    reasons: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, object]:
        return {
            "level": self.level,
            "families_ready": list(self.families_ready),
            "families_count": self.families_count,
            "providers_count": self.providers_count,
            "roles_ready": list(self.roles_ready),
            "reasons": list(self.reasons),
        }


class DiversityGateResponse(BaseModel):
    """Wire shape of DiversityGate (status, preflight, SSE start event)."""

    model_config = ConfigDict(extra="forbid")

    level: str = "BLOCKED"
    families_ready: list[str] = []
    families_count: int = 0
    providers_count: int = 0
    roles_ready: list[str] = []
    reasons: list[str] = []


class PinViolationError(RuntimeError):
    """A pinned family set cannot serve a role (bench integrity).

    Raised (never silently substituted) when `allowed_families` leaves a
    role with zero usable candidates — e.g. pins without a critic-eligible
    family outside the solver families. Callers that must never crash
    (planner) fall back to a no-LLM path; callers that must stay honest
    (bench) record the violation.
    """


def normalize_allowed_families(
    allowed_families: list[str] | tuple[str, ...] | set[str] | None,
) -> list[str] | None:
    """Clean a family pin list: strip, drop empties, sort. None stays None."""
    if allowed_families is None:
        return None
    cleaned = sorted({str(fam).strip() for fam in allowed_families if str(fam).strip()})
    return cleaned or None


def pin_error_for_role(role: str, allowed: list[str]) -> PinViolationError:
    """Loud, actionable error for an unservable pinned role."""
    hint = ""
    if role == "critic":
        hint = (
            " Pins need a critic-eligible family outside the solver families "
            "(the critic must review from a different family)."
        )
    return PinViolationError(
        f"No usable {role} model in pinned families ({', '.join(allowed)})." + hint
    )


class ModelRouter:
    """
    Family-aware model selection engine.

    route_team() is the primary path: it spreads solvers across distinct
    families, keeps the critic off the solvers' families, honors quota
    state and the time budget, and reports warnings/degraded mode.
    route() handles single agents (planner, synthesizer); route_team()
    should be preferred whenever a team is formed.
    """

    def __init__(
        self,
        config: ModelsConfig | None = None,
        keys: Mapping[str, str | SecretStr] | None = None,
        limiter: Any = None,
    ) -> None:
        """Build the router. keys (provider → key) overrides the APP_MODE store.

        Keys arrive as SecretStr and are revealed only for provider
         construction — names alone are ever logged.
        """
        self.config = config or load_models_config()
        self._limiter = limiter if limiter is not None else get_limiter()
        self._providers: dict[str, AIProvider] = {}
        self._fingerprints: dict[str, str] = {}
        self._init_providers(keys)

    @staticmethod
    def _mode_keys() -> dict[str, str]:
        """Keys for the current APP_MODE (dev: env, web: none, desktop: keyring).

        Web mode intentionally contributes no server keys — keys arrive
        per request. Failures reading the desktop keyring degrade to no
        keys rather than crashing startup.
        """
        try:
            store = get_keystore()
        except (ValueError, RuntimeError):
            return {}
        try:
            return {pid: reveal(value) for pid, value in store.get_keys().items()}
        except Exception:  # noqa: BLE001 — keyring trouble must not kill startup
            return {}

    def _init_providers(
        self, keys: Mapping[str, str | SecretStr] | None = None
    ) -> None:
        """Initialize every enabled provider that has a real API key."""
        key_map = (
            {pid: reveal(value) for pid, value in keys.items()}
            if keys is not None
            else self._mode_keys()
        )
        total = len(self.config.providers)
        for provider_id, spec in self.config.providers.items():
            if not spec.enabled:
                logger.info(
                    f"Router  │ ○ {provider_id} provider disabled in models.yaml"
                )
                continue
            key = key_map.get(provider_id, "")
            if not key or any(key.startswith(p) for p in _PLACEHOLDER_PREFIXES):
                logger.warning(f"Router  │ ✗ {provider_id} provider — no API key")
                continue
            try:
                validate_provider_limits(provider_id, spec)
            except LimitsNotFilledError as exc:
                logger.error(f"Router  │ ✗ {provider_id} provider — {exc}")
                continue
            try:
                provider = get_provider(provider_id, key, config=self.config)
                if provider.is_available():
                    self._providers[provider_id] = provider
                    self._fingerprints[provider_id] = fingerprint_key(key)
                    logger.info(f"Router  │ ✓ {provider_id} provider available")
                else:
                    logger.warning(f"Router  │ ✗ {provider_id} provider — no API key")
            except Exception as e:  # noqa: BLE001 — one bad provider must not kill startup
                logger.warning(f"Router  │ ✗ {provider_id} provider — init error: {e}")

        live = len(self._providers)
        gate = self.diversity_gate()
        logger.info(
            f"Router  │ {live}/{total} providers live; "
            f"family gate: {gate.level} "
            f"({gate.families_count} families: {', '.join(gate.families_ready) or 'none'})"
        )
        if gate.level == "BLOCKED":
            logger.error(
                f"Router  │ ⚠ No usable model family. {' '.join(gate.reasons)}"
            )
        elif gate.level == "WARN":
            logger.warning(f"Router  │ {' '.join(gate.reasons)}")

    def get_available_providers(self) -> list[str]:
        """Return names of providers with valid credentials."""
        return list(self._providers.keys())

    def get_live_count(self) -> int:
        """Return the number of currently live providers."""
        return len(self._providers)

    async def aclose(self) -> None:
        """Close provider resources owned by this router after its run settles."""
        providers = list(
            {id(provider): provider for provider in self._providers.values()}.values()
        )
        self._providers.clear()
        self._fingerprints.clear()
        for provider in providers:
            close = getattr(provider, "aclose", None)
            if not callable(close):
                continue
            try:
                await close()
            except Exception as exc:  # noqa: BLE001 — cleanup must not mask the run result
                provider_name = getattr(provider, "provider_name", "unknown")
                logger.warning(
                    f"Router  │ {provider_name} cleanup failed (type={type(exc).__name__})"
                )

    def _model_cooldown_seconds(self, provider_id: str, model_id: str) -> float:
        """Remaining cooldown seconds for a live provider/model, or 0.0 if unknown."""
        fingerprint = self._fingerprints.get(provider_id)
        if fingerprint is None:
            return 0.0
        try:
            snapshot = self._limiter.remaining(provider_id, fingerprint, model_id)
            return float(snapshot.get("cooldown_seconds") or 0.0)
        except Exception:  # noqa: BLE001 — status hints must never break routing
            return 0.0

    @staticmethod
    def _provider_is_routable(
        provider_id: str, spec: ProviderSpec, *, today: date | None = None
    ) -> bool:
        """True when an enabled provider has models and passes the quota metadata guard."""
        return (
            spec.enabled
            and bool(spec.models)
            and provider_limits_issue(provider_id, spec, today=today) is None
        )

    def _metadata_excluded_providers(
        self,
        *,
        ready_families: set[str] | None = None,
        required_roles: set[str] | None = None,
        allowed_models: set[str] | None = None,
        today: date | None = None,
    ) -> dict[str, list[str]]:
        """Enabled providers excluded by quota metadata, grouped by state."""
        current_date = today or date.today()
        excluded: dict[str, list[str]] = {}
        ready = ready_families or set()
        roles = required_roles if required_roles is not None else CORE_DIVERSITY_ROLES
        for provider_id, spec in self.config.providers.items():
            if not spec.enabled:
                continue
            issue = provider_limits_issue(provider_id, spec, today=current_date)
            if issue is None:
                continue
            candidate_models = [
                model
                for model in spec.models
                if not allowed_models or model.id in allowed_models
            ]
            if required_roles is not None:
                relevant = any(
                    roles.intersection(model.roles) for model in candidate_models
                )
            else:
                relevant = any(
                    CORE_DIVERSITY_ROLES.intersection(model.roles)
                    and model.family not in ready
                    for model in candidate_models
                )
            if not relevant:
                continue
            state = classify_provider_limits_state(spec, issue, today=current_date)
            excluded.setdefault(state, []).append(provider_id)
        return excluded

    def _suggest_families(
        self,
        ready: list[str],
        allowed: set[str] | None = None,
        *,
        today: date | None = None,
    ) -> str:
        """Actionable fix hint distinguishing cooldown/quota/selection/metadata gaps."""
        current_date = today or date.today()
        unconfigured: list[str] = []
        cooling_down: list[str] = []
        exhausted: list[str] = []
        deselected: list[str] = []
        seen_configured: set[str] = set()
        for provider_id, spec in self.config.providers.items():
            if not self._provider_is_routable(provider_id, spec, today=current_date):
                continue
            has_key = provider_id in self._providers
            for model in spec.models:
                if model.family in ready:
                    continue
                if not CORE_DIVERSITY_ROLES.intersection(model.roles):
                    continue
                if not has_key:
                    if model.family not in unconfigured:
                        unconfigured.append(model.family)
                    continue
                seen_configured.add(model.family)
                usable = self._usable_model(provider_id, model.id)
                if allowed and model.id not in allowed:
                    if usable and model.family not in deselected:
                        deselected.append(model.family)
                    continue
                if not usable:
                    if self._model_cooldown_seconds(provider_id, model.id) > 0:
                        if model.family not in cooling_down:
                            cooling_down.append(model.family)
                    elif model.family not in exhausted:
                        exhausted.append(model.family)
        unconfigured = [f for f in unconfigured if f not in seen_configured]
        excluded_summary = format_metadata_exclusion_summary(
            self._metadata_excluded_providers(
                ready_families=set(ready),
                allowed_models=allowed,
                today=current_date,
            )
        )
        metadata_note = (
            f" Quota metadata excluded — {excluded_summary}."
            if excluded_summary
            else ""
        )
        key_hint = (
            f"add a {' / '.join(unconfigured[:2])} key"
            if unconfigured
            else "add another provider key"
        )
        if cooling_down:
            names = ", ".join(cooling_down[:2])
            verb = "is" if len(cooling_down) == 1 else "are"
            return (
                f"{names} {verb} cooling down after a rate limit "
                f"(retry shortly, or {key_hint} to reach 3 families)." + metadata_note
            )
        if exhausted:
            names = ", ".join(exhausted[:2])
            return (
                f"{names} daily quota is exhausted "
                f"(wait for reset, or {key_hint} to reach 3 families)." + metadata_note
            )
        if deselected:
            names = ", ".join(deselected[:2])
            return (
                f"Re-enable {names} in model selection to reach 3 families."
                + metadata_note
            )
        if unconfigured:
            return (
                f"Add a {' / '.join(unconfigured[:2])} key to reach 3 families."
                + metadata_note
            )
        if excluded_summary:
            return (
                "No additional fresh providers are available; update verified "
                f"quota metadata in models.yaml to add model families ({excluded_summary}). "
                "Each provider also needs a saved API key."
            )
        return "Add another provider key to reach 3 families."

    def diversity_gate(
        self,
        allowed_models: set[str] | None = None,
        *,
        today: date | None = None,
    ) -> DiversityGate:
        """Count DISTINCT usable families right now (PRD D3).

        Usable means: provider enabled, key present (in this router),
        limits fresh and filled, model not in cooldown/exhausted, and inside
        the user's model selection when one is given. The same family on two
        providers counts once.
        """
        current_date = today if today is not None else date.today()
        allowed = set(allowed_models) if allowed_models else set()
        families: list[str] = []
        usable_providers: set[str] = set()
        roles_ready: set[str] = set()
        for provider_id in self._providers:
            try:
                spec = self.config.providers[provider_id]
            except KeyError:
                continue
            if not self._provider_is_routable(provider_id, spec, today=current_date):
                continue
            for model in spec.models:
                if allowed and model.id not in allowed:
                    continue
                if not self._usable_model(provider_id, model.id):
                    continue
                core_roles = CORE_DIVERSITY_ROLES.intersection(model.roles)
                if not core_roles:
                    continue
                usable_providers.add(provider_id)
                roles_ready.update(core_roles)
                if model.family not in families:
                    families.append(model.family)
        ok_at = FAMILY_GATE_THRESHOLDS["ok"]
        warn_at = FAMILY_GATE_THRESHOLDS["warn"]
        count = len(families)
        missing_roles = CORE_DIVERSITY_ROLES - roles_ready
        if missing_roles:
            level = "BLOCKED"
            excluded_summary = format_metadata_exclusion_summary(
                self._metadata_excluded_providers(
                    required_roles=missing_roles,
                    allowed_models=allowed,
                    today=current_date,
                )
            )
            metadata_note = (
                f" Quota metadata excluded — {excluded_summary}."
                if excluded_summary
                else ""
            )
            reasons = [
                "No usable model is available for the required "
                + " and ".join(sorted(missing_roles))
                + " role(s). Check saved API keys, verified quota limits, and model selection."
                + metadata_note
            ]
        elif count >= ok_at:
            level = "OK"
            reasons = [
                f"{count} distinct solver/critic model families ready: {', '.join(families)}."
            ]
        elif count == warn_at:
            level = "WARN"
            reasons = [
                f"Only {count} distinct solver/critic model families ready ({', '.join(families)}): "
                "independent reasoning is weakened. "
                + self._suggest_families(families, allowed, today=current_date)
            ]
        else:
            level = "BLOCKED"
            reasons = [
                f"Only {count} distinct solver/critic model "
                f"{'family is' if count == 1 else 'families are'} ready ({', '.join(families) or 'none'}). "
                "Assembly requires at least 2 distinct usable model families to run. "
                + self._suggest_families(families, allowed, today=current_date)
            ]
        return DiversityGate(
            level=level,
            families_ready=families,
            families_count=count,
            providers_count=len(usable_providers),
            roles_ready=sorted(roles_ready),
            reasons=reasons,
        )

    def _enforce_minimum(self, *, today: date | None = None) -> None:
        """Require two distinct usable solver/critic families before routing a team."""
        gate = self.diversity_gate(today=today)
        if gate.level == "BLOCKED" or gate.families_count < MIN_FAMILIES_TO_START:
            raise RuntimeError(
                "Assembly requires at least 2 distinct usable model families. "
                + " ".join(gate.reasons)
            )

    def _family_of(self, provider_id: str, model_id: str) -> str:
        """Look up the catalog family for a live provider/model pair."""
        for model in self.config.providers[provider_id].models:
            if model.id == model_id:
                return model.family
        return ""

    def _usable_model(self, provider_id: str, model_id: str) -> bool:
        """Live and not quota-exhausted for one model (cooldown or spent bucket).

        Fail-open: limiter trouble never removes a model from routing;
        acquire() still enforces at call time.
        """
        fingerprint = self._fingerprints.get(provider_id)
        if fingerprint is None:
            return True
        try:
            return not self._limiter.is_exhausted(provider_id, fingerprint, model_id)
        except Exception:  # noqa: BLE001 — quota must never break routing
            return True

    def _usable(self, provider_id: str) -> bool:
        """Live and not quota-exhausted on every model (legacy helper)."""
        try:
            models = self.config.providers[provider_id].models
        except KeyError:
            return True
        if not models:
            return True
        return any(self._usable_model(provider_id, model.id) for model in models)

    def _affordable(
        self, time_budget_minutes: int, *, today: date | None = None
    ) -> dict[str, bool]:
        """Providers able to afford a solve+critique pair for this budget.

        A missing or failed estimate is not evidence of available capacity;
        providers excluded by the quota metadata guard never reach this path.
        """
        try:
            estimate = self.capacity_estimate(time_budget_minutes, today=today)
        except Exception:  # noqa: BLE001 — unknown capacity must not be called available
            return {pid: False for pid in self._providers}
        per_provider = estimate.get("per_provider", {})
        return {
            pid: (calls is not None and calls >= MIN_AFFORDABLE_CALLS)
            for pid, calls in per_provider.items()
        }

    def _role_models(
        self, role: str, *, today: date | None = None
    ) -> list[tuple[str, str, str]]:
        """All (provider, model, family) offering a role, in catalog order."""
        current_date = today if today is not None else date.today()
        candidates = []
        for provider_id, spec in self.config.providers.items():
            if provider_id not in self._providers:
                continue
            if not self._provider_is_routable(provider_id, spec, today=current_date):
                continue
            for model in spec.models:
                if role in model.roles:
                    candidates.append((provider_id, model.id, model.family))
        return candidates

    def _candidates(
        self,
        role: str,
        time_budget_minutes: int = 5,
        allowed_families: list[str] | None = None,
        *,
        forbid_families: set[str] | None = None,
        assume_affordable: bool = False,
        log_fail_open: bool = True,
        today: date | None = None,
    ) -> list[tuple[str, str, str]]:
        """Usable candidates: live, role-matching, unexhausted, affordable.

        Falls back to ignoring affordability (fail-open) when nothing can
        afford the budget — a thin quota beats no team at all. Both
        `allowed_families` (pins) and `forbid_families` (e.g. solver
        families excluded for a critic) are applied before deciding whether
        the affordable pool is non-empty, so a forbidden affordable model
        never blocks an independent thin-quota candidate.
        `assume_affordable` treats every usable model as affordable.
        Callers that only look ahead and route nothing pass
        `log_fail_open=False`, so the warning is logged once per routed agent.
        """
        current_date = today if today is not None else date.today()
        affordable = self._affordable(time_budget_minutes, today=current_date)
        role_models = self._role_models(role, today=current_date)
        usable = [
            (pid, mid, fam)
            for pid, mid, fam in role_models
            if self._usable_model(pid, mid)
            and (assume_affordable or affordable.get(pid, False))
        ]
        if allowed_families is not None:
            usable = [c for c in usable if c[2] in allowed_families]
        if forbid_families:
            usable = [c for c in usable if c[2] not in forbid_families]
        if usable:
            return usable
        fallback = [
            (pid, mid, fam)
            for pid, mid, fam in role_models
            if self._usable_model(pid, mid)
        ]
        if allowed_families is not None:
            fallback = [c for c in fallback if c[2] in allowed_families]
        if forbid_families:
            fallback = [c for c in fallback if c[2] not in forbid_families]
        if fallback and log_fail_open:
            logger.warning(
                f"Router  │ no provider can afford {role} on this budget; proceeding fail-open"
            )
        return fallback

    def capacity_estimate(
        self, time_budget_minutes: int = 3, *, today: date | None = None
    ) -> dict[str, object]:
        """Affordable calls per provider for the planner (WORKFLOW capacity rule).

        Per quota bucket: calls_now = min(rpm × minutes, rpd remaining,
        tpm × minutes / AVG_TOKENS_PER_CALL, tpd / AVG_TOKENS_PER_CALL);
        a provider totals its buckets × 0.7 margin (account-scope models
        share one bucket and are counted once). Unknown limits yield None
        (unlimited-for-planning, not zero).
        """
        current_date = today if today is not None else date.today()
        per_provider: dict[str, int | None] = {}
        for provider_id in self._providers:
            spec = self.config.providers.get(provider_id)
            if spec is None or not self._provider_is_routable(
                provider_id, spec, today=current_date
            ):
                continue
            fingerprint = self._fingerprints.get(provider_id)
            if fingerprint is None:
                per_provider[provider_id] = None
                continue
            try:
                buckets: dict[str, dict[str, Any]] = {}
                for model in spec.models:
                    remaining = self._limiter.remaining(
                        provider_id, fingerprint, model.id
                    )
                    key = (
                        "" if remaining.get("scope", "model") == "account" else model.id
                    )
                    buckets.setdefault(key, remaining)
                subtotals = []
                for remaining in buckets.values():
                    options = []
                    if remaining["rpm_limit"] is not None:
                        options.append(remaining["rpm_limit"] * time_budget_minutes)
                    if remaining["rpd_limit"] is not None:
                        options.append(remaining["rpd_remaining"])
                    if remaining["tpm_limit"] is not None:
                        options.append(
                            remaining["tpm_limit"]
                            * time_budget_minutes
                            // AVG_TOKENS_PER_CALL
                        )
                    if remaining["tpd_limit"] is not None:
                        options.append(
                            remaining["tpd_remaining"] // AVG_TOKENS_PER_CALL
                        )
                    if options:
                        subtotals.append(int(min(options) * 0.7))
                per_provider[provider_id] = sum(subtotals) if subtotals else None
            except Exception:  # noqa: BLE001 — unknown capacity, not zero
                per_provider[provider_id] = None
                continue
        known = [v for v in per_provider.values() if v is not None]
        return {"per_provider": per_provider, "total": sum(known) if known else None}

    def quota_snapshot(self) -> list[dict[str, Any]]:
        """Per quota bucket: provider + model + quota COUNTS.

        Read-only input for the capacity planner (WORKFLOW section 4).
        Account-scope models share one bucket and appear once (as the
        first model). Counts only — fingerprints and raw keys never leave
        the router. Unknown limits stay None (unlimited-for-planning).
        """
        today = date.today()
        snapshot: list[dict[str, Any]] = []
        for provider_id in self._providers:
            try:
                spec = self.config.providers.get(provider_id)
                if spec is None or not self._provider_is_routable(
                    provider_id, spec, today=today
                ):
                    continue
                models = spec.models
                fingerprint = self._fingerprints.get(provider_id)
                seen_buckets: set[str] = set()
                for model in models:
                    scope = model.scope
                    bucket = "" if scope == "account" else model.id
                    if bucket in seen_buckets:
                        continue
                    seen_buckets.add(bucket)
                    rpm_limit: int | None = None
                    rpd_remaining: int | None = None
                    tpm_limit: int | None = None
                    tpd_remaining: int | None = None
                    cooldown_seconds: float = 0.0
                    if fingerprint is not None:
                        remaining = self._limiter.remaining(
                            provider_id, fingerprint, model.id
                        )
                        rpm_limit = remaining.get("rpm_limit")
                        rpd_remaining = remaining.get("rpd_remaining")
                        tpm_limit = remaining.get("tpm_limit")
                        tpd_remaining = remaining.get("tpd_remaining")
                        cooldown_seconds = float(
                            remaining.get("cooldown_seconds") or 0.0
                        )
                    else:
                        limits = model.limits
                        rpm_limit = limits.rpm if isinstance(limits.rpm, int) else None
                    snapshot.append(
                        {
                            "provider": provider_id,
                            "model": model.id,
                            "scope": scope,
                            "rpm_limit": rpm_limit,
                            "rpd_remaining": rpd_remaining,
                            "tpm_limit": tpm_limit,
                            "tpd_remaining": tpd_remaining,
                            "cooldown_seconds": cooldown_seconds,
                        }
                    )
            except Exception:  # noqa: BLE001, S110 — quota must never break planning
                pass
        return snapshot

    def available_families(self, *, today: date | None = None) -> list[str]:
        """Distinct live solver/critic families, respecting model quota state."""
        return list(self.diversity_gate(today=today).families_ready)

    def _usable_role_families(
        self,
        role: str,
        allowed_families: list[str] | None = None,
        *,
        today: date | None = None,
    ) -> list[str]:
        """Distinct usable families offering a role, in catalog order."""
        families: list[str] = []
        for pid, mid, fam in self._role_models(role, today=today):
            if allowed_families is not None and fam not in allowed_families:
                continue
            if not self._usable_model(pid, mid):
                continue
            if fam not in families:
                families.append(fam)
        return families

    def _reserve_critic_family(
        self,
        time_budget_minutes: int,
        allowed_families: list[str] | None = None,
        *,
        avoid_families: Collection[str] | None = None,
        solver_count: int = 1,
        assume_affordable: bool = False,
        today: date | None = None,
    ) -> str | None:
        """Pick one critic-capable family to hold back from solver assignment.

        Prefers a critic-only family (costs solvers nothing), then a
        thin-quota/non-affordable critic family when an affordable solver
        family remains, and finally the last catalog-order viable family
        (one the critic can afford, if any) so earlier catalog families stay
        available for solvers. When
        `avoid_families` (e.g. non-critic role pins) is given, avoids those
        families across tiers whenever an unavoided critic candidate still
        preserves solver-family spread. Thin-quota families are skipped when
        enough affordable families remain for the whole team; otherwise one
        may still be held back in case the critic has to use it.
        """
        critic_families = self._usable_role_families(
            "critic", allowed_families, today=today
        )
        solver_families = self._usable_role_families(
            "solver", allowed_families, today=today
        )
        viable = [
            fam for fam in critic_families if any(sf != fam for sf in solver_families)
        ]
        if not viable:
            return None
        affordable_solvers = list(
            dict.fromkeys(
                c[2]
                for c in self._candidates(
                    "solver",
                    time_budget_minutes,
                    allowed_families,
                    assume_affordable=assume_affordable,
                    log_fail_open=False,
                    today=today,
                )
            )
        )
        affordable_critics = {
            c[2]
            for c in self._candidates(
                "critic",
                time_budget_minutes,
                allowed_families,
                assume_affordable=assume_affordable,
                log_fail_open=False,
                today=today,
            )
        }
        solvers_wanted = max(solver_count, 1)
        avoid = {str(f).strip() for f in (avoid_families or ()) if str(f).strip()}
        solver_pool = set(affordable_solvers) - avoid
        if len(solver_pool) < solvers_wanted:
            solver_pool = set(affordable_solvers)
        # With enough affordable families for the solvers, the critic and one more
        # role (or one that solvers will not take), the critic can be routed to an
        # affordable one, so holding back a thin-quota family would only take it
        # away from the solvers. Otherwise the critic may need to fail open onto a
        # thin family.
        critic_stays_affordable = (
            bool(affordable_critics - solver_pool)
            or len(affordable_critics.union(affordable_solvers)) > solvers_wanted + 1
        )
        if critic_stays_affordable:
            viable = [
                fam
                for fam in viable
                if fam in affordable_critics
                and sum(1 for sf in affordable_solvers if sf != fam) >= solvers_wanted
            ] or viable

        def _select(candidates: list[str]) -> str:
            critic_only = [fam for fam in candidates if fam not in solver_families]
            if critic_only:
                return critic_only[0]
            leaves_affordable = [
                fam for fam in candidates if any(sf != fam for sf in affordable_solvers)
            ]
            if leaves_affordable:
                non_affordable_solver = [
                    fam for fam in leaves_affordable if fam not in affordable_solvers
                ]
                if non_affordable_solver:
                    return non_affordable_solver[-1]
                # Each of these costs the solvers one family, so prefer one the
                # critic can afford.
                return (
                    [fam for fam in leaves_affordable if fam in affordable_critics]
                    or leaves_affordable
                )[-1]
            return candidates[-1]

        if avoid:
            unavoided = [fam for fam in viable if fam not in avoid]
            if unavoided:
                effective_pool = affordable_solvers or solver_families
                needed_solvers = min(max(solver_count, 1), len(effective_pool))
                preserving = [
                    fam
                    for fam in unavoided
                    if sum(1 for sf in effective_pool if sf != fam) >= needed_solvers
                ]
                if preserving:
                    return _select(preserving)
                max_spread = max(
                    sum(1 for sf in effective_pool if sf != fam) for fam in viable
                )
                same_spread = [
                    fam
                    for fam in unavoided
                    if sum(1 for sf in effective_pool if sf != fam) >= max_spread
                ]
                if same_spread:
                    return _select(same_spread)

        return _select(viable)

    def route_team(
        self,
        team: list[dict],
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int = 5,
        allowed_families: list[str] | None = None,
        *,
        role_pins: Mapping[str, RoutingDecision] | None = None,
        assume_affordable: bool = False,
        today: date | None = None,
    ) -> TeamRouting:
        """Route a whole team with family-diversity guarantees.

        - Reserves a critic-capable family before placing solvers so a valid
          selection never consumes the only critic-capable family.
        - Solvers go first, each on a fresh family while one is available.
        - The critic avoids every solver family (it reviews those positions).
        - Other roles spread across unused families, then reuse.
        - 2 available families → proceed with a warning; fewer than 2 → blocked by the gate.
        - Missing an independent critic family raises PinViolationError (when
          pinned) or RuntimeError (when unpinned) rather than assigning a
          same-family critic.
        - `allowed_families` (bench pins) constrains every assignment to
          those families; a role with zero pinned candidates raises
          PinViolationError instead of substituting silently.
        - `role_pins` (per-role model pins) are honored before routing
          unpinned roles so solver/critic independence is evaluated against
          the effective pinned team.
        - `assume_affordable` ignores thin quotas (what-if comparisons only).
        """
        today = today or date.today()
        self._enforce_minimum(today=today)
        allowed = normalize_allowed_families(allowed_families)
        pins = dict(role_pins) if role_pins else {}
        specs = [
            {
                "agent_type": member.get("agent_type", "solver"),
                "role_description": member.get("role_description", ""),
            }
            for member in team
        ]
        team_roles = {spec["agent_type"] for spec in specs}
        if allowed is not None:
            for role in team_roles:
                if role in pins and pins[role].family not in allowed:
                    raise pin_error_for_role(role, allowed)
        has_solver = "solver" in team_roles
        has_critic = "critic" in team_roles
        if (
            has_solver
            and has_critic
            and "solver" in pins
            and "critic" in pins
            and pins["critic"].family
            and pins["critic"].family == pins["solver"].family
        ):
            raise PinViolationError(
                "Role pins place the critic in a solver's family, so critic "
                "independence cannot be guaranteed. Pin the critic or solver "
                "to a different model family."
            )

        def _drawn_families(role: str, forbid: set[str] | None = None) -> set[str]:
            """Families a role would really be routed from right now."""
            return {
                family
                for _, _, family in self._candidates(
                    role,
                    time_budget_minutes,
                    allowed,
                    forbid_families=forbid,
                    assume_affordable=assume_affordable,
                    log_fail_open=False,
                    today=today,
                )
            }

        # Known per unpinned role up front, so an earlier pick can leave the
        # later roles enough unused families instead of collapsing the spread.
        role_options = {
            role: _drawn_families(role) for role in team_roles if role not in pins
        }
        reserved_critic_families: set[str] = set()
        if has_solver and has_critic:
            if "critic" in pins:
                if pins["critic"].family:
                    reserved_critic_families = {pins["critic"].family}
            elif "solver" not in pins:
                pinned_other_families = {
                    pins[role].family
                    for role in team_roles
                    if role in pins and role != "critic" and pins[role].family
                }
                sole_source_families = {
                    family
                    for role, options in role_options.items()
                    if role not in ("solver", "critic") and len(options) == 1
                    for family in options
                }
                solver_count = sum(
                    1 for spec in specs if spec["agent_type"] == "solver"
                )
                reserved = self._reserve_critic_family(
                    time_budget_minutes,
                    allowed,
                    avoid_families=pinned_other_families | sole_source_families,
                    solver_count=solver_count,
                    assume_affordable=assume_affordable,
                    today=today,
                )
                if reserved:
                    reserved_critic_families = {reserved}

        available = self.available_families(today=today)
        warnings: list[str] = []
        degraded = False
        if len(available) == 2:
            warnings.append(
                f"Only 2 distinct model families available ({', '.join(available)}): "
                "independent reasoning is weakened; answers carry correlated-error risk."
            )

        # Solvers first (distinct families), then other roles (researcher,
        # etc.) avoiding reserved critic families when possible, then critic
        # last (independent of solvers).
        def _role_priority(index: int) -> int:
            agent_type = specs[index]["agent_type"]
            if agent_type == "solver":
                return 0
            if agent_type == "critic":
                return 2
            return 1

        order = sorted(range(len(specs)), key=_role_priority)
        by_index: dict[int, RoutingDecision] = {}
        used_families: list[str] = []
        for spec in specs:
            role = spec["agent_type"]
            if role in pins:
                fam = pins[role].family
                if fam and fam not in used_families:
                    used_families.append(fam)
        solver_families: list[str] = []

        for position, index in enumerate(order):
            agent_type = specs[index]["agent_type"]
            if agent_type == "critic":
                forbid = set(solver_families)
            elif agent_type == "solver":
                forbid = set(reserved_critic_families)
            else:
                forbid = set()
                if "critic" in role_options:
                    # Solvers are placed, so the critic's real pool is known;
                    # a reserved family outside it is free for this role.
                    role_options["critic"] = _drawn_families(
                        "critic", set(solver_families)
                    )
                    reserved_critic_families &= role_options["critic"]
            if agent_type in pins:
                pinned_decision = pins[agent_type]
                if (
                    agent_type == "critic"
                    and forbid
                    and pinned_decision.family in forbid
                ):
                    raise PinViolationError(
                        "Role pins place the critic in a solver's family, so critic "
                        "independence cannot be guaranteed. Pin the critic or solver "
                        "to a different model family."
                    )
                decision = (
                    replace(pinned_decision, forbid_families=tuple(sorted(forbid)))
                    if (agent_type == "critic" and forbid)
                    else pinned_decision
                )
            else:
                candidates = self._candidates(
                    agent_type,
                    time_budget_minutes,
                    allowed,
                    forbid_families=forbid,
                    assume_affordable=assume_affordable,
                    today=today,
                )
                fresh = {c[2] for c in candidates} - set(used_families) - forbid
                later_roles = [
                    role
                    for i in order[position + 1 :]
                    if (role := specs[i]["agent_type"]) not in pins
                ]
                preferred = self._widest_spread(
                    fresh,
                    set(used_families),
                    [
                        role_options[role] - reserved_critic_families
                        if role == "solver"
                        else role_options[role]
                        for role in later_roles
                    ],
                    solver_slots=later_roles.count("solver"),
                )
                if agent_type not in ("solver", "critic"):
                    preferred = preferred - reserved_critic_families or preferred
                prefer_avoid = fresh - preferred
                decision = self._pick(
                    agent_type,
                    candidates,
                    used_families,
                    forbid,
                    prefer_avoid=prefer_avoid,
                    solver_families=solver_families,
                )
                if decision is None:
                    if allowed is not None:
                        raise pin_error_for_role(agent_type, allowed)
                    if agent_type == "critic" and forbid:
                        if "solver" in pins:
                            raise PinViolationError(
                                "Role pins place the critic in a solver's family, so critic "
                                "independence cannot be guaranteed. Pin the critic or solver "
                                "to a different model family."
                            )
                        raise RuntimeError(
                            "No independent critic model family available outside "
                            f"solver families ({', '.join(sorted(forbid))})."
                        )
                    if agent_type == "solver" and forbid and "critic" in pins:
                        raise PinViolationError(
                            "Role pins leave no usable solver model outside the pinned "
                            "critic family. Pin the critic to another model family or "
                            "remove the critic pin."
                        )
                    decision = self._last_resort(agent_type, today=today)
                    warnings.append(
                        f"No usable {agent_type} model available; "
                        f"fell back to {decision.provider_name}/{decision.model}."
                    )
                if agent_type == "critic" and forbid:
                    decision = replace(decision, forbid_families=tuple(sorted(forbid)))
            by_index[index] = decision
            used_families.append(decision.family)
            if agent_type == "solver":
                solver_families.append(decision.family)
            logger.info(
                f"Router  │ {agent_type} → {decision.provider_name}/{decision.model} "
                f"({decision.family or 'unknown family'}): {decision.reason}"
            )

        decisions = [by_index[i] for i in range(len(specs))]
        critic_families = tuple(
            sorted({d.family for d in decisions if d.role == "critic" and d.family})
        )
        if critic_families:
            decisions = [
                replace(d, forbid_families=critic_families) if d.role == "solver" else d
                for d in decisions
            ]
        families = [fam for fam in dict.fromkeys(d.family for d in decisions) if fam]
        solver_families = [d.family for d in decisions if d.role == "solver"]
        if len(solver_families) != len(set(solver_families)):
            warnings.append(
                "Solver family reused: more solvers than distinct families; "
                "those agents are not independent."
            )
        for warning in warnings:
            logger.warning(f"Router  │ {warning}")
        return TeamRouting(
            decisions=decisions, warnings=warnings, degraded=degraded, families=families
        )

    @staticmethod
    def _widest_spread(
        fresh: set[str],
        used: set[str],
        later_options: list[set[str]],
        *,
        solver_slots: int = 0,
    ) -> set[str]:
        """Families from `fresh` that leave the most later agents one of their own.

        `later_options` holds the families open to each agent still to be
        routed, solvers first. The agents are matched to families jointly,
        because two roles can compete for the same scarce ones.
        """

        def _distinct(slots: list[set[str]]) -> int:
            holder: dict[str, int] = {}

            def _place(slot: int, seen: set[str]) -> bool:
                for family in slots[slot]:
                    if family in seen:
                        continue
                    seen.add(family)
                    if family not in holder or _place(holder[family], seen):
                        holder[family] = slot
                        return True
                return False

            return sum(_place(slot, set()) for slot in range(len(slots)))

        spread: dict[str, tuple[int, int]] = {}
        for family in fresh:
            slots = [options - used - {family} for options in later_options]
            spread[family] = (_distinct(slots), _distinct(slots[:solver_slots]))
        best = max(spread.values(), default=(0, 0))
        return {family for family, score in spread.items() if score == best}

    def _pick(
        self,
        agent_type: str,
        candidates: list[tuple[str, str, str]],
        used_families: list[str],
        forbid_families: set[str],
        *,
        prefer_avoid: set[str] | None = None,
        solver_families: Collection[str] = (),
    ) -> RoutingDecision | None:
        """Best candidate: fresh family, then any non-forbidden family.

        A solver that must reuse a family prefers one no other solver holds.
        """
        if not candidates:
            return None
        fresh = [
            c
            for c in candidates
            if c[2] not in used_families and c[2] not in forbid_families
        ]
        if fresh and prefer_avoid:
            unavoided = [c for c in fresh if c[2] not in prefer_avoid]
            if unavoided:
                fresh = unavoided
        allowed = [c for c in candidates if c[2] not in forbid_families]
        if agent_type == "solver":
            allowed = [c for c in allowed if c[2] not in solver_families] or allowed
        if fresh:
            provider_id, model_id, family = fresh[0]
            reason = f"first {agent_type} model on unused family {family}"
        elif allowed:
            provider_id, model_id, family = allowed[0]
            reason = f"all families in use; reusing {family} for {agent_type}"
        else:
            return None
        return RoutingDecision(
            provider=self._providers[provider_id],
            model=model_id,
            provider_name=provider_id,
            family=family,
            role=agent_type,
            reason=reason,
        )

    def _last_resort(
        self, agent_type: str, *, today: date | None = None
    ) -> RoutingDecision:
        """First usable model of the live routable providers (catalog order).

        When every model is cooling down or spent, keeps the first routable
        one: quota never raises here, only a lack of routable providers does.
        """
        current_date = today if today is not None else date.today()
        routable = [
            (provider_id, model.id)
            for provider_id in self._providers
            if (spec := self.config.providers.get(provider_id)) is not None
            and self._provider_is_routable(provider_id, spec, today=current_date)
            for model in spec.models
        ]
        if routable:
            provider_id, model_id = next(
                (c for c in routable if self._usable_model(*c)), routable[0]
            )
            return RoutingDecision(
                provider=self._providers[provider_id],
                model=model_id,
                provider_name=provider_id,
                family=self._family_of(provider_id, model_id),
                role=agent_type,
                reason="last resort: first live model",
            )
        raise RuntimeError("No routable model provider is available.")

    def _model_load(self, provider_id: str, model_id: str) -> float:
        """Normalized utilization (0..1+) of this model bucket; lower is better.

        Compares remaining capacity / normalized utilization rather than raw
        token totals, so a model near its TPM window is not preferred over one
        with headroom. Ties preserve catalog order via the stable sort.
        """
        bucket_load = getattr(self._limiter, "bucket_load", None)
        if not callable(bucket_load):
            return 0.0
        key_id = self._fingerprints.get(provider_id, "")
        calls, tokens = bucket_load(provider_id, key_id, model_id)
        config = getattr(self, "config", None)
        limits = None
        if config is not None:
            try:
                limits = config.limits_of(provider_id, model_id)
            except (KeyError, AttributeError):
                limits = None
        if limits is None:
            # No limits info: fall back to raw token pressure so ordering
            # still prefers buckets with fewer consumed tokens.
            return float(tokens)

        def _to_int(value: Any) -> int | None:
            if value is None or value == "unlimited":
                return None
            return int(value)

        tpm = _to_int(getattr(limits, "tpm", None))
        rpm = _to_int(getattr(limits, "rpm", None))
        token_util = (tokens / tpm) if tpm else 0.0
        call_util = (calls / rpm) if rpm else 0.0
        return max(token_util, call_util)

    def fallback_for(
        self,
        decision: RoutingDecision,
        error: Exception,
        allowed_families: list[str] | None = None,
        *,
        forbid_families: Collection[str] | None = None,
        exclude_models: Collection[tuple[str, str]] | None = None,
    ) -> RoutingDecision | None:
        """Next model after a call failure: different family first, then the
        same family via a different provider. Never the same model again.

        Any families in `decision.forbid_families` or `forbid_families` (e.g.
        solver families for a critic) are excluded and propagated to the
        returned decision. `route_team` fills them from the original team, so
        they do not track peers that later fall back themselves; that is
        tracked by #237 / PR #240.
        Pairs in `exclude_models` are also skipped to prevent walk cycles.
        """
        allowed = normalize_allowed_families(allowed_families)
        excluded = {
            str(fam).strip()
            for fam in (
                *(getattr(decision, "forbid_families", ()) or ()),
                *(forbid_families or ()),
            )
            if str(fam).strip()
        }
        excluded_models = {(str(p), str(m)) for p, m in (exclude_models or ())}
        pool = [
            (pid, mid, fam)
            for pid, mid, fam in self._role_models(decision.role or "solver")
            if (pid, mid) != (decision.provider_name, decision.model)
            and (pid, mid) not in excluded_models
            and (allowed is None or fam in allowed)
            and fam not in excluded
            and self._usable_model(pid, mid)
        ]
        # Prefer least-loaded buckets (stable sort preserves catalog priority on ties)
        # so failover doesn't pile onto a model already near its TPM window.
        different_family = sorted(
            (c for c in pool if c[2] != decision.family),
            key=lambda c: self._model_load(c[0], c[1]),
        )
        same_family = sorted(
            (
                c
                for c in pool
                if c[2] == decision.family and c[0] != decision.provider_name
            ),
            key=lambda c: self._model_load(c[0], c[1]),
        )
        error_name = type(error).__name__
        if different_family:
            provider_id, model_id, family = different_family[0]
            reason = f"fallback after {error_name}: different family {family}"
        elif same_family:
            provider_id, model_id, family = same_family[0]
            reason = (
                f"fallback after {error_name}: same family {family}, other provider"
            )
        else:
            logger.warning(
                f"Router  │ no fallback for {decision.provider_name}/{decision.model} "
                f"after {error_name}"
            )
            return None
        logger.info(
            f"Router  │ fallback {decision.provider_name}/{decision.model} → "
            f"{provider_id}/{model_id} ({family}): {reason}"
        )
        return RoutingDecision(
            provider=self._providers[provider_id],
            model=model_id,
            provider_name=provider_id,
            family=family,
            role=decision.role,
            reason=reason,
            forbid_families=tuple(sorted(excluded)),
        )

    def route(
        self,
        agent_type: str,
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int = 5,
        prefer_provider: str | None = None,
        allowed_families: list[str] | None = None,
    ) -> RoutingDecision:
        """
        Route a single agent to the best available model for its role.

        First usable catalog model whose roles include the agent type. A
        requested live provider is honored when it offers the role and is
        usable, else routing falls through to team-order candidates.
        Prefer route_team() whenever a team is formed — only it can enforce
        family diversity. `allowed_families` (bench pins) constrains the
        choice; no pinned candidate raises PinViolationError.
        """
        if not self._providers:
            raise RuntimeError("No usable model providers are available for routing.")
        today = date.today()
        allowed = normalize_allowed_families(allowed_families)

        prefer_spec = (
            self.config.providers.get(prefer_provider) if prefer_provider else None
        )
        if (
            prefer_provider
            and prefer_provider in self._providers
            and prefer_spec is not None
            and self._usable(prefer_provider)
            and self._provider_is_routable(prefer_provider, prefer_spec, today=today)
        ):
            spec = prefer_spec
            model = next(
                (m for m in spec.models if agent_type in m.roles),
                spec.models[0] if spec.models else None,
            )
            if (
                model is not None
                and (allowed is None or model.family in allowed)
                and self._usable_model(prefer_provider, model.id)
            ):
                affordable = self._affordable(time_budget_minutes, today=today)
                if affordable.get(prefer_provider, False):
                    return RoutingDecision(
                        provider=self._providers[prefer_provider],
                        model=model.id,
                        provider_name=prefer_provider,
                        family=model.family,
                        role=agent_type,
                        reason=f"requested provider offers {agent_type}",
                    )

        candidates = self._candidates(
            agent_type, time_budget_minutes, allowed, today=today
        )
        if candidates:
            provider_id, model_id, family = candidates[0]
            return RoutingDecision(
                provider=self._providers[provider_id],
                model=model_id,
                provider_name=provider_id,
                family=family,
                role=agent_type,
                reason=f"first usable {agent_type} model in catalog order",
            )
        if allowed is not None:
            raise pin_error_for_role(agent_type, allowed)
        decision = self._last_resort(agent_type, today=today)
        logger.warning(f"Router  │ {decision.reason} for {agent_type}")
        return decision

    def route_for_planning(
        self, allowed_families: list[str] | None = None
    ) -> RoutingDecision:
        """Route specifically for the Planner (cheap classification call)."""
        today = date.today()
        self._enforce_minimum(today=today)
        allowed = normalize_allowed_families(allowed_families)
        candidates = self._candidates("planner", allowed_families=allowed, today=today)
        if candidates:
            provider_id, model_id, family = candidates[0]
            return RoutingDecision(
                provider=self._providers[provider_id],
                model=model_id,
                provider_name=provider_id,
                family=family,
                role="planner",
                reason="first usable planner model in catalog order",
            )
        if allowed is not None:
            raise pin_error_for_role("planner", allowed)
        decision = self._last_resort("planner", today=today)
        logger.warning(f"Router  │ {decision.reason} for planner")
        return decision
