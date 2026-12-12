"""Quota limiter tests: windows, cooldowns, day rollover, router skip.

All hermetic (in-memory SQLite, short windows, no network). Custom
catalogs come from tmp models.yaml files; the repo catalog is only read,
never written.
"""

import asyncio
import time
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.database.base import Base
from src.database.models import QuotaUsage
from src.orchestration.planner import Planner
from src.providers.config import KNOWN_FAMILIES, load_models_config
from src.providers.mock_provider import MockProvider
from src.providers.quota import (
    QuotaExhausted,
    QuotaLimiter,
    fingerprint_key,
    get_limiter,
    today_str,
)
from src.providers.router import ModelRouter
from tests.conftest import make_models_yaml

BASE_LIMITS = {"rpm": 1000, "rpd": 1000, "tpm": 10000, "context_tokens": 32000}


def _quota_providers() -> dict:
    """alpha (tight rpm) / beta (roomy) / gamma (defaults), all filled."""
    return {
        "alpha": [
            {
                "id": "alpha-fast",
                "family": "gpt-oss",
                "roles": ["solver", "planner"],
                "limits": {"rpm": 2, "rpd": 10, "tpm": "unlimited"},
            }
        ],
        "beta": [
            {
                "id": "beta-strong",
                "family": "qwen",
                "roles": ["solver", "critic", "synthesizer"],
                "limits": dict(BASE_LIMITS),
            }
        ],
        "gamma": [
            {
                "id": "gamma-flash",
                "family": "gemini",
                "roles": ["researcher", "planner"],
                "limits": dict(BASE_LIMITS),
            }
        ],
    }


def _day_providers() -> dict:
    """alpha with a tiny daily quota (model renamed to prove yaml-only ids)."""
    providers = _quota_providers()
    providers["alpha"] = [
        {
            "id": "solo-day",
            "family": "gpt-oss",
            "roles": ["solver", "planner"],
            "limits": {"rpm": 1000, "rpd": 3, "tpm": "unlimited"},
        }
    ]
    return providers


def _tpm_providers() -> dict:
    """alpha with a tiny token-per-minute window."""
    providers = _quota_providers()
    providers["alpha"] = [
        {
            "id": "solo-tpm",
            "family": "gpt-oss",
            "roles": ["solver", "planner"],
            "limits": {"rpm": 1000, "rpd": "unlimited", "tpm": 100},
        }
    ]
    return providers


def _tpd_providers() -> dict:
    """alpha with a tiny token-per-day budget (tracked like rpd)."""
    providers = _quota_providers()
    providers["alpha"] = [
        {
            "id": "solo-tpd",
            "family": "gpt-oss",
            "roles": ["solver", "planner"],
            "limits": {"rpm": 1000, "rpd": "unlimited", "tpm": "unlimited", "tpd": 200},
        }
    ]
    return providers


def _factory():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(bind=engine)
    return sessionmaker(bind=engine)


def _limiter(tmp_path, providers=None, **kwargs):
    path = make_models_yaml(tmp_path, providers or _quota_providers())
    config = load_models_config(path)
    args = {
        "config": config,
        "session_factory": _factory(),
        "window_seconds": 2.0,
        "max_wait_seconds": 30.0,
        "max_in_flight": 5,
    }
    args.update(kwargs)
    return QuotaLimiter(**args), config


# ── Fingerprints ──────────────────────────────────────────────────


def test_fingerprint_stable_opaque_and_salted() -> None:
    left = fingerprint_key("k-secret")
    assert left == fingerprint_key("k-secret")
    assert len(left) == 16
    assert "k-secret" not in left
    assert fingerprint_key("k-other") != left
    assert fingerprint_key("k-secret", salt="pepper") != left


# ── Sliding windows ───────────────────────────────────────────────


async def test_rpm_window_waits_for_slot(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path)
    fingerprint = fingerprint_key("k1")
    async with await limiter.acquire("alpha", fingerprint, "alpha-fast"):
        pass
    async with await limiter.acquire("alpha", fingerprint, "alpha-fast"):
        pass
    started = time.monotonic()
    async with await limiter.acquire("alpha", fingerprint, "alpha-fast"):
        pass
    assert time.monotonic() - started >= 1.8


async def test_rpm_exhaustion_raises_when_wait_too_long(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, max_wait_seconds=0.3)
    fingerprint = fingerprint_key("k1")
    async with await limiter.acquire("alpha", fingerprint, "alpha-fast"):
        pass
    async with await limiter.acquire("alpha", fingerprint, "alpha-fast"):
        pass
    with pytest.raises(QuotaExhausted):
        await limiter.acquire("alpha", fingerprint, "alpha-fast")


async def test_tpm_window_counts_estimated_tokens(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k1")
    async with await limiter.acquire("alpha", fingerprint, "solo-tpm", est_tokens=60):
        pass
    assert limiter.remaining("alpha", fingerprint, "solo-tpm")["tpm_remaining"] == 40
    with pytest.raises(QuotaExhausted):
        await limiter.acquire("alpha", fingerprint, "solo-tpm", est_tokens=60)


async def test_parallel_calls_share_concurrency_cap(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, max_in_flight=2)
    fingerprint = fingerprint_key("k-beta")
    active = 0
    peak = 0

    async def worker() -> None:
        nonlocal active, peak
        async with await limiter.acquire("beta", fingerprint, "beta-strong"):
            active += 1
            peak = max(peak, active)
            await asyncio.sleep(0.2)
            active -= 1

    await asyncio.gather(*[worker() for _ in range(5)])
    assert peak <= 2
    assert peak == 2


# ── Cooldowns ─────────────────────────────────────────────────────


async def test_429_report_triggers_cooldown(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path)
    fingerprint = fingerprint_key("k1")
    async with await limiter.acquire("alpha", fingerprint, "alpha-fast"):
        pass
    assert not limiter.is_exhausted("alpha", fingerprint, "alpha-fast")
    limiter.report_429("alpha", fingerprint, "alpha-fast", retry_after=60.0)
    assert limiter.is_exhausted("alpha", fingerprint, "alpha-fast")
    assert limiter.remaining("alpha", fingerprint, "alpha-fast")["cooldown_seconds"] > 0
    started = time.monotonic()
    with pytest.raises(QuotaExhausted):
        await limiter.acquire("alpha", fingerprint, "alpha-fast")
    assert time.monotonic() - started < 1.0


async def test_429_without_retry_after_uses_default(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path)
    fingerprint = fingerprint_key("k1")
    limiter.report_429("alpha", fingerprint, "alpha-fast", retry_after=None)
    assert limiter.remaining("alpha", fingerprint, "alpha-fast")["cooldown_seconds"] > 0


# ── Daily counters + rollover ─────────────────────────────────────


async def test_day_rollover_resets_counters(tmp_path) -> None:
    factory = _factory()
    limiter, _config = _limiter(
        tmp_path, providers=_day_providers(), session_factory=factory
    )
    fingerprint = fingerprint_key("k-day")
    yesterday = (date.fromisoformat(today_str()) - timedelta(days=1)).isoformat()

    db = factory()
    db.add(
        QuotaUsage(
            provider="alpha",
            key_fingerprint=fingerprint,
            day=yesterday,
            model_id="solo-day",
            count=3,
        )
    )
    db.commit()
    db.close()

    assert limiter.remaining("alpha", fingerprint, "solo-day")["rpd_remaining"] == 3
    for _ in range(3):
        async with await limiter.acquire("alpha", fingerprint, "solo-day"):
            pass
    assert limiter.remaining("alpha", fingerprint, "solo-day")["rpd_remaining"] == 0
    with pytest.raises(QuotaExhausted):
        await limiter.acquire("alpha", fingerprint, "solo-day")
    assert limiter.is_exhausted("alpha", fingerprint, "solo-day")

    db = factory()
    rows = db.query(QuotaUsage).filter(QuotaUsage.provider == "alpha").all()
    by_day = {row.day: row.count for row in rows}
    assert by_day[yesterday] == 3  # yesterday untouched
    assert by_day[today_str()] == 3
    for row in rows:
        assert row.key_fingerprint == fingerprint
        assert row.model_id == "solo-day"
        assert "k-day" not in row.key_fingerprint
    db.close()


# ── Router + planner + status integration ─────────────────────────


def test_router_skips_exhausted_key(tmp_path) -> None:
    limiter, config = _limiter(tmp_path)
    keys = {"alpha": "k1", "beta": "k2", "gamma": "k3"}
    router = ModelRouter(config=config, keys=keys, limiter=limiter)
    assert router.get_live_count() == 3
    assert router.route("solver").provider_name == "alpha"

    limiter.report_429("alpha", fingerprint_key("k1"), "alpha-fast", retry_after=60.0)
    skipped = router.route("solver")
    assert skipped.provider_name == "beta"
    assert skipped.model == "beta-strong"
    assert router.route("solver", prefer_provider="alpha").provider_name == "beta"


async def test_planner_reads_capacity() -> None:
    stub = SimpleNamespace(
        route_for_planning=lambda: SimpleNamespace(
            provider=MockProvider(), model="m", provider_name="x"
        ),
        capacity_estimate=lambda minutes: {"per_provider": {"x": 5}, "total": 5},
    )
    plan = await Planner(stub).plan("What is the mock answer?", 3)
    assert plan.capacity == {"per_provider": {"x": 5}, "total": 5}


async def test_planner_without_capacity_support(mock_router) -> None:
    plan = await Planner(mock_router).plan("What is the mock answer?", 3)
    assert plan.capacity is None


async def test_status_reflects_limiter_remaining() -> None:
    from src.api.keys import providers_status

    response = await providers_status()
    assert response.providers != []
    for entry in response.providers:
        assert set(entry.families) <= set(KNOWN_FAMILIES)
        assert entry.rpm_remaining is None or entry.rpm_remaining >= 0
        assert entry.rpd_remaining is None or entry.rpd_remaining >= 0
        assert entry.cooldown_seconds >= 0


def test_account_scope_counts_one_shared_pool(tmp_path) -> None:
    """OpenRouter-style: two account-scope models share ONE rpd pool —
    the snapshot lists it once and capacity counts it once (35, not 70)."""
    from src.orchestration.capacity import KeyBudget, affordable_calls

    providers = {
        "or": [
            {
                "id": "free-a",
                "family": "gemma",
                "roles": ["solver"],
                "scope": "account",
                "limits": {"rpm": 20, "rpd": 50, "tpm": "unlimited"},
            },
            {
                "id": "free-b",
                "family": "nemotron",
                "roles": ["solver"],
                "scope": "account",
                "limits": {"rpm": 20, "rpd": 50, "tpm": "unlimited"},
            },
        ],
    }
    limiter, config = _limiter(tmp_path, providers=providers)
    router = ModelRouter(config=config, keys={"or": "k1"}, limiter=limiter)
    entries = [e for e in router.quota_snapshot() if e["provider"] == "or"]
    assert len(entries) == 1
    keys = [
        KeyBudget(
            provider=e["provider"],
            rpm_limit=e["rpm_limit"],
            rpd_remaining=e["rpd_remaining"],
            tpm_limit=e.get("tpm_limit"),
            tpd_remaining=e.get("tpd_remaining"),
        )
        for e in entries
    ]
    assert affordable_calls(keys, 5) == int(min(100, 50) * 0.7) == 35


def test_shared_singleton_exists() -> None:
    assert get_limiter() is get_limiter()


# ── Scopes: model buckets vs shared account buckets ───────────────


def _scoped_providers() -> dict:
    return {
        "solo": [
            {
                "id": "solo-a",
                "family": "qwen",
                "roles": ["solver"],
                "limits": {"rpm": 1000, "rpd": 5, "tpm": "unlimited"},
            },
            {
                "id": "solo-b",
                "family": "gemini",
                "roles": ["solver"],
                "limits": {"rpm": 1000, "rpd": 5, "tpm": "unlimited"},
            },
        ],
        "shared": [
            {
                "id": "shared-a",
                "family": "qwen",
                "roles": ["solver"],
                "scope": "account",
                "limits": {"rpm": 1000, "rpd": 4, "tpm": "unlimited"},
            },
            {
                "id": "shared-b",
                "family": "gemini",
                "roles": ["solver"],
                "scope": "account",
                "limits": {"rpm": 1000, "rpd": 4, "tpm": "unlimited"},
            },
        ],
    }


async def test_model_scope_buckets_are_independent(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_scoped_providers())
    fingerprint = fingerprint_key("k-scope")
    for _ in range(5):
        async with await limiter.acquire("solo", fingerprint, "solo-a"):
            pass
    assert limiter.is_exhausted("solo", fingerprint, "solo-a")
    assert not limiter.is_exhausted("solo", fingerprint, "solo-b")
    assert limiter.remaining("solo", fingerprint, "solo-b")["rpd_remaining"] == 5


async def test_account_scope_models_share_one_bucket(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_scoped_providers())
    fingerprint = fingerprint_key("k-shared")
    for _ in range(2):
        async with await limiter.acquire("shared", fingerprint, "shared-a"):
            pass
    for _ in range(2):
        async with await limiter.acquire("shared", fingerprint, "shared-b"):
            pass
    # 2 + 2 against the shared rpd of 4: both models are now spent.
    assert limiter.is_exhausted("shared", fingerprint, "shared-a")
    assert limiter.is_exhausted("shared", fingerprint, "shared-b")
    assert limiter.remaining("shared", fingerprint, "shared-a")["rpd_remaining"] == 0


async def test_429_cools_only_the_failing_model(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_scoped_providers())
    fingerprint = fingerprint_key("k-429")
    async with await limiter.acquire("shared", fingerprint, "shared-a"):
        pass
    limiter.report_429("shared", fingerprint, "shared-a", retry_after=60.0)
    assert limiter.is_exhausted("shared", fingerprint, "shared-a")
    # Sibling on the same account bucket keeps serving...
    assert not limiter.is_exhausted("shared", fingerprint, "shared-b")
    async with await limiter.acquire("shared", fingerprint, "shared-b"):
        pass
    # ...and the 429 consumed nothing from the shared bucket (1 + 1 of 4).
    assert limiter.remaining("shared", fingerprint, "shared-b")["rpd_remaining"] == 2


async def test_tpm_pre_reject_uses_model_window(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k-tpm2")
    with pytest.raises(QuotaExhausted, match="exceed.*tpm limit of 100"):
        await limiter.acquire("alpha", fingerprint, "solo-tpm", est_tokens=101)


async def test_tpd_tracked_like_rpd(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_tpd_providers())
    fingerprint = fingerprint_key("k-tpd")
    for _ in range(4):
        async with await limiter.acquire(
            "alpha", fingerprint, "solo-tpd", est_tokens=50
        ):
            pass
    assert limiter.remaining("alpha", fingerprint, "solo-tpd")["tpd_remaining"] == 0
    assert limiter.is_exhausted("alpha", fingerprint, "solo-tpd")
    with pytest.raises(QuotaExhausted, match="daily token budget spent"):
        await limiter.acquire("alpha", fingerprint, "solo-tpd", est_tokens=50)


async def test_tpd_pre_reject_before_sending(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_tpd_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k-tpd2")
    with pytest.raises(QuotaExhausted, match="daily token budget of 200"):
        await limiter.acquire("alpha", fingerprint, "solo-tpd", est_tokens=500)


async def test_concurrent_waiters_recheck_daily_token_budget_before_reserving(
    tmp_path, monkeypatch
) -> None:
    limiter, _ = _limiter(
        tmp_path,
        providers=_tpd_providers(),
        max_in_flight=1,
    )
    fingerprint = fingerprint_key("k-tpd-race")
    # Leave room for exactly one of the two 4-token reservations.
    for _ in range(49):
        limiter._record("alpha", fingerprint, "solo-tpd", 4, True)
    assert limiter._today_counters("alpha", fingerprint, "solo-tpd") == (49, 196)

    # Hold the slot while both tasks pass their first admission check.
    slot = limiter._slot_for("alpha")
    await slot.acquire()
    original_check = limiter._check_daily_quota
    initial_checks = 0
    slot_released = False
    both_admitted = asyncio.Event()

    def tracked_check(*args, **kwargs) -> None:
        nonlocal initial_checks
        original_check(*args, **kwargs)
        if not slot_released:
            initial_checks += 1
            if initial_checks == 2:
                both_admitted.set()

    monkeypatch.setattr(limiter, "_check_daily_quota", tracked_check)
    tasks = [
        asyncio.create_task(
            limiter.acquire("alpha", fingerprint, "solo-tpd", est_tokens=4)
        )
        for _ in range(2)
    ]
    await both_admitted.wait()
    slot_released = True
    slot.release()

    completed, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    winner = next(iter(completed)).result()
    winner.release()
    results = await asyncio.gather(*tasks, return_exceptions=True)

    assert sum(isinstance(result, QuotaExhausted) for result in results) == 1
    assert limiter._today_counters("alpha", fingerprint, "solo-tpd") == (50, 200)


@pytest.mark.parametrize("web_mode", [False, True])
async def test_tpd_in_memory_counters_reset_at_utc_midnight(
    tmp_path, monkeypatch, web_mode: bool
) -> None:
    from src.core.config import settings

    current_day = "2026-12-06"
    monkeypatch.setattr("src.providers.quota.today_str", lambda: current_day)
    if web_mode:
        monkeypatch.setattr(settings, "app_mode", "web")

    limiter, _ = _limiter(tmp_path, providers=_tpd_providers())
    fingerprint = fingerprint_key(f"k-tpd-midnight-{web_mode}")
    snapshot_token = limiter.set_usage_snapshot(
        [], owner_key_ids={"alpha": fingerprint}
    )
    async with await limiter.acquire("alpha", fingerprint, "solo-tpd", est_tokens=200):
        pass
    assert limiter.is_exhausted("alpha", fingerprint, "solo-tpd")

    # A new UTC day has a different memory key, an empty client snapshot
    # and no database row. Yesterday's usage must not carry over.
    current_day = "2026-12-07"
    assert limiter._today_counters("alpha", fingerprint, "solo-tpd") == (0, 0)
    assert not limiter.is_exhausted("alpha", fingerprint, "solo-tpd")
    assert limiter.remaining("alpha", fingerprint, "solo-tpd")["tpd_remaining"] == 200

    async with await limiter.acquire("alpha", fingerprint, "solo-tpd", est_tokens=200):
        pass
    assert limiter.is_exhausted("alpha", fingerprint, "solo-tpd")
    limiter.reset_usage_snapshot(snapshot_token)


async def test_tpd_absent_is_not_enforced(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path)
    fingerprint = fingerprint_key("k-notpd")
    async with await limiter.acquire(
        "alpha", fingerprint, "alpha-fast", est_tokens=10**6
    ):
        pass
    remaining = limiter.remaining("alpha", fingerprint, "alpha-fast")
    assert remaining["tpd_limit"] is None and remaining["tpd_remaining"] is None


async def test_unknown_model_fails_open(tmp_path) -> None:
    """Quota must never break runs: uncatalogued pairs get no windows."""
    limiter, _ = _limiter(tmp_path)
    fingerprint = fingerprint_key("k-unknown")
    async with await limiter.acquire("test", fingerprint, "m", est_tokens=10**9):
        pass
    assert limiter.remaining("test", fingerprint, "m")["rpd_remaining"] is None


async def test_unknown_pair_warns_once_per_pair(tmp_path, caplog) -> None:
    import logging

    limiter, _ = _limiter(tmp_path)
    fingerprint = fingerprint_key("k-warn")
    with caplog.at_level(logging.WARNING, logger="assembly"):
        for _ in range(3):
            async with await limiter.acquire("nope", fingerprint, "ghost"):
                pass
    warnings = [
        line
        for line in caplog.text.splitlines()
        if "unknown (provider, model) pair" in line
    ]
    assert len(warnings) == 1
    assert "nope/ghost" in warnings[0]


async def test_unlimited_fields_are_not_enforced(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path)
    fingerprint = fingerprint_key("k-unlim")
    for _ in range(3):
        async with await limiter.acquire(
            "alpha", fingerprint, "alpha-fast", est_tokens=10**6
        ):
            pass
    remaining = limiter.remaining("alpha", fingerprint, "alpha-fast")
    assert remaining["tpm_limit"] is None and remaining["tpm_remaining"] is None


async def test_request_snapshots_are_isolated_during_overlapping_runs(tmp_path) -> None:
    """One task's snapshot and cleanup must not affect another active task."""
    limiter, _ = _limiter(tmp_path, providers=_scoped_providers())
    provider, model_id = "solo", "solo-a"
    fp_a, fp_b = "fake-key-a", "fake-key-b"
    a_ready, b_ready = asyncio.Event(), asyncio.Event()
    release_a, release_b = asyncio.Event(), asyncio.Event()

    async def run_snapshot(fp, count, ready, release):
        token = limiter.set_usage_snapshot(
            [
                {
                    "provider": provider,
                    "model": model_id,
                    "count": count,
                    "tokens": count * 10,
                }
            ],
            owner_key_ids={provider: fp},
        )
        ready.set()
        await release.wait()
        seen = limiter._today_counters(provider, fp, model_id)
        limiter.reset_usage_snapshot(token)
        return seen

    task_a = asyncio.create_task(run_snapshot(fp_a, 2, a_ready, release_a))
    task_b = asyncio.create_task(run_snapshot(fp_b, 4, b_ready, release_b))
    await asyncio.gather(a_ready.wait(), b_ready.wait())
    release_b.set()
    assert await task_b == (4, 40)
    # B has finished and reset its own context; A is still active.
    assert not task_a.done()
    release_a.set()
    assert await task_a == (2, 20)
    assert limiter._today_counters(provider, fp_a, model_id) == (0, 0)
    assert limiter._today_counters(provider, fp_b, model_id) == (0, 0)


def test_account_scope_snapshot_sums_distinct_models_once(tmp_path) -> None:
    limiter, _ = _limiter(tmp_path, providers=_scoped_providers())
    provider = "shared"
    fp = "account-key"
    token = limiter.set_usage_snapshot(
        [
            {"provider": provider, "model": "shared-a", "count": 2, "tokens": 20},
            {"provider": provider, "model": "shared-a", "count": 3, "tokens": 30},
            {"provider": provider, "model": "shared-b", "count": 4, "tokens": 40},
        ],
        owner_key_ids={provider: fp},
    )
    # Duplicate model entries reconcile with max(2, 3), then account scope sums 3 + 4.
    assert limiter._today_counters(provider, fp, "") == (7, 70)
    limiter.reset_usage_snapshot(token)


async def test_lease_settle_replaces_estimated_tokens_and_avoids_sleep(
    tmp_path: Path,
) -> None:
    """Settling actual tokens returns unused reserved TPM/TPD headroom immediately."""
    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k1")
    async with await limiter.acquire(
        "alpha", fingerprint, "solo-tpm", est_tokens=80
    ) as lease:
        lease.settle(12)
    rem = limiter.remaining("alpha", fingerprint, "solo-tpm")
    assert rem["tpm_remaining"] == 88
    assert limiter.bucket_load("alpha", fingerprint, "solo-tpm") == (1, 12)
    # A second large reservation now fits in the 100 TPM window without raising QuotaExhausted.
    async with await limiter.acquire(
        "alpha", fingerprint, "solo-tpm", est_tokens=80
    ) as lease:
        lease.settle(10)
    assert limiter.remaining("alpha", fingerprint, "solo-tpm")["tpm_remaining"] == 78


async def test_lease_exception_retains_reserved_tokens_when_usage_unknown(
    tmp_path: Path,
) -> None:
    """A failed call with unknown usage keeps its reservation.

    The provider may have consumed tokens before the error (timeout after
    accepting the prompt, or an error after usage metadata was read), so
    zeroing the reservation would admit later calls past the free-tier
    TPM/TPD limits. Only an explicit ``settle`` may free headroom.
    """
    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k1")
    with pytest.raises(RuntimeError, match="provider blew up"):
        async with await limiter.acquire(
            "alpha", fingerprint, "solo-tpm", est_tokens=90
        ):
            raise RuntimeError("provider blew up")
    assert limiter.remaining("alpha", fingerprint, "solo-tpm")["tpm_remaining"] == 10
    assert limiter.bucket_load("alpha", fingerprint, "solo-tpm") == (1, 90)


async def test_lease_dispatched_auth_or_rate_limit_retains_reservation(
    tmp_path: Path,
) -> None:
    """A terminal 401/429 can follow an ambiguous dispatched retry.

    The lease only sees the final exception, so it must keep the
    reservation unless the failure is known to have never been dispatched.
    """
    from src.providers.errors import AuthError, RateLimited

    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k1")
    with pytest.raises(AuthError):
        async with await limiter.acquire(
            "alpha", fingerprint, "solo-tpm", est_tokens=90
        ):
            raise AuthError("alpha", "invalid key")
    assert limiter.remaining("alpha", fingerprint, "solo-tpm")["tpm_remaining"] == 10
    assert limiter.bucket_load("alpha", fingerprint, "solo-tpm") == (1, 90)

    fp2 = fingerprint_key("k2")
    with pytest.raises(RateLimited):
        async with await limiter.acquire("alpha", fp2, "solo-tpm", est_tokens=90):
            raise RateLimited("alpha", "429", retry_after=1.0)
    assert limiter.remaining("alpha", fp2, "solo-tpm")["tpm_remaining"] == 10


async def test_lease_never_dispatched_failure_frees_reservation(
    tmp_path: Path,
) -> None:
    """A call that never reached the provider spent no tokens/calls: free it."""
    from src.providers.errors import ProviderDown

    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k1")
    with pytest.raises(ProviderDown):
        async with await limiter.acquire(
            "alpha", fingerprint, "solo-tpm", est_tokens=90
        ):
            never_sent = ProviderDown("alpha", "ConnectError")
            never_sent.dispatched = False
            raise never_sent
    assert limiter.remaining("alpha", fingerprint, "solo-tpm")["tpm_remaining"] == 100
    # Both the token reservation and the call counter are refunded.
    assert limiter.bucket_load("alpha", fingerprint, "solo-tpm") == (0, 0)


async def test_lease_never_dispatched_account_scope_refunds_call(
    tmp_path: Path,
) -> None:
    """Account-scope (empty bucket) never-dispatched failures must refund calls."""
    from src.providers.errors import ProviderDown

    providers = {
        "or": [
            {
                "id": "free-a",
                "family": "gemma",
                "roles": ["solver"],
                "scope": "account",
                "limits": {"rpm": 20, "rpd": 50, "tpm": "unlimited"},
            }
        ]
    }
    limiter, _ = _limiter(tmp_path, providers=providers, max_wait_seconds=0.5)
    fp = fingerprint_key("k1")
    with pytest.raises(ProviderDown):
        async with await limiter.acquire("or", fp, "free-a", est_tokens=10):
            err = ProviderDown("or", "ConnectError")
            err.dispatched = False
            raise err
    # account scope uses empty bucket key
    assert limiter.bucket_load("or", fp, "") == (0, 0)
    rem = limiter.remaining("or", fp, "free-a")
    assert rem["rpm_remaining"] == 20
    assert rem["rpd_remaining"] == 50


async def test_lease_settle_account_scope_adjusts_tokens(tmp_path: Path) -> None:
    """Account-scope (empty bucket) leases must settle upfront est_tokens."""
    providers = {
        "or": [
            {
                "id": "free-a",
                "family": "gemma",
                "roles": ["solver"],
                "scope": "account",
                "limits": {"rpm": 20, "rpd": 50, "tpm": 100, "tpd": 1000},
            }
        ]
    }
    limiter, _ = _limiter(tmp_path, providers=providers, max_wait_seconds=0.5)
    fp = fingerprint_key("k1")
    async with await limiter.acquire("or", fp, "free-a", est_tokens=90) as lease:
        lease.settle(10)
    assert limiter.bucket_load("or", fp, "") == (1, 10)
    rem = limiter.remaining("or", fp, "free-a")
    assert rem["tpm_remaining"] == 90
    assert rem["tpd_remaining"] == 990


async def test_lease_dispatched_timeout_retains_reservation(tmp_path: Path) -> None:
    """A timeout after dispatch has unknown usage: keep the reservation."""
    from src.providers.errors import ProviderDown

    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k1")
    with pytest.raises(ProviderDown):
        async with await limiter.acquire(
            "alpha", fingerprint, "solo-tpm", est_tokens=90
        ):
            raise ProviderDown("alpha", "ReadTimeout")
    assert limiter.remaining("alpha", fingerprint, "solo-tpm")["tpm_remaining"] == 10
    assert limiter.bucket_load("alpha", fingerprint, "solo-tpm") == (1, 90)


async def test_lease_explicit_zero_settle_frees_reservation(tmp_path: Path) -> None:
    """A caller that knows a call used no tokens can still settle to zero."""
    limiter, _ = _limiter(tmp_path, providers=_tpm_providers(), max_wait_seconds=0.5)
    fingerprint = fingerprint_key("k1")
    async with await limiter.acquire(
        "alpha", fingerprint, "solo-tpm", est_tokens=90
    ) as lease:
        lease.settle(0)
    assert limiter.remaining("alpha", fingerprint, "solo-tpm")["tpm_remaining"] == 100
    assert limiter.bucket_load("alpha", fingerprint, "solo-tpm") == (1, 0)
