"""Family-aware routing tests: distinctness, fallback order, degraded modes.

Custom catalogs come from tmp models.yaml files with fresh limiters —
no network, no shared state.
"""

from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.api.executions import _persist_agent_runs
from src.database.base import Base
from src.database.models import AgentRun, QuotaUsage
from src.orchestration.agent_manager import AgentManager
from src.providers.config import load_models_config
from src.providers.errors import RateLimited
from src.providers.mock_provider import MockProvider
from src.providers.quota import QuotaLimiter, fingerprint_key
from src.providers.router import ModelRouter, RoutingDecision
from tests.conftest import make_models_yaml

ALL_ROLES = ["solver", "critic", "researcher", "synthesizer", "planner"]
SOLVER_ROLES = ["solver", "critic", "planner"]


def _fam4() -> dict:
    """Four providers, four distinct families (all limits filled)."""
    return {
        "pa": [{"id": "pa-fast", "family": "gpt-oss", "roles": list(ALL_ROLES)}],
        "pb": [{"id": "pb-strong", "family": "qwen", "roles": list(ALL_ROLES)}],
        "pc": [{"id": "pc-flash", "family": "gemini", "roles": list(ALL_ROLES)}],
        "pd": [{"id": "pd-chat", "family": "mistral", "roles": list(ALL_ROLES)}],
    }


def _fam2() -> dict:
    """Two families across three providers (all limits filled)."""
    return {
        "pa": [{"id": "pa-fast", "family": "gpt-oss", "roles": list(SOLVER_ROLES)}],
        "pb": [{"id": "pb-strong", "family": "gpt-oss", "roles": list(SOLVER_ROLES)}],
        "pc": [{"id": "pc-flash", "family": "qwen", "roles": list(SOLVER_ROLES)}],
    }


def _fam1() -> dict:
    """One family everywhere (all limits filled)."""
    return {
        "pa": [{"id": "pa-fast", "family": "gpt-oss", "roles": list(SOLVER_ROLES)}],
        "pb": [{"id": "pb-strong", "family": "gpt-oss", "roles": list(SOLVER_ROLES)}],
        "pc": [{"id": "pc-flash", "family": "gpt-oss", "roles": list(SOLVER_ROLES)}],
    }


def _router(tmp_path, providers, keys, **kwargs):
    path = make_models_yaml(tmp_path, providers)
    config = load_models_config(path)
    limiter = QuotaLimiter(config=config, **kwargs)
    return ModelRouter(config=config, keys=keys, limiter=limiter), limiter


def _team(*agent_types):
    return [
        {"agent_type": kind, "role_description": f"{kind} role"} for kind in agent_types
    ]


# ── Quota metadata freshness ────────────────────────────────────────


def test_router_excludes_provider_with_stale_quota_metadata(tmp_path) -> None:
    """Expired source dates must not make a configured key look routable."""
    from datetime import date, timedelta

    providers = _fam4()
    path = make_models_yaml(tmp_path, providers)
    raw = path.read_text(encoding="utf-8")
    raw = raw.replace(
        f"quota_last_verified: '{date.today().isoformat()}'",
        f"quota_last_verified: '{(date.today() - timedelta(days=15)).isoformat()}'",
        1,
    )
    path.write_text(raw, encoding="utf-8")
    config = load_models_config(path)
    router = ModelRouter(
        config=config,
        keys={"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"},
        limiter=QuotaLimiter(config=config),
    )
    assert "pa" not in router.get_available_providers()
    assert router.diversity_gate().families_count == 3


# ── Family distinctness ─────────────────────────────────────────────


def test_solvers_spread_across_distinct_families(tmp_path) -> None:
    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    routing = router.route_team(_team("solver", "solver", "solver"))
    assert not routing.degraded and routing.warnings == []
    assert [d.family for d in routing.decisions] == ["gpt-oss", "qwen", "gemini"]
    assert len({d.provider_name for d in routing.decisions}) == 3
    assert all(d.reason for d in routing.decisions)


def test_fourth_solver_reuses_with_warning(tmp_path) -> None:
    router, _ = _router(tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "solver", "solver", "solver"))
    families = [d.family for d in routing.decisions]
    assert len(set(families[:3])) == 3
    assert families[3] in families[:3]
    assert any("reused" in w for w in routing.warnings)


def test_critic_avoids_solver_families(tmp_path) -> None:
    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    routing = router.route_team(_team("solver", "solver", "critic"))
    solver_families = {d.family for d in routing.decisions[:2]}
    critic = routing.decisions[2]
    assert critic.family not in solver_families


def test_critic_forced_when_no_spare_family(tmp_path) -> None:
    router, _ = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "solver", "critic"))
    solver_families = {d.family for d in routing.decisions[:2]}
    assert solver_families == {"gpt-oss", "qwen"}
    critic = routing.decisions[2]
    assert critic.family in solver_families
    assert "reviewed" in critic.reason


# ── Degraded modes ──────────────────────────────────────────────────


def test_two_families_warn_but_proceed(tmp_path) -> None:
    router, _ = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "critic"))
    assert not routing.degraded
    assert routing.warnings != []
    assert len(routing.decisions) == 2


def test_single_family_is_blocked_before_team_routing(tmp_path) -> None:
    router, _ = _router(tmp_path, _fam1(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    with pytest.raises(RuntimeError, match="at least 2 distinct usable model families"):
        router.route_team(_team("solver", "critic"))


def test_single_agent_routing_remains_available_below_team_minimum(tmp_path) -> None:
    router, _ = _router(tmp_path, _fam1(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    decision = router.route("solver")
    assert decision.family == "gpt-oss"
    assert decision.model == "pa-fast"


# ── Fallback chains ─────────────────────────────────────────────────


def test_fallback_prefers_different_family(tmp_path) -> None:
    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    first = router.route("solver")
    assert (first.provider_name, first.family) == ("pa", "gpt-oss")
    fallback = router.fallback_for(first, RateLimited("pa", "slow"))
    assert fallback is not None
    assert fallback.family == "qwen"
    assert fallback.provider_name == "pb"
    assert (fallback.provider_name, fallback.model) != ("pa", "pa-fast")
    assert "RateLimited" in fallback.reason


def test_fallback_same_family_other_provider_when_only_option(tmp_path) -> None:
    router, limiter = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    first = router.route("solver")
    assert first.provider_name == "pa"
    limiter.report_429("pc", fingerprint_key("k3"), "pc-flash", retry_after=60.0)
    fallback = router.fallback_for(first, RateLimited("pa", "slow"))
    assert fallback is not None
    assert fallback.provider_name == "pb"
    assert fallback.family == "gpt-oss"


def test_fallback_none_when_everything_exhausted(tmp_path) -> None:
    router, limiter = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    first = router.route("solver")
    for pid, key, model in (
        ("pb", "k2", "pb-strong"),
        ("pc", "k3", "pc-flash"),
        ("pd", "k4", "pd-chat"),
    ):
        limiter.report_429(pid, fingerprint_key(key), model, retry_after=60.0)
    assert router.fallback_for(first, RateLimited("pa", "slow")) is None


# ── Quota-aware routing ─────────────────────────────────────────────


def test_quota_spent_provider_skipped(tmp_path, monkeypatch) -> None:
    import src.providers.quota as quota_mod

    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(bind=engine)
    factory = sessionmaker(bind=engine)
    providers = _fam4()
    providers["pa"][0]["limits"] = {"rpm": 100, "rpd": 1}
    path = make_models_yaml(tmp_path, providers)
    config = load_models_config(path)
    limiter = QuotaLimiter(config=config, session_factory=factory)
    router = ModelRouter(
        config=config,
        keys={"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"},
        limiter=limiter,
    )

    monkeypatch.setattr(quota_mod, "today_str", lambda: "2099-01-01")
    db = factory()
    db.add(
        QuotaUsage(
            provider="pa",
            key_fingerprint=fingerprint_key("k1"),
            day="2099-01-01",
            model_id="pa-fast",
            count=1,
        )
    )
    db.commit()
    db.close()

    routing = router.route_team(_team("solver", "critic"))
    assert "pa" not in [d.provider_name for d in routing.decisions]


# ── Decision provenance + retry integration ─────────────────────────


def test_agent_run_persistence_helper() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(
        db,
        "exec-1",
        [
            {
                "agent_type": "solver",
                "role_description": "r",
                "model": "m",
                "provider_name": "pa",
            }
        ],
    )
    db.commit()
    rows = db.query(AgentRun).all()
    assert len(rows) == 1
    assert (rows[0].execution_id, rows[0].model, rows[0].provider) == (
        "exec-1",
        "m",
        "pa",
    )
    db.close()


def test_agent_run_persistence_maps_attempt_outcome_to_status() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    entries = [
        {
            "agent_type": "solver",
            "model": "m1",
            "provider_name": "pa",
            "attempt_outcome": "primary_success",
        },
        {
            "agent_type": "solver",
            "model": "m2",
            "provider_name": "pb",
            "attempt_outcome": "fallback_success",
        },
        {
            "agent_type": "critic",
            "model": "m3",
            "provider_name": "pc",
            "attempt_outcome": "failed",
        },
        {
            "agent_type": "critic",
            "model": "m4",
            "provider_name": "pd",
            "attempt_outcome": "not_run",
        },
        {"agent_type": "solver", "model": "m5", "provider_name": "pe"},
    ]
    _persist_agent_runs(db, "exec-status", entries)
    db.commit()
    rows = {r.model: r.status for r in db.query(AgentRun).all()}
    assert rows == {
        "m1": "completed",
        "m2": "completed",
        "m3": "failed",
        "m4": "not_run",
        "m5": "completed",
    }
    db.close()


def test_agent_run_persistence_separates_historical_output_from_attempt() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(
        db,
        "exec-historical",
        [
            {
                "agent_type": "solver",
                "model": "m-prev",
                "provider_name": "pa",
                "assigned_model": "m-repl",
                "assigned_provider_name": "pb",
                "attempt_outcome": "failed",
                "provenance_source": "historical_completed",
            },
            {
                "agent_type": "critic",
                "model": "m-prev-c",
                "provider_name": "pc",
                "assigned_model": "m-repl-c",
                "assigned_provider_name": "pd",
                "attempt_outcome": "not_run",
                "provenance_source": "historical_completed",
            },
            {
                "agent_type": "solver",
                "model": "m-no-assigned",
                "provider_name": "pe",
                "attempt_outcome": "failed",
                "provenance_source": "historical_completed",
            },
        ],
    )
    db.commit()
    rows = [
        (r.agent_type, r.provider, r.model, r.status) for r in db.query(AgentRun).all()
    ]
    assert rows == [
        ("solver", "pa", "m-prev", "completed"),
        ("solver", "pb", "m-repl", "failed"),
        ("critic", "pc", "m-prev-c", "completed"),
        ("critic", "pd", "m-repl-c", "not_run"),
        ("solver", "pe", "m-no-assigned", "completed"),
    ]
    db.close()


def test_agent_run_persistence_assigned_only_defaults_to_not_run() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(
        db,
        "exec-assigned-only",
        [
            {
                "agent_type": "solver",
                "model": "m-empty",
                "provider_name": "pa",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "solver",
                "model": "m-unknown",
                "provider_name": "pb",
                "attempt_outcome": "mystery",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "critic",
                "model": "m-failed",
                "provider_name": "pc",
                "attempt_outcome": "failed",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "critic",
                "model": "m-not-run",
                "provider_name": "pd",
                "attempt_outcome": "not_run",
                "provenance_source": "assigned_only",
            },
        ],
    )
    db.commit()
    rows = {r.model: r.status for r in db.query(AgentRun).all()}
    assert rows == {
        "m-empty": "not_run",
        "m-unknown": "not_run",
        "m-failed": "failed",
        "m-not-run": "not_run",
    }
    db.close()


def test_agent_run_persistence_uses_attempted_identity_for_failed_fallback() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(
        db,
        "exec-failed-fb",
        [
            {
                "agent_type": "solver",
                "model": "m-primary",
                "provider_name": "pa",
                "assigned_model": "m-primary",
                "assigned_provider_name": "pa",
                "attempted_model": "m-fb",
                "attempted_provider_name": "pb",
                "attempt_outcome": "failed",
                "provenance_source": "historical_completed",
            },
            {
                "agent_type": "critic",
                "model": "m-prev-c",
                "provider_name": "pc",
                "assigned_model": "m-repl-c",
                "assigned_provider_name": "pd",
                "attempted_model": "m-stale-fb",
                "attempted_provider_name": "pe",
                "attempt_outcome": "not_run",
                "provenance_source": "historical_completed",
            },
            {
                "agent_type": "solver",
                "model": "m-primary-only",
                "provider_name": "pf",
                "assigned_model": "m-primary-only",
                "assigned_provider_name": "pf",
                "attempted_model": "m-fb-only",
                "attempted_provider_name": "pg",
                "attempt_outcome": "failed",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "solver",
                "model": "m-prev-noprov",
                "provider_name": "ph",
                "assigned_model": "m-prev-noprov",
                "assigned_provider_name": "ph",
                "attempted_model": "m-fb-noprov",
                "attempted_provider_name": "",
                "attempt_outcome": "failed",
                "provenance_source": "historical_completed",
            },
        ],
    )
    db.commit()
    rows = [
        (r.agent_type, r.provider, r.model, r.status) for r in db.query(AgentRun).all()
    ]
    assert rows == [
        ("solver", "pa", "m-primary", "completed"),
        ("solver", "pb", "m-fb", "failed"),
        ("critic", "pc", "m-prev-c", "completed"),
        ("critic", "pd", "m-repl-c", "not_run"),
        ("solver", "pg", "m-fb-only", "failed"),
        ("solver", "ph", "m-prev-noprov", "completed"),
        ("solver", "", "m-fb-noprov", "failed"),
    ]
    db.close()


async def test_retry_on_rate_limit_uses_fallback_provider() -> None:
    failing = MockProvider(provider_name="mock-a")
    healthy = MockProvider(provider_name="mock-b")
    calls = {"failing": 0}
    original_generate = failing.generate

    async def flaky_generate(*args, **kwargs):
        calls["failing"] += 1
        if calls["failing"] == 1:
            raise RateLimited("mock-a", "slow")
        return await original_generate(*args, **kwargs)

    failing.generate = flaky_generate

    decision_a = RoutingDecision(
        provider=failing,
        model="m",
        provider_name="mock-a",
        family="fam-a",
        role="solver",
        reason="test",
    )
    decision_b = RoutingDecision(
        provider=healthy,
        model="m",
        provider_name="mock-b",
        family="fam-b",
        role="critic",
        reason="test",
    )

    class StubRouter:
        def route_team(self, team, *args, **kwargs):
            by_role = {"solver": decision_a, "critic": decision_b}
            return SimpleNamespace(
                decisions=[by_role[s["agent_type"]] for s in team],
                warnings=[],
                degraded=False,
                families=["fam-a", "fam-b"],
            )

        def fallback_for(self, decision, error):
            assert isinstance(error, RateLimited)
            return RoutingDecision(
                provider=healthy,
                model="m",
                provider_name="mock-b",
                family="fam-b",
                role=decision.role,
                reason="test fallback",
            )

    manager = AgentManager(StubRouter(), "exec-retry")
    agents = manager.create_team([{"agent_type": "solver", "role_description": "s"}])
    outputs = await manager.run_all_independent(agents, "What is the answer?")
    assert "42" in outputs[0].position
    assert calls["failing"] == 1  # wrapper raised once; retry ran on healthy
    assert len(healthy.calls) == 1
    assert manager.agents["agent_01"].provider is healthy


async def test_orchestrator_records_routing(orchestrator) -> None:
    result = await orchestrator.execute(
        execution_id="test-routing-record",
        question="What is the mock answer?",
        time_budget_minutes=3,
    )
    assert result.status == "completed"
    assert result.routing != []
    assert all(entry["reason"] for entry in result.routing)
    assert result.degraded is False
    # MockRouter serves one family ("mock"): FR-2 single-family warning is
    # intended (critic shares the solvers' family; confidence lowered).
    assert any("model family" in w for w in result.warnings)


@pytest.mark.asyncio
async def test_model_router_closes_each_unique_provider_once() -> None:
    router = ModelRouter.__new__(ModelRouter)
    calls = {"closed": 0}

    class ClosableProvider:
        provider_name = "test-provider"

        async def aclose(self):
            calls["closed"] += 1

    provider = ClosableProvider()
    router._providers = {"provider-a": provider, "provider-b": provider}
    router._fingerprints = {
        "provider-a": "fingerprint-a",
        "provider-b": "fingerprint-b",
    }

    await router.aclose()
    await router.aclose()

    assert calls["closed"] == 1
    assert router.get_live_count() == 0
    assert router._fingerprints == {}


# ── Family pins (bench integrity) ───────────────────────────────────


def _pin_catalog() -> dict:
    """Production-like roles: qwen cannot critic, only nemotron synthesizes."""
    return {
        "pa": [
            {
                "id": "pa-20b",
                "family": "gpt-oss",
                "roles": ["solver", "critic", "planner"],
            }
        ],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "researcher"]}],
        "pc": [
            {
                "id": "pc-nemo",
                "family": "nemotron",
                "roles": ["solver", "critic", "synthesizer"],
            }
        ],
    }


def _pin_keys() -> dict:
    return {"pa": "k1", "pb": "k2", "pc": "k3"}


def test_normalize_allowed_families() -> None:
    from src.providers.router import normalize_allowed_families

    assert normalize_allowed_families(None) is None
    assert normalize_allowed_families([]) is None
    assert normalize_allowed_families([" qwen ", "gpt-oss", "qwen", ""]) == [
        "gpt-oss",
        "qwen",
    ]


def test_pins_constrain_team_to_allowed_families(tmp_path) -> None:
    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    routing = router.route_team(
        _team("solver", "researcher", "critic"),
        allowed_families=["gpt-oss", "qwen", "nemotron"],
    )
    assert {d.family for d in routing.decisions} <= {"gpt-oss", "qwen", "nemotron"}


def test_pins_raise_when_critic_infeasible(tmp_path) -> None:
    """Pins {gpt-oss, qwen}: solver takes gpt-oss, qwen cannot critic."""
    from src.providers.router import PinViolationError

    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    with pytest.raises(PinViolationError, match="critic"):
        router.route_team(
            _team("solver", "critic"), allowed_families=["gpt-oss", "qwen"]
        )


def test_pins_raise_for_role_without_pinned_model(tmp_path) -> None:
    from src.providers.router import PinViolationError

    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    with pytest.raises(PinViolationError, match="synthesizer"):
        router.route("synthesizer", allowed_families=["qwen"])


def test_route_single_respects_pins(tmp_path) -> None:
    from src.providers.router import PinViolationError

    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    decision = router.route("solver", allowed_families=["qwen"])
    assert decision.family == "qwen"
    with pytest.raises(PinViolationError, match="solver"):
        router.route("solver", allowed_families=["no-such-family"])


def test_route_for_planning_respects_pins(tmp_path) -> None:
    from src.providers.router import PinViolationError

    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    decision = router.route_for_planning(allowed_families=["gpt-oss"])
    assert decision.family == "gpt-oss"
    with pytest.raises(PinViolationError, match="planner"):
        router.route_for_planning(allowed_families=["qwen"])


def test_prefer_provider_outside_pins_ignored(tmp_path) -> None:
    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    decision = router.route("solver", prefer_provider="pa", allowed_families=["qwen"])
    assert decision.family == "qwen"


def test_unpinned_routing_unchanged_by_pins(tmp_path) -> None:
    """No pins → legacy behavior (last-resort and global warnings intact)."""
    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    routing = router.route_team(_team("solver", "critic"))
    assert [d.family for d in routing.decisions] == ["gpt-oss", "nemotron"]


def test_last_resort_warning_survives_pin_edits(tmp_path) -> None:
    """A role with no catalog model still warns (no silent last-resort)."""
    providers = {
        "pa": [
            {
                "id": "pa-fast",
                "family": "gpt-oss",
                "roles": ["solver", "critic", "planner"],
            }
        ],
        "pb": [
            {
                "id": "pb-strong",
                "family": "qwen",
                "roles": ["solver", "critic", "planner"],
            }
        ],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    routing = router.route_team(_team("researcher"))
    assert len(routing.decisions) == 1
    assert any("No usable researcher model" in w for w in routing.warnings)


async def test_fallback_for_prefers_least_loaded_model_bucket(tmp_path) -> None:
    """fallback_for spreads retries onto an idle bucket instead of a busy one."""
    providers = {
        "pa": [
            {"id": "pa-busy", "family": "gpt-oss", "roles": list(SOLVER_ROLES)},
            {"id": "pa-idle", "family": "qwen", "roles": list(SOLVER_ROLES)},
        ],
        "pb": [
            {"id": "pb-down", "family": "gemini", "roles": list(SOLVER_ROLES)},
        ],
    }
    router, limiter = _router(tmp_path, providers, {"pa": "key-a", "pb": "key-b"})
    fp_a = fingerprint_key("key-a")
    async with await limiter.acquire("pa", fp_a, "pa-busy", est_tokens=500) as lease:
        lease.settle(500)

    failed_decision = RoutingDecision(
        provider=router._providers["pb"],
        model="pb-down",
        provider_name="pb",
        family="gemini",
        role="solver",
        reason="primary",
    )
    fallback = router.fallback_for(failed_decision, RateLimited("pb", 1.0))
    assert fallback is not None
    assert fallback.provider_name == "pa"
    assert fallback.model == "pa-idle"


def test_fallback_for_combines_allowed_forbid_and_exclude_models(
    tmp_path: Path,
) -> None:
    """ModelRouter, RecordingRouter, and _PinRouter combine all three filters."""
    from unittest.mock import patch

    from src.api.request_context import _filtered_router
    from src.providers.replay_provider import RecordingRouter
    from src.research.claim_verifier import _router_method_accepts_kwarg

    catalog_path = make_models_yaml(tmp_path, _fam4())
    catalog = load_models_config(catalog_path)
    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    first = router.route("solver")
    assert (first.provider_name, first.family) == ("pa", "gpt-oss")

    rec_router = RecordingRouter(router)
    isolated_limiter = QuotaLimiter(config=catalog)
    with (
        patch("src.providers.config.default_catalog_path", return_value=catalog_path),
        patch("src.providers.router.get_limiter", return_value=isolated_limiter),
        patch("src.api.request_context.get_limiter", return_value=isolated_limiter),
    ):
        pin_router = _filtered_router(
            {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"},
            set(),
            {"critic": "pc-flash"},
        )

    # _fam4 families: pa=gpt-oss, pb=qwen, pc=gemini, pd=mistral
    for candidate_router in (router, rec_router, pin_router):
        picked = candidate_router.fallback_for(
            first,
            RuntimeError("boom"),
            allowed_families=["qwen", "gemini", "mistral"],
            forbid_families=["qwen"],
            exclude_models=[("pc", "pc-flash")],
        )
        assert picked is not None
        assert (picked.provider_name, picked.family) == ("pd", "mistral")

        # Dropping mistral via allowed_families leaves no valid fallback.
        assert (
            candidate_router.fallback_for(
                first,
                RuntimeError("boom"),
                allowed_families=["qwen", "gemini"],
                forbid_families=["qwen"],
                exclude_models=[("pc", "pc-flash")],
            )
            is None
        )

    for kw in ("allowed_families", "forbid_families", "exclude_models"):
        assert _router_method_accepts_kwarg(router, "fallback_for", kw)
        assert _router_method_accepts_kwarg(rec_router, "fallback_for", kw)
