"""Offline tests for quota-metadata freshness sweep + scheduler (#39).

Everything is offline: catalogs are tmp models.yaml files, the scheduler
uses injectable sleep/rng, and the endpoint is tested against a
monkeypatched catalog loader. No network and no keys are used; the
sentinel fake key is asserted absent from every response surface
(AGENTS.md section 5 key-leak scan).
"""

import asyncio
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

import src.api.freshness as freshness_api
from src.api.freshness import router as freshness_router
from src.providers.config import (
    ModelsConfig,
    load_models_config,
    provider_limits_issue,
)
from src.providers.freshness import (
    FreshnessScheduler,
    STATE_DISABLED,
    STATE_FRESH,
    STATE_INCOMPLETE,
    STATE_INVALID,
    STATE_MISSING,
    STATE_STALE,
    sweep_freshness,
)
from src.providers.verification import (
    ALLOWED_QUOTA_FIELDS,
    QuotaEvidenceType,
    provider_capabilities,
)

_FILLED_LIMITS: dict[str, Any] = {
    "rpm": 30,
    "rpd": 1000,
    "tpm": 8000,
    "context_tokens": 128000,
}

# Relative to today so the suite never rots as the calendar moves:
# a fixed date would turn "fresh" fixtures stale once the real clock
# passed the freshness window.
_TODAY = date.today()


def write_catalog(tmp_path: Path, providers: dict[str, dict[str, Any]]) -> Path:
    """Write a tmp models.yaml with full control over quota metadata.

    Each provider dict may set enabled, quota_source (None = omit),
    quota_last_verified (None = omit) and limits overrides.
    """
    doc: dict[str, Any] = {"providers": {}}
    for pid, fields in providers.items():
        limits = dict(_FILLED_LIMITS)
        limits.update(fields.get("limits") or {})
        entry: dict[str, Any] = {
            "base": "openai-compatible",
            "url": "http://127.0.0.1:9/v1",
            "enabled": fields.get("enabled", True),
            "models": [
                {
                    "id": f"{pid}-model",
                    "family": "llama",
                    "roles": ["solver"],
                    "scope": "model",
                    "limits": limits,
                }
            ],
        }
        if "quota_source" in fields:
            entry["quota_source"] = fields["quota_source"]
        if "quota_last_verified" in fields:
            entry["quota_last_verified"] = fields["quota_last_verified"]
        doc["providers"][pid] = entry
    path = tmp_path / "models.yaml"
    path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")
    return path


def _catalog(tmp_path: Path, providers: dict[str, dict[str, Any]]) -> ModelsConfig:
    return load_models_config(write_catalog(tmp_path, providers))


# ── Sweep classification ─────────────────────────────────────────────


def test_sweep_classifies_every_state(tmp_path: Path) -> None:
    """Fresh/stale/missing/invalid/incomplete/disabled map to distinct
    states, with routable only for enabled-and-fresh providers."""
    config = _catalog(
        tmp_path,
        {
            "fresh": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "stale": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
            "missing": {},
            "future": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY + timedelta(days=1)).isoformat(),
            },
            "incomplete": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
                "limits": {"rpm": None},
            },
            "disabled": {"enabled": False, "limits": {"rpm": None, "rpd": None}},
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    states = {p.provider_id: p.state for p in sweep.providers}
    assert states == {
        "fresh": STATE_FRESH,
        "stale": STATE_STALE,
        "missing": STATE_MISSING,
        "future": STATE_INVALID,
        "incomplete": STATE_INCOMPLETE,
        "disabled": STATE_DISABLED,
    }
    routable = {p.provider_id: p.routable for p in sweep.providers}
    assert routable == {
        "fresh": True,
        "stale": False,
        "missing": False,
        "future": False,
        "incomplete": False,
        "disabled": False,
    }
    # Disabled providers are visible for key setup but excluded from the
    # stale list (they cannot route regardless of metadata).
    assert sweep.stale_providers == [
        "stale",
        "missing",
        "future",
        "incomplete",
    ]
    for p in sweep.providers:
        if not p.routable and p.enabled:
            assert p.issue, f"{p.provider_id} must carry an actionable reason"


def test_blank_quota_source_is_missing_not_invalid(tmp_path: Path) -> None:
    """Regression (Codex review): a blank or whitespace-only quota_source
    must classify as missing, mirroring the shared policy's missing-branch
    (config.py treats blank sources as "add quota_source"), so the state
    label can never contradict the issue text."""
    config = _catalog(
        tmp_path,
        {
            "blank": {
                "quota_source": "",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "whitespace": {
                "quota_source": "   ",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    states = {p.provider_id: p.state for p in sweep.providers}
    assert states == {
        "blank": STATE_MISSING,
        "whitespace": STATE_MISSING,
    }
    for p in sweep.providers:
        assert "MISSING" in (p.issue or "")
        assert p.routable is False


def test_sweep_routable_matches_shared_router_policy(tmp_path: Path) -> None:
    """The sweep's routable flag must agree with the router/catalog
    policy (provider_limits_issue) — no second, divergent policy."""
    config = _catalog(
        tmp_path,
        {
            "stale": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=90)).isoformat(),
            },
            "fresh": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    for p in sweep.providers:
        spec = config.providers[p.provider_id]
        issue = provider_limits_issue(p.provider_id, spec, today=_TODAY)
        assert p.routable == (issue is None), p.provider_id


def test_sweep_reports_evidence_for_stale_entry(tmp_path: Path) -> None:
    """A stale provider keeps its source/date/expiry evidence so the UI
    can show *what* to re-check and where."""
    verified = _TODAY - timedelta(days=30)
    config = _catalog(
        tmp_path,
        {
            "stale": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": verified.isoformat(),
            }
        },
    )
    entry = sweep_freshness(config, today=_TODAY).providers[0]
    assert entry.quota_source == "https://example.test/limits"
    assert entry.quota_last_verified == verified.isoformat()
    assert entry.expires_on == (verified + timedelta(days=14)).isoformat()
    assert entry.stale_after_days == 14
    assert entry.issue is not None and "STALE" in entry.issue


def test_present_but_undocumented_source_is_invalid_not_incomplete(
    tmp_path: Path,
) -> None:
    """A present-but-undocumented quota_source classifies as invalid
    (mirroring the shared policy), never as a generic incomplete row.
    Blank/whitespace sources are MISSING per the same policy (see
    test_blank_quota_source_is_missing_not_invalid)."""
    config = _catalog(
        tmp_path,
        {
            "not-a-url": {
                "quota_source": "http://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "dashboard-location": {
                "quota_source": "not a documented location",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    states = {
        p.provider_id: p.state for p in sweep_freshness(config, today=_TODAY).providers
    }
    assert states == {
        "not-a-url": STATE_INVALID,
        "dashboard-location": STATE_INVALID,
    }


def test_extreme_verification_date_does_not_crash_the_sweep(
    tmp_path: Path,
) -> None:
    """A schema-valid date such as 9999-12-31 must not overflow date
    arithmetic and take down the sweep or the status endpoint."""
    config = _catalog(
        tmp_path,
        {
            "far-future": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": date.max.isoformat(),
            }
        },
    )
    entry = sweep_freshness(config, today=_TODAY).providers[0]
    # Future date → invalid; expiry is simply unrepresentable (None).
    assert entry.state == STATE_INVALID
    assert entry.expires_on is None


def test_enabled_provider_with_no_models_is_not_routable(
    tmp_path: Path,
) -> None:
    """Zero-model providers pass per-model validation only because it has
    nothing to iterate; the sweep must report them honestly instead."""
    doc: dict[str, Any] = {
        "providers": {
            "empty": {
                "base": "openai-compatible",
                "url": "http://127.0.0.1:9/v1",
                "enabled": True,
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
                "models": [],
            }
        }
    }
    path = tmp_path / "models.yaml"
    path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")
    config = load_models_config(path)
    entry = sweep_freshness(config, today=_TODAY).providers[0]
    assert entry.state == STATE_INCOMPLETE
    assert entry.routable is False
    assert entry.issue is not None and "NO MODELS" in entry.issue


# ── Scheduler ────────────────────────────────────────────────────────


class GatedSleep:
    """Test double for asyncio.sleep: records delays and parks the loop
    until the test releases it, so sweep counts are deterministic."""

    def __init__(self) -> None:
        self.delays: list[float] = []
        self.gates: list[asyncio.Event] = []

    async def __call__(self, delay: float) -> None:
        self.delays.append(delay)
        gate = asyncio.Event()
        self.gates.append(gate)
        await gate.wait()


async def _wait_for(
    condition: Callable[[], bool],
    *,
    timeout_seconds: float = 5.0,
    what: str = "condition",
) -> None:
    """Wait for an async condition with bounded, scheduler-friendly polling.

    run_sweep offloads catalog loading via asyncio.to_thread. Yielding only
    with sleep(0) can exhaust a fixed number of event-loop turns before the
    worker thread gets CPU time, especially on a busy CI runner. A short
    polling interval gives the worker a chance to finish while retaining a
    finite timeout and fast success when the condition is already true.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_seconds
    while not condition():
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise AssertionError(f"timed out waiting for: {what}")
        await asyncio.sleep(min(0.01, remaining))


def _make_scheduler(
    tmp_path: Path,
    providers: dict[str, dict[str, Any]] | None = None,
    **kwargs: Any,
) -> tuple[FreshnessScheduler, GatedSleep]:
    config = _catalog(
        tmp_path,
        providers
        or {
            "fresh": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            }
        },
    )
    sleep = GatedSleep()
    scheduler = FreshnessScheduler(
        load_config=lambda: config,
        sleep=sleep,
        rng=lambda low, high: 0.0,
        **kwargs,
    )
    return scheduler, sleep


async def test_start_is_non_blocking_and_sweeps_in_background(
    tmp_path: Path,
) -> None:
    """start() must return immediately (no inline sweep) and the first
    sweep must happen inside the spawned background task."""
    scheduler, sleep = _make_scheduler(tmp_path)
    scheduler.start()
    assert scheduler.sweep_count == 0  # start() itself never sweeps
    await _wait_for(
        lambda: scheduler.sweep_count == 1 and len(sleep.gates) == 1,
        what="first background sweep",
    )
    assert scheduler.last_sweep is not None
    await scheduler.stop()
    assert scheduler.sweep_count == 1  # no extra sweeps after stop()


async def test_periodic_delay_uses_jitter_within_bounds(tmp_path: Path) -> None:
    """Refresh delay = 24h ± jitter; jitter keeps checks from bursting."""
    jitter = 0.25
    scheduler, sleep = _make_scheduler(tmp_path, interval_hours=24.0, jitter=jitter)
    scheduler.start()
    await _wait_for(lambda: bool(sleep.delays), what="first periodic delay")
    await scheduler.stop()
    assert sleep.delays, "scheduler must schedule a periodic re-check"
    spread = 24.0 * 3600.0 * jitter
    for delay in sleep.delays:
        assert 24.0 * 3600.0 - spread <= delay <= 24.0 * 3600.0 + spread


async def test_catalog_failure_is_logged_and_scheduler_survives(
    tmp_path: Path,
) -> None:
    """A broken catalog degrades one sweep, not the scheduler loop."""

    def _missing_catalog() -> Any:
        raise FileNotFoundError("models.yaml not found")

    sleep = GatedSleep()
    scheduler = FreshnessScheduler(
        load_config=_missing_catalog,
        sleep=sleep,
        rng=lambda low, high: 0.0,
    )
    scheduler.start()
    await _wait_for(lambda: len(sleep.gates) == 1, what="retry after missing catalog")
    assert scheduler.sweep_count == 0
    assert scheduler.last_sweep is None
    await scheduler.stop()


async def test_stop_is_idempotent_and_restartable(tmp_path: Path) -> None:
    scheduler, _ = _make_scheduler(tmp_path)
    scheduler.start()
    await _wait_for(lambda: scheduler.sweep_count == 1, what="first sweep")
    await scheduler.stop()
    await scheduler.stop()  # second stop must be a no-op
    scheduler.start()  # restart must work after a clean stop
    await _wait_for(lambda: scheduler.sweep_count == 2, what="sweep after restart")
    await scheduler.stop()


async def test_running_reports_liveness_not_registration(
    tmp_path: Path,
) -> None:
    """running is True only while the background task is alive: a stopped
    scheduler must report False so the UI never shows it as active."""
    scheduler, _ = _make_scheduler(tmp_path)
    assert scheduler.running is False  # never started
    scheduler.start()
    assert scheduler.running is True
    await _wait_for(lambda: scheduler.sweep_count == 1, what="one sweep")
    await scheduler.stop()
    assert scheduler.running is False


async def test_permission_error_degrades_one_sweep_not_the_loop() -> None:
    """An unreadable catalog (PermissionError) is retryable: the loop
    survives and keeps its next periodic check scheduled."""

    def _unreadable_catalog() -> Any:
        raise PermissionError(13, "Permission denied", "models.yaml")

    sleep = GatedSleep()
    scheduler = FreshnessScheduler(
        load_config=_unreadable_catalog,
        sleep=sleep,
        rng=lambda low, high: 0.0,
    )
    scheduler.start()
    await _wait_for(lambda: len(sleep.gates) == 1, what="retry after PermissionError")
    assert scheduler.sweep_count == 0
    assert scheduler.last_sweep is None
    assert scheduler.running is True  # loop survived the OSError
    await scheduler.stop()


# ── Endpoint ────────────────────────────────────────────────────────


def _freshness_client() -> TestClient:
    app = FastAPI()
    app.include_router(freshness_router)
    return TestClient(app)


def test_freshness_endpoint_exposes_states_and_capabilities(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """GET /api/providers/freshness reports per-provider state, evidence
    and declared capabilities; a valid key never appears anywhere."""
    config = _catalog(
        tmp_path,
        {
            "groq": {
                "quota_source": "https://console.groq.com/settings/project/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "openrouter": {
                "quota_source": "https://openrouter.ai/settings/limits",
                "quota_last_verified": (_TODAY - timedelta(days=90)).isoformat(),
            },
        },
    )
    monkeypatch.setattr(freshness_api, "load_models_config", lambda: config)
    client = _freshness_client()
    response = client.get("/api/providers/freshness")
    assert response.status_code == 200
    body = response.json()
    by_id = {p["provider_id"]: p for p in body["providers"]}
    assert by_id["groq"]["state"] == STATE_FRESH
    assert by_id["groq"]["routable"] is True
    assert by_id["groq"]["capabilities"]["quota_evidence"] == "response_headers"
    assert by_id["openrouter"]["state"] == STATE_STALE
    assert by_id["openrouter"]["routable"] is False
    assert body["stale_providers"] == ["openrouter"]
    assert "STALE" in by_id["openrouter"]["issue"]
    assert body["scheduler"]["running"] is False
    # The response carries the server's own classification date so clients
    # mirror the backend's `today > expires_on` comparison instead of
    # their local calendar (timezone-skew safety, review 6505630379).
    assert date.fromisoformat(body["classified_on"]) <= date.today()
    # The server's next calendar midnight as an absolute UTC instant —
    # computed with the server's own timezone rules — lets clients
    # re-check at the true calendar boundary instead of re-deriving it
    # from a UTC offset that can go stale across a DST transition
    # (CodeRabbit review).
    next_midnight = datetime.fromisoformat(body["next_midnight_utc"])
    now = datetime.now(UTC)
    assert now < next_midnight <= now + timedelta(hours=25)
    # Key-leak scan: no key material on this surface (none is used).
    assert fake_key not in response.text


async def test_freshness_endpoint_reports_bound_scheduler(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the lifespan owns a *live* scheduler, the endpoint reports
    running=True (liveness, not mere registration)."""
    config = _catalog(
        tmp_path,
        {
            "fresh": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            }
        },
    )
    monkeypatch.setattr(freshness_api, "load_models_config", lambda: config)
    scheduler = FreshnessScheduler(
        load_config=lambda: config,
        sleep=GatedSleep(),
        rng=lambda low, high: 0.0,
    )
    scheduler.start()
    freshness_api.set_scheduler(scheduler)
    try:
        client = _freshness_client()
        body = client.get("/api/providers/freshness").json()
        assert body["scheduler"]["running"] is True
        assert body["scheduler"]["refresh_interval_hours"] == 24.0
    finally:
        await scheduler.stop()
        freshness_api.set_scheduler(None)


def test_freshness_endpoint_503_when_catalog_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _broken() -> Any:
        raise FileNotFoundError("models.yaml not found")

    monkeypatch.setattr(freshness_api, "load_models_config", _broken)
    client = _freshness_client()
    assert client.get("/api/providers/freshness").status_code == 503


# ── Provider capabilities ───────────────────────────────────────────


def test_known_providers_declare_honest_capabilities() -> None:
    """Every configured provider declares what it actually supports,
    grounded in the probes in src/api/keys.py — nothing more."""
    groq = provider_capabilities("groq")
    assert groq.key_validation and groq.model_discovery
    assert groq.quota_evidence == QuotaEvidenceType.response_headers
    assert groq.observable_quota_fields == ["rpd", "tpm"]

    openrouter = provider_capabilities("openrouter")
    assert openrouter.quota_evidence == QuotaEvidenceType.account_api
    # /api/v1/key reports a per-key free-model daily allowance, not the
    # account RPD quota — never conflate key scope with account scope.
    assert openrouter.observable_quota_fields == []
    # RPM/RPD/TPM are not exposed per key: never pretend they are.
    assert "rpm" not in openrouter.observable_quota_fields
    assert "rpd" not in openrouter.observable_quota_fields

    gemini = provider_capabilities("gemini")
    assert gemini.quota_evidence == QuotaEvidenceType.dashboard_manual
    assert gemini.observable_quota_fields == []
    assert gemini.manual_confirmation

    huggingface = provider_capabilities("huggingface")
    # No list endpoint: discovery must not be claimed.
    assert huggingface.model_discovery is False


def test_unknown_provider_gets_conservative_default() -> None:
    """An unregistered provider degrades to fully-manual instead of
    assuming capabilities it does not have."""
    caps = provider_capabilities("brand-new-provider")
    assert caps.key_validation is False
    assert caps.model_discovery is False
    assert caps.quota_evidence == QuotaEvidenceType.none
    assert caps.observable_quota_fields == []
    assert caps.manual_confirmation and "manually" in caps.manual_confirmation


def test_repo_catalog_capabilities_stay_within_allowed_fields() -> None:
    """Observable quota fields must be a subset of rpm/rpd/tpm for every
    provider in the real catalog — no invented quota fields."""
    config = load_models_config()
    for provider_id in config.providers:
        caps = provider_capabilities(provider_id)
        assert set(caps.observable_quota_fields) <= ALLOWED_QUOTA_FIELDS
        assert caps.quota_evidence is not None
