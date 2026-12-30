"""Offline tests for quota-metadata freshness sweep + scheduler (#39).

Everything is offline: catalogs are tmp models.yaml files, the scheduler
uses injectable sleep/rng, and the endpoint is tested against a
monkeypatched catalog loader. No network and no keys are used; the
sentinel fake key is asserted absent from every response surface
(AGENTS.md section 5 key-leak scan).
"""

import asyncio
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta, tzinfo
from pathlib import Path
from typing import Any

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

import src.api.freshness as freshness_api
from src.api.freshness import router as freshness_router
from src.providers.config import (
    QUOTA_METADATA_MAX_AGE_DAYS,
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
        models = fields.get("models")
        if models is None:
            models = [
                {
                    "id": f"{pid}-model",
                    "family": fields.get("family", "llama"),
                    "roles": fields.get("roles", ["solver"]),
                    "scope": "model",
                    "limits": limits,
                }
            ]
        entry: dict[str, Any] = {
            "base": "openai-compatible",
            "url": "http://127.0.0.1:9/v1",
            "enabled": fields.get("enabled", True),
            "models": models,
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
    classified_on = date.fromisoformat(body["classified_on"])
    assert classified_on <= date.today()
    # The server's next calendar midnight as an absolute UTC instant —
    # computed with the server's own timezone rules — lets clients
    # re-check at the true calendar boundary instead of re-deriving it
    # from a UTC offset that can go stale across a DST transition
    # (CodeRabbit review). Permit an already-passed instant when the
    # sweep captured classified_on just before local midnight and the
    # response completed after it (codex P3 review).
    next_midnight = datetime.fromisoformat(body["next_midnight_utc"])
    target = classified_on + timedelta(days=1)
    assert next_midnight.astimezone().date() == target
    assert (next_midnight - timedelta(seconds=1)).astimezone().date() < target
    # Key-leak scan: no key material on this surface (none is used).
    assert fake_key not in response.text


def test_next_server_midnight_is_first_instant_of_next_local_day() -> None:
    """_next_server_midnight resolves the *first instant* of the local
    day after the classified date using the OS's zone rules (DST-aware),
    not a fixed offset captured now (codex review): the instant itself is
    on the target day — a spring-forward midnight may not exist, in
    which case the day starts at the transition instant — the second
    before it is still on the previous day, and no microseconds leak
    (matching the sweep's checked_at precision)."""
    boundary = freshness_api._next_server_midnight(_TODAY)
    target = _TODAY + timedelta(days=1)
    assert boundary.astimezone().date() == target
    assert (boundary - timedelta(seconds=1)).astimezone().date() < target
    assert boundary.microsecond == 0


class _Santiago2026TZ(tzinfo):
    """Self-contained America/Santiago rules for 2026 midnight DST tests.

    Avoids requiring ``tzdata`` on native Windows installs (codex P1 /
    maintainer review 6522381449). Both 2026 transitions sit at local 24:00:

    * Fall-back at 2026-04-05T03:00Z: 24:00 -03 -> 23:00 -04 (standard).
    * Spring-forward at 2026-09-06T04:00Z: 24:00 -04 -> 01:00 -03 (DST).
    """

    _FALL_BACK_UTC = datetime(2026, 4, 5, 3, 0, tzinfo=UTC)
    _SPRING_FORWARD_UTC = datetime(2026, 9, 6, 4, 0, tzinfo=UTC)
    _DST_OFFSET = timedelta(hours=-3)
    _STD_OFFSET = timedelta(hours=-4)

    def _is_std_utc(self, utc_instant: datetime) -> bool:
        return self._FALL_BACK_UTC <= utc_instant < self._SPRING_FORWARD_UTC

    def fromutc(self, dt: datetime) -> datetime:
        utc_instant = dt.replace(tzinfo=UTC)
        is_std = self._is_std_utc(utc_instant)
        offset = self._STD_OFFSET if is_std else self._DST_OFFSET
        local = dt + offset
        # PEP 495: mark the second occurrence of the repeated fall-back hour
        # (2026-04-04 23:00–23:59:59) with fold=1 so utcoffset() picks -04:00.
        if is_std and not self._is_std_utc(
            local.replace(tzinfo=UTC) - self._DST_OFFSET
        ):
            return local.replace(fold=1)
        return local.replace(fold=0)

    def utcoffset(self, dt: datetime | None) -> timedelta | None:
        if dt is None:
            return None
        # Resolve local wall time to UTC using fold for the repeated hour
        # (2026-04-04 23:00–23:59:59).
        candidate = dt.replace(tzinfo=UTC)
        if dt.fold == 1:
            utc_guess = candidate - self._STD_OFFSET
            if self._is_std_utc(utc_guess):
                return self._STD_OFFSET
        utc_guess = candidate - self._DST_OFFSET
        return self._STD_OFFSET if self._is_std_utc(utc_guess) else self._DST_OFFSET

    def dst(self, dt: datetime | None) -> timedelta | None:
        offset = self.utcoffset(dt)
        if offset is None:
            return None
        return offset - self._STD_OFFSET

    def tzname(self, dt: datetime | None) -> str | None:
        offset = self.utcoffset(dt)
        if offset is None:
            return None
        return "CLT" if offset == self._STD_OFFSET else "CLST"


def test_next_server_midnight_resolves_dst_transition_at_local_midnight() -> None:
    """_next_server_midnight applies the *target date's* zone rules around a
    DST transition at local midnight (maintainer-requested regression test,
    review discussion_r5065879889), instead of the fixed offset captured at
    request time — the machine's local zone has no DST, so a self-contained
    tzinfo pins America/Santiago's 2026 transitions (both at local 24:00)
    without requiring external IANA ``tzdata`` on Windows.

    * Fall-back (DST ends, classified 2026-04-04): 24:00 on April 4 local
      jumps back to 23:00 standard time, so the server's calendar first
      reaches April 5 at 04:00Z. The buggy fixed-offset resolution —
      April 4's -03 applied to April 5's midnight — would place the
      boundary an hour early at 03:00Z, while local time is still April 4.
    * Spring-forward (DST starts, classified 2026-09-05): local midnight
      on September 6 does not exist (24:00 jumps to 01:00), so September 6
      begins at the transition instant, 04:00Z — not at a nonexistent
      00:00 wall time.
    """
    tz = _Santiago2026TZ()

    fall_back = freshness_api._next_server_midnight(date(2026, 4, 4), tz)
    assert fall_back == datetime(2026, 4, 5, 4, 0, tzinfo=UTC)
    assert (fall_back - timedelta(seconds=1)).astimezone(tz).date() == date(2026, 4, 4)

    spring_forward = freshness_api._next_server_midnight(date(2026, 9, 5), tz)
    assert spring_forward == datetime(2026, 9, 6, 4, 0, tzinfo=UTC)
    assert (spring_forward - timedelta(seconds=1)).astimezone(tz).date() == date(
        2026, 9, 5
    )


def test_freshness_boundary_follows_classification_date(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A response whose sweep was classified before the server's current
    day — a request that spans midnight — must carry the boundary of the
    *classified* day, which has already passed, so clients re-check
    immediately instead of trusting tomorrow's midnight for yesterday's
    states (CodeRabbit/codex reviews)."""
    config = _catalog(
        tmp_path,
        {
            "groq": {
                "quota_source": "https://console.groq.com/settings/project/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    monkeypatch.setattr(freshness_api, "load_models_config", lambda: config)
    sweep = sweep_freshness(config)
    classified_yesterday = sweep.model_copy(
        update={"classified_on": _TODAY - timedelta(days=1)}
    )
    monkeypatch.setattr(
        freshness_api, "sweep_freshness", lambda _config: classified_yesterday
    )
    client = _freshness_client()
    body = client.get("/api/providers/freshness").json()
    assert date.fromisoformat(body["classified_on"]) == _TODAY - timedelta(days=1)
    boundary = datetime.fromisoformat(body["next_midnight_utc"])
    # The boundary is the first midnight *after the classified day* —
    # today's local midnight, already passed. The pre-fix boundary was
    # derived from the request clock and pointed at tomorrow instead,
    # keeping yesterday's verdicts current for almost a day.
    assert boundary.astimezone().date() == _TODAY
    assert boundary <= datetime.now(UTC) + timedelta(seconds=2)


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


# ── Family headroom & state grouping (#188) ─────────────────────────


def test_family_headroom_ok_with_four_families(tmp_path: Path) -> None:
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pc": {
                "family": "gemini",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pd": {
                "family": "mistral",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "OK"
    assert hr.families_count == 4
    assert hr.routable_providers_count == 4
    assert hr.headroom_above_minimum == 2
    assert hr.low_headroom is False
    assert hr.blocked is False
    assert hr.warning is None
    assert hr.missing_roles == []
    assert len(hr.reasons) == 1
    assert sweep.providers_by_state.fresh == ["pa", "pb", "pc", "pd"]


def test_family_headroom_three_families_ok_with_informational_note(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pc": {
                "family": "gemini",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "stale_prov": {
                "family": "gemma",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "OK"
    assert hr.families_count == 3
    assert hr.headroom_above_minimum == 1
    assert hr.low_headroom is False
    assert hr.blocked is False
    assert hr.warning is None
    assert len(hr.reasons) == 2
    assert "Only 1 spare model family remains above the minimum of 2" in hr.reasons[1]
    assert "stale: stale_prov" in hr.reasons[1]


def test_family_headroom_two_families_warns_with_state_breakdown(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "fresh_a": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "fresh_b": {
                "family": "qwen",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "stale_p": {
                "family": "gemma",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
            "missing_p": {"family": "nemotron", "roles": ["critic"]},
            "invalid_p": {
                "family": "deepseek",
                "roles": ["solver"],
                "quota_source": "http://insecure.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "incomplete_p": {
                "family": "mistral",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
                "limits": {"rpd": None},
            },
            "off_p": {"enabled": False, "family": "phi", "roles": ["solver"]},
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    by_state = sweep.providers_by_state
    assert by_state.fresh == ["fresh_a", "fresh_b"]
    assert by_state.stale == ["stale_p"]
    assert by_state.missing == ["missing_p"]
    assert by_state.invalid == ["invalid_p"]
    assert by_state.incomplete == ["incomplete_p"]
    assert by_state.disabled == ["off_p"]

    hr = sweep.family_headroom
    assert hr.level == "WARN"
    assert hr.low_headroom is True
    assert hr.blocked is False
    assert hr.families_count == 2
    assert hr.headroom_above_minimum == 0
    assert hr.warning is not None
    assert "stale: stale_p" in hr.warning
    assert "missing: missing_p" in hr.warning
    assert "invalid: invalid_p" in hr.warning
    assert "incomplete: incomplete_p" in hr.warning
    assert "off_p" not in hr.warning


@pytest.mark.parametrize("fresh_count", [0, 1])
def test_family_headroom_below_minimum_is_blocked(
    tmp_path: Path, fresh_count: int
) -> None:
    providers: dict[str, dict[str, Any]] = {
        "stale_p": {
            "family": "gemma",
            "roles": ["solver", "critic"],
            "quota_source": "https://example.test/limits",
            "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
        },
        "incomplete_p": {
            "family": "mistral",
            "roles": ["solver", "critic"],
            "quota_source": "https://example.test/limits",
            "quota_last_verified": _TODAY.isoformat(),
            "limits": {"rpd": None},
        },
    }
    if fresh_count == 1:
        providers["fresh_a"] = {
            "family": "llama",
            "roles": ["solver", "critic"],
            "quota_source": "https://example.test/limits",
            "quota_last_verified": _TODAY.isoformat(),
        }
    sweep = sweep_freshness(_catalog(tmp_path, providers), today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.low_headroom is True
    assert hr.families_count == fresh_count
    assert hr.headroom_above_minimum == 0
    assert hr.warning is not None
    assert "stale: stale_p" in hr.warning
    assert "incomplete: incomplete_p" in hr.warning


def test_duplicate_family_across_fresh_providers_counts_once(tmp_path: Path) -> None:
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.families_ready == ["llama"]
    assert hr.families_count == 1
    assert hr.routable_providers_count == 2


def test_family_headroom_missing_critic_role_is_blocked(tmp_path: Path) -> None:
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "critic_stale": {
                "family": "mistral",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.headroom_above_minimum == 0
    assert hr.warning is not None and "critic" in hr.warning
    assert "Runs are blocked until verified quota metadata covers them." in hr.warning
    assert "stale: critic_stale" in hr.warning


def test_family_headroom_missing_critic_with_three_families_reports_headroom(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pc": {
                "family": "gemini",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.families_count == 3
    assert hr.headroom_above_minimum == 1


def test_family_headroom_missing_role_without_metadata_exclusion(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "critic_disabled": {
                "family": "mistral",
                "roles": ["critic"],
                "enabled": False,
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.warning is not None
    assert "critic" in hr.warning
    assert "enabled catalog models cover them" in hr.warning
    assert "quota metadata" not in hr.warning.lower()
    assert "critic_disabled" not in hr.warning


def test_family_headroom_missing_role_also_reports_the_family_shortfall(
    tmp_path: Path,
) -> None:
    """One solver-only provider needs a critic and a second family."""
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    hr = sweep_freshness(config, today=_TODAY).family_headroom
    assert hr.level == "BLOCKED"
    assert hr.missing_roles == ["critic"]
    assert hr.warning is not None
    assert "provide at least 2 distinct usable model families" in hr.warning


def test_family_headroom_missing_roles_with_partial_metadata_exclusion(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "solver_stale": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic", "solver"]
    assert hr.warning is not None
    assert (
        "enabled catalog models and verified quota metadata cover them "
        "and provide at least 2 distinct usable model families." in hr.warning
    )
    assert "stale: solver_stale" in hr.warning


def test_family_headroom_missing_critic_same_family_warns_family_shortfall(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "solver_fresh": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "critic_stale": {
                "family": "llama",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.warning is not None
    assert "stale: critic_stale" in hr.warning
    assert (
        "Runs are blocked until verified quota metadata covers them "
        "and another distinct model family is enabled "
        "(at least 2 distinct usable model families required)."
    ) in hr.warning


def test_family_headroom_non_core_stale_family_does_not_suppress_shortfall(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "solver_fresh": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "critic_stale": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
                "models": [
                    {
                        "id": "critic-llama",
                        "family": "llama",
                        "roles": ["critic"],
                        "scope": "model",
                        "limits": dict(_FILLED_LIMITS),
                    },
                    {
                        "id": "researcher-qwen",
                        "family": "qwen",
                        "roles": ["researcher"],
                        "scope": "model",
                        "limits": dict(_FILLED_LIMITS),
                    },
                ],
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.warning is not None
    assert "stale: critic_stale" in hr.warning
    assert (
        "another distinct model family is enabled "
        "(at least 2 distinct usable model families required)."
    ) in hr.warning


def test_family_headroom_missing_critic_distinct_stale_family_no_extra_family(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "solver_fresh": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "critic_stale": {
                "family": "qwen",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.warning is not None
    assert "stale: critic_stale" in hr.warning
    assert (
        "Runs are blocked until verified quota metadata covers them "
        "and restores at least 2 distinct usable model families." in hr.warning
    )
    assert "another distinct model family" not in hr.warning


def test_family_headroom_missing_critic_lists_stale_critic_and_distinct_solver(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "solver_fresh": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "critic_stale": {
                "family": "llama",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
            "solver_stale": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.warning is not None
    assert (
        "Excluded by quota metadata — stale: critic_stale, solver_stale." in hr.warning
    )
    # Refreshing only the critic provider would still leave one family.
    assert (
        "Runs are blocked until verified quota metadata covers them "
        "and restores at least 2 distinct usable model families." in hr.warning
    )
    assert "another distinct model family" not in hr.warning


@pytest.mark.parametrize("fresh", [None, "stale_a"])
def test_family_headroom_advice_names_the_family_minimum_when_all_stale(
    tmp_path: Path, fresh: str | None
) -> None:
    """Refreshing one provider can cover both roles and still leave one family."""
    config = _catalog(
        tmp_path,
        {
            provider: {
                "family": family,
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (
                    _TODAY if provider == fresh else _TODAY - timedelta(days=30)
                ).isoformat(),
            }
            for provider, family in (("stale_a", "llama"), ("stale_b", "qwen"))
        },
    )
    hr = sweep_freshness(config, today=_TODAY).family_headroom
    assert hr.level == "BLOCKED"
    assert hr.warning is not None
    if fresh is None:
        assert (
            "Runs are blocked until verified quota metadata covers them "
            "and restores at least 2 distinct usable model families." in hr.warning
        )
    else:
        assert hr.missing_roles == []


def test_family_headroom_missing_critic_with_stale_distinct_solver_only(
    tmp_path: Path,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "solver_fresh": {
                "family": "llama",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "solver_stale": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    hr = sweep.family_headroom
    assert hr.level == "BLOCKED"
    assert hr.blocked is True
    assert hr.missing_roles == ["critic"]
    assert hr.warning is not None
    assert (
        "Additional distinct family excluded by quota metadata — stale: solver_stale."
        in hr.warning
    )
    assert (
        "Runs are blocked until enabled catalog models cover the missing "
        "role(s) and provide at least 2 distinct usable model families; "
        "refreshing metadata-excluded providers only adds another distinct family "
        "and will not supply the missing role(s)." in hr.warning
    )
    assert "verified quota metadata covers them" not in hr.warning
    assert (
        "verified quota metadata restores another distinct model family"
        not in hr.warning
    )


def test_provider_families_list_only_core_role_families(tmp_path: Path) -> None:
    """A researcher-only family does not count as a solver/critic family."""
    config = _catalog(
        tmp_path,
        {
            "pa": {
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
                "models": [
                    {
                        "id": f"pa-{family}",
                        "family": family,
                        "roles": [role],
                        "scope": "model",
                        "limits": dict(_FILLED_LIMITS),
                    }
                    for family, role in (("llama", "solver"), ("qwen", "researcher"))
                ],
            }
        },
    )
    assert sweep_freshness(config, today=_TODAY).providers[0].families == ["llama"]


def test_family_headroom_matches_router_diversity_gate(tmp_path: Path) -> None:
    from src.providers.router import ModelRouter

    config = _catalog(
        tmp_path,
        {
            "pa": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "researcher"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pc": {
                "family": "gemini",
                "roles": ["researcher"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pd": {
                "family": "mistral",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    sweep = sweep_freshness(config, today=_TODAY)
    gate = ModelRouter(
        config=config, keys={"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    ).diversity_gate()
    assert sweep.family_headroom.level == gate.level
    assert sweep.family_headroom.families_ready == gate.families_ready
    assert sweep.family_headroom.families_count == gate.families_count
    assert sweep.family_headroom.roles_ready == gate.roles_ready


def test_headroom_snapshots_follow_metadata_expiry(tmp_path: Path) -> None:
    """The same catalog moves from OK to BLOCKED as its metadata ages out."""
    verified = {
        "quota_source": "https://example.test/limits",
        "quota_last_verified": _TODAY.isoformat(),
        "roles": ["solver", "critic"],
    }
    config = _catalog(
        tmp_path,
        {
            "pa": {**verified, "family": "gpt-oss"},
            "pb": {**verified, "family": "qwen"},
            "pc": {**verified, "family": "gemini"},
            "old": {
                **verified,
                "family": "gemma",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
            "partial": {**verified, "family": "mistral", "limits": {"rpd": None}},
            "bare": {"family": "llama", "roles": ["solver", "critic"]},
        },
    )

    fresh_day = sweep_freshness(config, today=_TODAY)
    assert fresh_day.providers_by_state.fresh == ["pa", "pb", "pc"]
    assert fresh_day.providers_by_state.stale == ["old"]
    assert fresh_day.providers_by_state.incomplete == ["partial"]
    assert fresh_day.providers_by_state.missing == ["bare"]
    assert fresh_day.family_headroom.level == "OK"
    assert fresh_day.family_headroom.families_count == 3
    assert fresh_day.family_headroom.headroom_above_minimum == 1
    assert len(fresh_day.family_headroom.reasons) == 2

    # Past the freshness window every dated provider expires -> BLOCKED.
    expired_day = sweep_freshness(
        config, today=_TODAY + timedelta(days=QUOTA_METADATA_MAX_AGE_DAYS + 1)
    )
    assert expired_day.providers_by_state.fresh == []
    assert expired_day.providers_by_state.stale == ["pa", "pb", "pc", "old", "partial"]
    assert expired_day.family_headroom.level == "BLOCKED"
    assert expired_day.family_headroom.families_count == 0
    assert expired_day.family_headroom.warning is not None
    assert "stale: pa, pb, pc, old, partial" in expired_day.family_headroom.warning


def test_repo_catalog_keeps_unknown_limits_null() -> None:
    """Unknown limits in the real catalog remain None (never invented)."""
    config = load_models_config()
    assert config.limits_of("mistral", "mistral-small-latest").rpd is None
    assert config.limits_of("openrouter", "google/gemma-4-26b-a4b-it:free").rpd is None


async def test_scheduler_logs_headroom_warn_error_and_info_note(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import src.providers.freshness as freshness_mod

    recorded: list[tuple[str, str]] = []

    class _SpyLogger:
        def info(self, msg: str) -> None:
            recorded.append(("info", msg))

        def warning(self, msg: str) -> None:
            recorded.append(("warning", msg))

        def error(self, msg: str) -> None:
            recorded.append(("error", msg))

    monkeypatch.setattr(freshness_mod, "logger", _SpyLogger())

    # BLOCKED (1 fresh family)
    (tmp_path / "b").mkdir()
    blocked_cfg = _catalog(
        tmp_path / "b",
        {
            "pa": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": (_TODAY - timedelta(days=30)).isoformat(),
            },
        },
    )
    await FreshnessScheduler(load_config=lambda: blocked_cfg).run_sweep()
    assert any(
        lvl == "error" and "Model-family headroom BLOCKED" in msg and "stale: pb" in msg
        for lvl, msg in recorded
    )

    # WARN (2 fresh families)
    recorded.clear()
    (tmp_path / "w").mkdir()
    warn_cfg = _catalog(
        tmp_path / "w",
        {
            "pa": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pc": {
                "family": "mistral",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
                "limits": {"rpd": None},
            },
        },
    )
    await FreshnessScheduler(load_config=lambda: warn_cfg).run_sweep()
    assert any(
        lvl == "warning"
        and "Model-family headroom WARN" in msg
        and "incomplete: pc" in msg
        for lvl, msg in recorded
    )

    # OK with 3 fresh families -> non-blocking INFO note
    recorded.clear()
    (tmp_path / "o").mkdir()
    ok3_cfg = _catalog(
        tmp_path / "o",
        {
            "pa": {
                "family": "llama",
                "roles": ["solver", "critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "pc": {
                "family": "gemini",
                "roles": ["critic"],
                "quota_source": "https://example.test/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
        },
    )
    await FreshnessScheduler(load_config=lambda: ok3_cfg).run_sweep()
    assert not any(lvl in ("warning", "error") for lvl, _ in recorded)
    assert any(
        lvl == "info" and "Only 1 spare model family remains" in msg
        for lvl, msg in recorded
    )


def test_freshness_endpoint_exposes_family_headroom_and_state_groups(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    config = _catalog(
        tmp_path,
        {
            "groq": {
                "family": "gpt-oss",
                "roles": ["solver", "critic"],
                "quota_source": "https://console.groq.com/settings/project/limits",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "gemini": {
                "family": "gemini",
                "roles": ["solver", "critic"],
                "quota_source": "https://aistudio.google.com/rate-limit",
                "quota_last_verified": _TODAY.isoformat(),
            },
            "openrouter": {
                "family": "gemma",
                "roles": ["solver"],
                "quota_source": "https://openrouter.ai/settings/limits",
                "quota_last_verified": (_TODAY - timedelta(days=90)).isoformat(),
            },
        },
    )
    monkeypatch.setattr(freshness_api, "load_models_config", lambda: config)
    response = _freshness_client().get("/api/providers/freshness")
    assert response.status_code == 200
    body = response.json()
    assert body["providers_by_state"] == {
        "fresh": ["groq", "gemini"],
        "stale": ["openrouter"],
        "missing": [],
        "invalid": [],
        "incomplete": [],
        "disabled": [],
    }
    hr = body["family_headroom"]
    assert hr["level"] == "WARN"
    assert hr["low_headroom"] is True
    assert hr["blocked"] is False
    assert hr["families_ready"] == ["gpt-oss", "gemini"]
    assert "stale: openrouter" in hr["warning"]
    by_id = {p["provider_id"]: p for p in body["providers"]}
    assert by_id["groq"]["families"] == ["gpt-oss"]
    assert by_id["openrouter"]["families"] == ["gemma"]
    assert fake_key not in response.text
