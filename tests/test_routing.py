"""Family-aware routing tests: distinctness, fallback order, degraded modes.

Custom catalogs come from tmp models.yaml files with fresh limiters —
no network, no shared state.
"""

from pathlib import Path
from types import SimpleNamespace
from typing import Any, NoReturn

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


def test_critic_forced_when_no_spare_family(tmp_path: Path) -> None:
    router, _ = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "solver", "critic"))
    solver_families = {d.family for d in routing.decisions[:2]}
    critic = routing.decisions[2]
    assert critic.family == "qwen"
    assert critic.family not in solver_families
    assert solver_families == {"gpt-oss"}
    assert any("Solver family reused" in w for w in routing.warnings)


def test_pick_returns_none_when_all_candidates_forbidden(tmp_path: Path) -> None:
    router, _ = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    candidates = [
        ("pa", "pa-fast", "gpt-oss"),
        ("pc", "pc-flash", "qwen"),
    ]
    assert (
        router._pick("critic", candidates, ["gpt-oss", "qwen"], {"gpt-oss", "qwen"})
        is None
    )


def test_route_team_reserves_critic_when_metadata_exclusion_leaves_only_one_critic_family(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod
    import tests.conftest as conftest_mod

    fixed_today = date(2026, 12, 19)

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return fixed_today

    monkeypatch.setattr(conftest_mod, "date", _FrozenDate)
    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)

    providers = {
        "pa": [{"id": "pa-fast", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
    }
    path = make_models_yaml(tmp_path, providers)
    raw = path.read_text(encoding="utf-8")
    # Expire only pc (the third occurrence) so pa and pb remain routable.
    marker = f"quota_last_verified: '{fixed_today.isoformat()}'"
    parts = raw.split(marker)
    assert len(parts) == 4
    expired = f"quota_last_verified: '{(fixed_today - timedelta(days=15)).isoformat()}'"
    raw = marker.join(parts[:3]) + expired + parts[3]
    path.write_text(raw, encoding="utf-8")

    config = load_models_config(path)
    router = ModelRouter(
        config=config,
        keys={"pa": "k1", "pb": "k2", "pc": "k3"},
        limiter=QuotaLimiter(config=config),
    )
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    assert gate.families_ready == ["gpt-oss", "qwen"]

    routing = router.route_team(_team("solver", "critic"))
    assert [d.family for d in routing.decisions] == ["qwen", "gpt-oss"]


def test_route_team_blocked_when_only_critic_provider_metadata_expires(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod
    import tests.conftest as conftest_mod

    fixed_today = date(2026, 12, 19)

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return fixed_today

    monkeypatch.setattr(conftest_mod, "date", _FrozenDate)
    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)

    providers = {
        "pa": [{"id": "pa-fast", "family": "gpt-oss", "roles": ["solver"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["critic"]}],
    }
    path = make_models_yaml(tmp_path, providers)
    raw = path.read_text(encoding="utf-8")
    marker = f"quota_last_verified: '{fixed_today.isoformat()}'"
    parts = raw.split(marker)
    assert len(parts) == 4
    expired = f"quota_last_verified: '{(fixed_today - timedelta(days=15)).isoformat()}'"
    raw = marker.join(parts[:3]) + expired + parts[3]
    path.write_text(raw, encoding="utf-8")

    config = load_models_config(path)
    router = ModelRouter(
        config=config,
        keys={"pa": "k1", "pb": "k2", "pc": "k3"},
        limiter=QuotaLimiter(config=config),
    )
    assert router.diversity_gate().level == "BLOCKED"
    with pytest.raises(RuntimeError, match="No usable model is available.*critic"):
        router.route_team(_team("solver", "critic"))


def test_route_team_reserves_catalog_first_critic_family_with_three_families(
    tmp_path: Path,
) -> None:
    """OK-level 3-family selection where only catalog-first can critic must succeed."""
    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    assert router.diversity_gate().level == "OK"

    single_solver = router.route_team(_team("solver", "critic"))
    assert [d.family for d in single_solver.decisions] == ["qwen", "gpt-oss"]

    two_solvers = router.route_team(_team("solver", "solver", "critic"))
    assert [d.family for d in two_solvers.decisions] == ["qwen", "gemini", "gpt-oss"]
    assert two_solvers.warnings == []


def test_route_team_does_not_last_resort_critic_into_solver_family(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    router, _ = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    orig_candidates = router._candidates

    def _no_critic_candidates(
        role: str, *args: Any, **kwargs: Any
    ) -> list[tuple[str, str, str]]:
        if role == "critic":
            return []
        return orig_candidates(role, *args, **kwargs)

    def _unexpected_last_resort(*args: Any, **kwargs: Any) -> NoReturn:
        raise AssertionError("_last_resort must not be called for critic with forbid")

    monkeypatch.setattr(router, "_candidates", _no_critic_candidates)
    monkeypatch.setattr(router, "_last_resort", _unexpected_last_resort)

    with pytest.raises(
        RuntimeError,
        match=r"No independent critic model family available.*gpt-oss",
    ):
        router.route_team(_team("solver", "critic"))


def test_route_team_uses_thin_quota_independent_critic_instead_of_failing(
    tmp_path: Path,
) -> None:
    """A forbidden affordable provider must not hide a usable thin-quota critic."""
    providers = {
        "pa": [
            {
                "id": "pa-fast",
                "family": "gpt-oss",
                "roles": ["solver", "critic"],
                "limits": {"rpm": 60, "rpd": 1000, "tpm": 10000},
            }
        ],
        "pb": [
            {
                "id": "pb-thin",
                "family": "qwen",
                "roles": ["solver", "critic"],
                "limits": {"rpm": 60, "rpd": 1, "tpm": 10000},
            }
        ],
    }
    router, limiter = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    assert router._affordable(5) == {"pa": True, "pb": False}
    routing = router.route_team(_team("solver", "critic"))
    assert [d.family for d in routing.decisions] == ["gpt-oss", "qwen"]
    assert routing.decisions[0].provider_name == "pa"
    assert routing.decisions[1].provider_name == "pb"

    # Once the thin-quota independent critic is exhausted, _candidates excludes
    # the forbidden solver family and routing fails loudly instead of falling back.
    limiter.report_429("pb", fingerprint_key("k2"), "pb-thin", retry_after=60.0)
    assert router._candidates("critic", 5, forbid_families={"gpt-oss"}) == []
    with pytest.raises(RuntimeError):
        router.route_team(_team("solver", "critic"))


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


def test_pins_raise_when_critic_infeasible(tmp_path: Path) -> None:
    """Single-family pins leave no independent critic family."""
    from src.providers.router import PinViolationError

    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    with pytest.raises(PinViolationError, match="critic"):
        router.route_team(_team("solver", "critic"), allowed_families=["gpt-oss"])
    with pytest.raises(PinViolationError, match="critic"):
        router.route_team(_team("solver", "critic"), allowed_families=["qwen"])


def test_pins_reserve_critic_capable_family_for_two_family_set(
    tmp_path: Path,
) -> None:
    """Pins {gpt-oss, qwen}: reserve gpt-oss for critic so qwen solves."""
    router, _ = _router(tmp_path, _pin_catalog(), _pin_keys())
    routing = router.route_team(
        _team("solver", "critic"), allowed_families=["gpt-oss", "qwen"]
    )
    assert [d.family for d in routing.decisions] == ["qwen", "gpt-oss"]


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


# ── Critic fallback independence ────────────────────────────────────


def test_critic_fallback_excludes_solver_family_two_families(
    tmp_path: Path,
) -> None:
    """With only gpt-oss (solver) and qwen (critic), critic fallback returns None."""
    router, _ = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "critic"))
    solver, critic = routing.decisions
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"
    assert critic.forbid_families == ("gpt-oss",)
    assert router.fallback_for(critic, RateLimited("pc", "slow")) is None


def test_critic_fallback_uses_independent_family_and_preserves_forbid(
    tmp_path: Path,
) -> None:
    """With 3+ families, critic fallback avoids solver families and keeps forbid."""
    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
    }
    router, limiter = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "critic"))
    solver, critic = routing.decisions
    assert solver.family == "gpt-oss"
    fallback = router.fallback_for(critic, RateLimited(critic.provider_name, "slow"))
    assert fallback is not None
    assert fallback.family not in {solver.family, critic.family}
    assert fallback.forbid_families == ("gpt-oss",)
    # Multi-step fallback walk still cannot land on the solver family.
    second = router.fallback_for(fallback, RateLimited(fallback.provider_name, "slow"))
    assert second is not None
    assert second.family == critic.family
    assert second.family != solver.family
    assert second.forbid_families == ("gpt-oss",)
    # Once the other independent critic family is exhausted, fallback returns None.
    limiter.report_429(
        fallback.provider_name,
        fingerprint_key({"pa": "k1", "pb": "k2", "pc": "k3"}[fallback.provider_name]),
        fallback.model,
        retry_after=60.0,
    )
    assert (
        router.fallback_for(critic, RateLimited(critic.provider_name, "slow")) is None
    )


def test_critic_fallback_prefers_other_provider_of_independent_family(
    tmp_path: Path,
) -> None:
    """When only the solver family and a second provider of the critic family remain,
    critic fallback stays on the independent family via the other provider."""
    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "critic"))
    solver, critic = routing.decisions
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"
    fallback = router.fallback_for(critic, RateLimited(critic.provider_name, "slow"))
    assert fallback is not None
    assert fallback.family == "qwen"
    assert fallback.provider_name != critic.provider_name
    assert fallback.forbid_families == ("gpt-oss",)


def test_fallback_for_honors_explicit_forbid_families_kwarg(tmp_path: Path) -> None:
    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-mist", "family": "mistral", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    manual = RoutingDecision(
        provider=router._providers["pb"],
        model="pb-mist",
        provider_name="pb",
        family="mistral",
        role="critic",
        reason="manual",
    )
    assert (
        router.fallback_for(
            manual, RateLimited("pb", "slow"), forbid_families={"gpt-oss"}
        )
        is None
    )


async def test_critic_validation_retry_never_falls_back_to_solver_family(
    tmp_path: Path,
) -> None:
    """Critic failing validation twice must raise instead of falling back to gpt-oss."""
    from src.agents.base_agent import AgentValidationError
    from src.agents.critic import CriticAgent

    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-mist", "family": "mistral", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    bad_critic = MockProvider(always_fail={"critic": "malformed"}, provider_name="pb")
    router._providers["pb"] = bad_critic
    routing = router.route_team(_team("solver", "critic"))
    solver, critic_dec = routing.decisions
    assert solver.family == "gpt-oss"
    assert critic_dec.family == "mistral"

    critic = CriticAgent(
        agent_id="agent_02",
        provider=bad_critic,
        model=critic_dec.model,
        router=router,
        routing=critic_dec,
        family=critic_dec.family,
        forbid_families=critic_dec.forbid_families,
    )
    with pytest.raises(AgentValidationError):
        await critic.run("Is this claim true?")


async def test_critic_validation_retry_uses_independent_critic_family(
    tmp_path: Path,
) -> None:
    """Critic validation retry selects qwen (not solver family gpt-oss)."""
    from src.agents.critic import CriticAgent

    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-mist", "family": "mistral", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    bad_critic = MockProvider(always_fail={"critic": "malformed"}, provider_name="pb")
    good_qwen = MockProvider(provider_name="pc", model="pc-qwen")
    router._providers["pb"] = bad_critic
    router._providers["pc"] = good_qwen

    solver_dec = RoutingDecision(
        provider=router._providers["pa"],
        model="pa-oss",
        provider_name="pa",
        family="gpt-oss",
        role="solver",
        reason="test",
    )
    critic_dec = RoutingDecision(
        provider=bad_critic,
        model="pb-mist",
        provider_name="pb",
        family="mistral",
        role="critic",
        reason="test",
        forbid_families=(solver_dec.family,),
    )
    critic = CriticAgent(
        agent_id="agent_02",
        provider=bad_critic,
        model="pb-mist",
        router=router,
        routing=critic_dec,
        family="mistral",
        forbid_families=("gpt-oss",),
    )
    output = await critic.run("Is this claim true?")
    assert output.family == "qwen"
    assert output.provider == "pc"


async def test_manager_critic_retry_and_reroute_avoid_active_solver_only(
    tmp_path: Path,
) -> None:
    """After solver retries from gpt-oss to qwen, critic excludes only qwen
    and may recover onto gpt-oss when still usable for critique."""
    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
        "pd": [{"id": "pd-mist", "family": "mistral", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(
        tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    bad_solver = MockProvider(always_fail={"solver": "rate_limit"}, provider_name="pa")
    qwen_provider = MockProvider(provider_name="pb", model="pb-qwen")
    bad_critic = MockProvider(always_fail={"critic": "rate_limit"}, provider_name="pc")
    mistral_provider = MockProvider(provider_name="pd", model="pd-mist")
    router._providers["pa"] = bad_solver
    router._providers["pb"] = qwen_provider
    router._providers["pc"] = bad_critic
    router._providers["pd"] = mistral_provider

    manager = AgentManager(router, "exec-critic-indep")
    agents = manager.create_team(_team("solver", "critic"))
    solver, critic = agents
    assert solver.family == "gpt-oss"
    assert critic.family == "gemini"

    # Solver fails on gpt-oss and retries onto qwen; critic excludes qwen only.
    await manager._run_with_retry(solver, "Question?")
    assert manager.agents[solver.agent_id].family == "qwen"
    assert manager._decisions[critic.agent_id].forbid_families == ("qwen",)

    # Open mistral so gpt-oss is the only remaining independent critic candidate.
    for _ in range(3):
        manager.breaker.record_failure("pd-mist", "critic")
    fallback = manager._fallback_skipping_open(
        manager._decisions[critic.agent_id],
        RateLimited("pc", "slow"),
        "critic",
    )
    assert fallback is not None
    assert fallback.family == "gpt-oss"
    assert fallback.family != "qwen"

    # With both gpt-oss and mistral opened, critic has no independent candidate left.
    for _ in range(3):
        manager.breaker.record_failure("pa-oss", "critic")
    assert manager.reroute_open_circuit(critic) is None


async def test_solver_validation_fallback_cannot_use_assigned_critic_family(
    tmp_path: Path,
) -> None:
    """In a 3-family team, solver carries the actual assigned critic family
    into forbid_families (not just the reserved family)."""
    from src.agents.solver import SolverAgent

    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    bad_solver = MockProvider(always_fail={"solver": "malformed"}, provider_name="pa")
    qwen_provider = MockProvider(provider_name="pb", model="pb-qwen")
    gem_provider = MockProvider(provider_name="pc", model="pc-gem")
    router._providers["pa"] = bad_solver
    router._providers["pb"] = qwen_provider
    router._providers["pc"] = gem_provider

    routing = router.route_team(_team("solver", "critic"))
    solver_dec, critic_dec = routing.decisions
    assert solver_dec.family == "gpt-oss"
    assert critic_dec.family == "qwen"
    # Even though gemini was reserved, solver forbids the ACTUAL critic (qwen).
    assert solver_dec.forbid_families == ("qwen",)

    solver = SolverAgent(
        agent_id="agent_01",
        provider=bad_solver,
        model=solver_dec.model,
        router=router,
        routing=solver_dec,
        family=solver_dec.family,
        forbid_families=solver_dec.forbid_families,
    )
    out = await solver.run("Question?")
    assert out.family == "gemini"
    assert out.family != critic_dec.family


async def test_manager_syncs_critic_forbid_to_internal_solver_fallback_family(
    tmp_path: Path,
) -> None:
    """When BaseAgent falls back internally from gpt-oss to gemini, critic
    retains both active gpt-oss and producing gemini, reports fallback
    provenance, and releases gemini once debate supersedes the output."""
    from src.agents.base_agent import AgentOutput

    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    bad_solver = MockProvider(always_fail={"solver": "malformed"}, provider_name="pa")
    qwen_provider = MockProvider(provider_name="pb", model="pb-qwen")
    gem_provider = MockProvider(provider_name="pc", model="pc-gem")
    router._providers["pa"] = bad_solver
    router._providers["pb"] = qwen_provider
    router._providers["pc"] = gem_provider

    manager = AgentManager(router, "exec-internal-fb")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"

    out = await manager._run_with_retry(solver, "Question?")
    assert out.family == "gemini"
    assert out.outcome == "fallback_success"
    assert manager._decisions[critic.agent_id].forbid_families == (
        "gemini",
        "gpt-oss",
    )

    # Routing metadata and persisted AgentRun reflect the validation fallback model.
    info = {e["agent_id"]: e for e in manager.get_agent_info()}
    assert info[solver.agent_id]["provider_name"] == "pc"
    assert info[solver.agent_id]["model"] == "pc-gem"
    assert info[solver.agent_id]["family"] == "gemini"

    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(db, "exec-internal-fb", manager.get_agent_info())
    db.commit()
    solver_rows = (
        db.query(AgentRun)
        .filter(AgentRun.execution_id == "exec-internal-fb")
        .filter(AgentRun.agent_type == "solver")
        .all()
    )
    assert len(solver_rows) == 1
    assert (solver_rows[0].provider, solver_rows[0].model) == ("pc", "pc-gem")
    db.close()

    # Once a later debate round produces an output on the solver's active
    # gpt-oss family, the superseded gemini exclusion is released.
    manager.sync_round_outputs(
        [
            AgentOutput(
                agent_id=solver.agent_id,
                agent_type="solver",
                position="updated",
                confidence=0.8,
                family="gpt-oss",
                outcome="primary_success",
            )
        ]
    )
    assert manager._decisions[critic.agent_id].forbid_families == ("gpt-oss",)


async def test_debate_round_excludes_same_family_outputs_from_critic() -> None:
    """Ordinary debate never passes a same-family output to a critic."""
    from types import SimpleNamespace

    from src.agents.base_agent import AgentOutput
    from src.orchestration.debate import DebateManager

    captured: dict[str, list[str]] = {}

    class _Agent:
        def __init__(self, agent_id: str, agent_type: str, family: str) -> None:
            self.agent_id = agent_id
            self.agent_type = agent_type
            self.family = family
            self.provider = SimpleNamespace(provider_name="p")
            self.model = "m"

        async def critique(
            self,
            question: str,
            others: list[AgentOutput],
            round_number: int,
            context: dict[str, Any] | None = None,
        ) -> AgentOutput:
            captured[self.agent_id] = [o.agent_id for o in others]
            return AgentOutput(
                agent_id=self.agent_id,
                agent_type=self.agent_type,
                position="ok",
                confidence=0.8,
                confidence_raw=0.8,
                family=self.family,
                outcome="primary_success",
            )

    critic = _Agent("critic_01", "critic", "qwen")
    outputs = [
        AgentOutput(
            agent_id="solver_same",
            agent_type="solver",
            position="same-fam",
            confidence=0.8,
            family="qwen",
            outcome="fallback_success",
        ),
        AgentOutput(
            agent_id="solver_diff",
            agent_type="solver",
            position="diff-fam",
            confidence=0.8,
            family="gpt-oss",
            outcome="primary_success",
        ),
    ]
    dm = DebateManager("exec-debate-indep")
    await dm.run_debate_round([critic], outputs, "Q?", round_number=1)
    assert captured["critic_01"] == ["solver_diff"]


async def test_manager_critic_retry_fails_instead_of_using_solver_family(
    tmp_path: Path,
) -> None:
    """With only gpt-oss (solver) and qwen (critic), critic retry raises RateLimited."""
    router, _ = _router(tmp_path, _fam2(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    bad_critic = MockProvider(always_fail={"critic": "rate_limit"}, provider_name="pc")
    router._providers["pc"] = bad_critic
    manager = AgentManager(router, "exec-critic-block")
    _, critic = manager.create_team(_team("solver", "critic"))
    assert critic.family == "qwen"
    with pytest.raises(RateLimited):
        await manager._run_with_retry(critic, "Question?")


async def test_run_all_independent_reconciles_caller_agents_after_retry(
    tmp_path: Path,
) -> None:
    """Manager-level retry in run_all_independent updates caller's agents list."""
    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    router._providers["pa"] = MockProvider(
        always_fail={"solver": "rate_limit"}, provider_name="pa"
    )
    router._providers["pb"] = MockProvider(provider_name="pb", model="pb-qwen")
    router._providers["pc"] = MockProvider(provider_name="pc", model="pc-gem")

    manager = AgentManager(router, "exec-reconcile")
    agents = manager.create_team(_team("solver", "critic"))
    orig_solver = agents[0]
    assert orig_solver.family == "gpt-oss"

    await manager.run_all_independent(agents, "Question?")
    assert agents[0] is manager.agents[orig_solver.agent_id]
    assert agents[0] is not orig_solver
    assert agents[0].family == "gemini"


async def test_critic_replacement_updates_solver_forbid_families(
    tmp_path: Path,
) -> None:
    """When a critic retries onto a new family, solver exclusions update so
    the solver can recover onto the former critic family and avoids the new one."""
    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    router._providers["pa"] = MockProvider(
        always_fail={"solver": "malformed"}, provider_name="pa"
    )
    router._providers["pb"] = MockProvider(
        always_fail={"critic": "rate_limit"}, provider_name="pb", model="pb-qwen"
    )
    router._providers["pc"] = MockProvider(provider_name="pc", model="pc-gem")

    manager = AgentManager(router, "exec-critic-sync-solver")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"
    assert manager._decisions[solver.agent_id].forbid_families == ("qwen",)

    # Critic fails on qwen and retries onto gemini; solver now forbids gemini,
    # freeing qwen as a valid independent recovery family for the solver.
    await manager._run_with_retry(critic, "Question?")
    assert manager.agents[critic.agent_id].family == "gemini"
    assert manager._decisions[solver.agent_id].forbid_families == ("gemini",)
    assert solver._forbid_families == {"gemini"}

    out = await solver.run("Question?")
    assert out.family == "qwen"
    assert out.family != manager.agents[critic.agent_id].family


async def test_circuit_reroute_retains_prior_output_family_until_replaced(
    tmp_path: Path,
) -> None:
    """Rerouting an open-circuited solver keeps its prior output's family
    excluded for critics until sync_round_outputs() replaces that output."""
    from src.agents.base_agent import AgentOutput

    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    manager = AgentManager(router, "exec-reroute-retain")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"

    solver.last_output_provenance = {
        "provider_name": solver.provider.provider_name,
        "model": solver.model,
        "family": solver.family,
        "outcome": "primary_success",
    }
    for _ in range(3):
        manager.breaker.record_failure(solver.model, "solver")
    label = manager.reroute_open_circuit(solver)
    assert label is not None
    new_solver = manager.agents[solver.agent_id]
    assert new_solver.family == "gemini"
    # Prior gpt-oss output is still active until debate replaces it.
    assert manager._decisions[critic.agent_id].forbid_families == (
        "gemini",
        "gpt-oss",
    )

    manager.sync_round_outputs(
        [
            AgentOutput(
                agent_id=solver.agent_id,
                agent_type="solver",
                position="fresh",
                confidence=0.8,
                family="gemini",
                outcome="primary_success",
            )
        ]
    )
    assert manager._decisions[critic.agent_id].forbid_families == ("gemini",)


async def test_circuit_reroute_skips_unproduced_or_failed_family(
    tmp_path: Path,
) -> None:
    """Rerouting an agent without a live successful output must not record its
    assignment family in _produced_solver_families or _produced_critic_families."""
    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    manager = AgentManager(router, "exec-reroute-no-output")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"

    # Solver has never produced an output (last_output_provenance is None).
    for _ in range(3):
        manager.breaker.record_failure(solver.model, "solver")
    assert manager.reroute_open_circuit(solver) is not None
    assert solver.agent_id not in manager._produced_solver_families
    assert manager._decisions[critic.agent_id].forbid_families == ("gemini",)

    # Critic last output is a failed sentinel.
    critic.last_output_provenance = {
        "provider_name": critic.provider.provider_name,
        "model": critic.model,
        "family": critic.family,
        "outcome": "failed",
    }
    for _ in range(3):
        manager.breaker.record_failure(critic.model, "critic")
    assert manager.reroute_open_circuit(critic) is not None
    assert critic.agent_id not in manager._produced_critic_families
    assert manager._decisions[solver.agent_id].forbid_families == (
        manager.agents[critic.agent_id].family,
    )


async def test_critic_validation_fallback_rejects_attacked_peer_families(
    tmp_path: Path,
) -> None:
    """During critique(), a critic validation fallback skips families of peer
    outputs it is attacking (peer critics, researchers, debate-fallback solvers)."""
    from src.agents.base_agent import AgentOutput, AgentValidationError
    from src.agents.critic import CriticAgent

    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    router._providers["pb"] = MockProvider(
        always_fail={"critic": "malformed"}, provider_name="pb", model="pb-strong"
    )
    router._providers["pc"] = MockProvider(provider_name="pc", model="pc-flash")
    router._providers["pd"] = MockProvider(provider_name="pd", model="pd-chat")

    routing = router.route_team(_team("solver", "critic"))
    _, critic_dec = routing.decisions
    assert critic_dec.family == "qwen"

    critic = CriticAgent(
        agent_id="critic_01",
        provider=router._providers["pb"],
        model=critic_dec.model,
        router=router,
        routing=critic_dec,
        family=critic_dec.family,
        forbid_families=critic_dec.forbid_families,
    )
    others = [
        AgentOutput(
            agent_id="solver_01",
            agent_type="solver",
            position="p1",
            confidence=0.8,
            family="gpt-oss",
            outcome="primary_success",
        ),
        AgentOutput(
            agent_id="critic_02",
            agent_type="critic",
            position="p2",
            confidence=0.7,
            family="gemini",
            outcome="primary_success",
        ),
    ]
    # Critic must skip both gpt-oss (solver) and gemini (peer critic) -> mistral.
    out = await critic.critique("Q?", others, round_number=1)
    assert out.outcome == "fallback_success"
    assert out.family == "mistral"

    # When no non-peer family remains, fallback is rejected rather than
    # critiquing a peer from the same family.
    others_all = [
        *others,
        AgentOutput(
            agent_id="researcher_01",
            agent_type="researcher",
            position="p3",
            confidence=0.7,
            family="mistral",
            outcome="primary_success",
        ),
    ]
    with pytest.raises(AgentValidationError):
        await critic.critique("Q?", others_all, round_number=1)


async def test_inflight_solver_validation_fallback_blocks_concurrent_critic_retry(
    tmp_path: Path,
) -> None:
    """When a solver enters an in-flight validation fallback onto family C,
    a concurrent critic transport retry must skip family C and pick family D."""
    import asyncio
    import json
    from typing import Any, NoReturn

    from src.providers.base import ChatMessage, ProviderResponse
    from src.providers.errors import ProviderDown

    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    fallback_entered = asyncio.Event()
    release_solver = asyncio.Event()

    class _PausedSolverFallback(MockProvider):
        async def generate(
            self,
            messages: list[ChatMessage],
            model: str | None = None,
            temperature: float = 0.2,
            max_tokens: int = 2048,
            **kwargs: Any,
        ) -> ProviderResponse:
            fallback_entered.set()
            await release_solver.wait()
            return ProviderResponse(
                content=json.dumps(
                    {
                        "position": "solver fallback ok",
                        "reasoning_summary": "r",
                        "confidence": 0.7,
                        "evidence": [],
                        "supports": [],
                        "disagrees_with": [],
                        "remaining_uncertainty": [],
                    }
                ),
                model=model or self.model,
                provider=self.provider_name,
                input_tokens=1,
                output_tokens=1,
                total_tokens=2,
            )

    class _GatedCriticPrimary(MockProvider):
        async def generate(
            self,
            messages: list[ChatMessage],
            model: str | None = None,
            temperature: float = 0.2,
            max_tokens: int = 2048,
            **kwargs: Any,
        ) -> NoReturn:
            await fallback_entered.wait()
            raise ProviderDown("pb", "pb down")

    router._providers["pa"] = MockProvider(
        always_fail={"solver": "malformed"}, provider_name="pa", model="pa-fast"
    )
    router._providers["pb"] = _GatedCriticPrimary(provider_name="pb", model="pb-strong")
    router._providers["pc"] = _PausedSolverFallback(
        provider_name="pc", model="pc-flash"
    )
    router._providers["pd"] = MockProvider(provider_name="pd", model="pd-chat")

    manager = AgentManager(router, "exec-inflight-fallback")
    agents = manager.create_team(_team("solver", "critic"))
    assert agents[0].family == "gpt-oss"
    assert agents[1].family == "qwen"

    async def _release_soon() -> None:
        await asyncio.wait_for(fallback_entered.wait(), timeout=2.0)
        # Allow the critic retry to observe the in-flight reservation while
        # the solver fallback call is still blocked.
        await asyncio.sleep(0.05)
        release_solver.set()

    releaser = asyncio.create_task(_release_soon())
    try:
        outputs = await asyncio.wait_for(
            manager.run_all_independent(agents, "Q?"), timeout=5.0
        )
    finally:
        release_solver.set()
        await releaser

    solver_out = next(o for o in outputs if o.agent_type == "solver")
    critic_out = next(o for o in outputs if o.agent_type == "critic")
    assert solver_out.family == "gemini"
    assert critic_out.family == "mistral"
    assert solver_out.family != critic_out.family


async def test_reroute_critic_family_collisions_repairs_healthy_collision(
    tmp_path: Path,
) -> None:
    """reroute_critic_family_collisions() moves a healthy critic whose family
    matches a solver's produced family onto an independent family, and is a
    no-op when no independent family exists."""
    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    manager = AgentManager(router, "exec-collision-repair")
    agents = manager.create_team(_team("solver", "critic"))
    solver, critic = agents
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"

    # Simulate a solver output that came from the critic's family (qwen).
    manager._produced_solver_families[solver.agent_id] = "qwen"
    manager._sync_family_exclusions()

    reroutes = manager.reroute_critic_family_collisions(agents)
    assert len(reroutes) == 1
    assert reroutes[0][0] == critic.agent_id
    new_critic = agents[1]
    assert new_critic.family not in {"gpt-oss", "qwen"}

    # No collision remains -> no-op.
    assert manager.reroute_critic_family_collisions(agents) == []


async def test_direct_run_failed_fallback_releases_inflight_reservation(
    tmp_path: Path,
) -> None:
    """When a direct agent.run() (debate/adversarial path) enters a validation
    fallback that fails or times out, its in-flight family reservation is
    released so a later critic reroute_open_circuit() can use that family."""
    from typing import Any, NoReturn

    from src.providers.base import ChatMessage
    from src.providers.errors import ProviderDown

    class _DownFallbackProvider(MockProvider):
        async def generate(
            self,
            messages: list[ChatMessage],
            model: str | None = None,
            temperature: float = 0.2,
            max_tokens: int = 2048,
            **kwargs: Any,
        ) -> NoReturn:
            raise ProviderDown("pc", "pc down")

    router, _ = _router(tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    router._providers["pa"] = MockProvider(
        always_fail={"solver": "malformed"}, provider_name="pa", model="pa-fast"
    )
    router._providers["pb"] = MockProvider(provider_name="pb", model="pb-strong")
    router._providers["pc"] = _DownFallbackProvider(
        provider_name="pc", model="pc-flash"
    )

    manager = AgentManager(router, "exec-direct-fallback-fail")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"

    with pytest.raises(ProviderDown):
        await solver.run("debate round question")

    assert solver.agent_id not in manager._inflight_solver_families
    assert "gemini" not in manager._solver_families()

    manager.breaker.record_failure(critic.model, critic.agent_type)
    label = manager.reroute_open_circuit(critic)
    assert label is not None
    assert manager.agents[critic.agent_id].family == "gemini"


async def test_direct_run_superseded_fallback_releases_reservation_after_sync(
    tmp_path: Path,
) -> None:
    """When a direct agent.run() validation fallback succeeds and is later
    superseded by a round output from the primary family, sync_round_outputs()
    releases both the in-flight reservation and the produced family override."""
    from src.agents.base_agent import AgentOutput

    router, _ = _router(tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3"})
    router._providers["pa"] = MockProvider(
        always_fail={"solver": "malformed"}, provider_name="pa", model="pa-fast"
    )
    router._providers["pb"] = MockProvider(provider_name="pb", model="pb-strong")
    router._providers["pc"] = MockProvider(provider_name="pc", model="pc-flash")

    manager = AgentManager(router, "exec-direct-fallback-superseded")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"

    fallback_out = await solver.run("debate round 1")
    assert fallback_out.family == "gemini"

    manager.sync_round_outputs([fallback_out])
    assert solver.agent_id not in manager._inflight_solver_families
    assert manager._produced_solver_families[solver.agent_id] == "gemini"

    superseded_out = AgentOutput(
        agent_id=solver.agent_id,
        agent_type="solver",
        position="back on primary",
        reasoning_summary="ok",
        confidence=0.8,
        confidence_raw=0.8,
        provider="pa",
        model="pa-fast",
        family="gpt-oss",
        outcome="primary_success",
    )
    manager.sync_round_outputs([superseded_out])
    assert solver.agent_id not in manager._inflight_solver_families
    assert solver.agent_id not in manager._produced_solver_families
    assert "gemini" not in manager._solver_families()

    manager.breaker.record_failure(critic.model, critic.agent_type)
    label = manager.reroute_open_circuit(critic)
    assert label is not None
    assert manager.agents[critic.agent_id].family == "gemini"


@pytest.mark.parametrize(
    "bad_position",
    [
        "   ",
        "Unable to complete analysis due to an error.",
    ],
)
async def test_unusable_fallback_output_does_not_block_critic_reroute(
    tmp_path: Path, bad_position: str
) -> None:
    """A schema-valid fallback reply with whitespace-only or FAILED_POSITION
    position must not be recorded as a successful provenance family or restored
    during a later solver reroute to block the critic's only healthy replacement."""
    import json
    from src.providers.base import ProviderResponse

    class _UnusableReplyProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            return ProviderResponse(
                content=json.dumps(
                    {
                        "position": bad_position,
                        "reasoning_summary": "placeholder",
                        "confidence": 0.5,
                    }
                ),
                model=kwargs.get("model", "pc-flash"),
                provider="pc",
                input_tokens=1,
                output_tokens=1,
                total_tokens=2,
            )

    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    router._providers["pa"] = MockProvider(
        always_fail={"solver": "malformed"}, provider_name="pa", model="pa-fast"
    )
    # pc (gemini) returns schema-valid but unusable reply.
    router._providers["pb"] = MockProvider(provider_name="pb", model="pb-strong")
    router._providers["pc"] = _UnusableReplyProvider(
        provider_name="pc", model="pc-flash"
    )
    router._providers["pd"] = MockProvider(provider_name="pd", model="pd-chat")

    manager = AgentManager(router, "exec-unusable-fallback-provenance")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"

    out = await solver.run("Question?")
    assert out.family == "gemini"
    assert out.outcome == "failed"
    assert solver.agent_id not in manager._inflight_solver_families
    assert "gemini" not in manager._solver_families()
    assert solver.last_output_provenance is not None
    assert solver.last_output_provenance["outcome"] == "failed"

    manager._record_output_family(solver, out)
    assert solver.agent_id not in manager._produced_solver_families

    manager.sync_round_outputs([out])
    assert solver.agent_id not in manager._produced_solver_families
    assert solver.last_output_provenance is None

    # Trip critic breaker: pc (gemini) is its only healthy independent
    # replacement and must remain available after solver's unusable fallback.
    for _ in range(3):
        manager.breaker.record_failure(critic.model, "critic")
        manager.breaker.record_failure("pa-fast", "critic")

    assert solver.agent_id not in manager._produced_solver_families
    assert "gemini" not in manager._solver_families()

    label = manager.reroute_open_circuit(critic)
    assert label is not None
    assert manager.agents[critic.agent_id].family == "gemini"


async def test_collision_repair_preserves_completed_critic_provenance_until_new_success(
    tmp_path: Path,
) -> None:
    """Collision repair keeps the replacement critic active while preserving
    the original critic's completed provenance through failures and
    carry-forwards, replacing it only when a subsequent output succeeds."""
    from src.agents.base_agent import AgentOutput

    providers = {
        "pa": [{"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["solver", "critic"]}],
        "pd": [{"id": "pd-llama", "family": "llama", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(
        tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    router._providers["pa"] = MockProvider(provider_name="pa", model="pa-oss")
    router._providers["pb"] = MockProvider(provider_name="pb", model="pb-qwen")
    router._providers["pc"] = MockProvider(provider_name="pc", model="pc-gem")
    router._providers["pd"] = MockProvider(provider_name="pd", model="pd-llama")

    manager = AgentManager(router, "exec-collision-prov")
    solver, critic = manager.create_team(_team("solver", "critic"))
    assert solver.family == "gpt-oss"
    assert critic.family == "qwen"
    orig_provider = critic.provider.provider_name
    orig_model = critic.model
    orig_family = critic.family

    # Critic completes its initial run on pb/pb-qwen.
    critic_out = await manager._run_with_retry(critic, "Critique this?")
    assert critic_out.outcome == "primary_success"
    assert critic_out.provider == orig_provider
    assert critic_out.model == orig_model
    orig_reason = manager._decisions[critic.agent_id].reason

    # Solver completes via fallback on qwen, colliding with the critic's active family.
    solver_out = AgentOutput(
        agent_id=solver.agent_id,
        agent_type="solver",
        position="solver answer",
        confidence=0.8,
        provider="pb",
        model="pb-qwen",
        family="qwen",
        outcome="fallback_success",
    )
    manager.sync_round_outputs([solver_out, critic_out])

    agents = [solver, critic]
    reroutes = manager.reroute_critic_family_collisions(agents)
    assert len(reroutes) == 1
    replacement = manager.agents[critic.agent_id]
    assert replacement is not critic
    assert agents[1] is replacement
    assert replacement.family != orig_family

    # 1. Completed provenance preserves the original critic's provider/model/family,
    #    while active assignment fields report the replacement agent and not_run status.
    info = {e["agent_id"]: e for e in manager.get_agent_info()}
    active = {e["agent_id"]: e for e in manager.get_active_assignments()}
    assert info[critic.agent_id]["provider_name"] == orig_provider
    assert info[critic.agent_id]["model"] == orig_model
    assert info[critic.agent_id]["family"] == orig_family
    assert info[critic.agent_id]["reason"] == orig_reason
    assert info[critic.agent_id]["assigned_provider_name"] == (
        replacement.provider.provider_name
    )
    assert info[critic.agent_id]["assigned_model"] == replacement.model
    assert info[critic.agent_id]["assigned_family"] == replacement.family
    assert info[critic.agent_id]["attempt_outcome"] == "not_run"
    assert info[critic.agent_id]["provenance_source"] == "historical_completed"
    assert active[critic.agent_id]["family"] == replacement.family
    assert active[critic.agent_id]["attempt_outcome"] == "not_run"

    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(db, "exec-collision-prov-1", manager.get_agent_info())
    db.commit()
    rows = (
        db.query(AgentRun)
        .filter(AgentRun.execution_id == "exec-collision-prov-1")
        .filter(AgentRun.agent_type == "critic")
        .all()
    )
    assert len(rows) == 1
    assert (rows[0].provider, rows[0].model) == (orig_provider, orig_model)
    assert (rows[0].assigned_provider, rows[0].assigned_model) == (
        replacement.provider.provider_name,
        replacement.model,
    )
    assert rows[0].attempt_outcome == "not_run"
    assert rows[0].status == "completed_historical"

    # 2. Failed debate output and carry-forward on replacement do not overwrite provenance,
    #    while active assignment outcome becomes "failed" and is preserved in SQLite history.
    failed_out = AgentOutput(
        agent_id=critic.agent_id,
        agent_type="critic",
        position="Unable to complete analysis due to an error.",
        confidence=0.1,
        provider=replacement.provider.provider_name,
        model=replacement.model,
        family=replacement.family,
        outcome="failed",
    )
    carry_forward = AgentOutput(
        agent_id=critic.agent_id,
        agent_type="critic",
        position=critic_out.position,
        confidence=critic_out.confidence,
        provider=orig_provider,
        model=orig_model,
        family=orig_family,
        failed_round=1,
        outcome="primary_success",
    )
    manager.sync_round_outputs([failed_out, carry_forward])
    info = {e["agent_id"]: e for e in manager.get_agent_info()}
    active = {e["agent_id"]: e for e in manager.get_active_assignments()}
    assert info[critic.agent_id]["provider_name"] == orig_provider
    assert info[critic.agent_id]["model"] == orig_model
    assert info[critic.agent_id]["family"] == orig_family
    assert info[critic.agent_id]["reason"] == orig_reason
    assert info[critic.agent_id]["attempt_outcome"] == "failed"
    assert info[critic.agent_id]["provenance_source"] == "historical_completed"
    assert active[critic.agent_id]["family"] == replacement.family
    assert active[critic.agent_id]["attempt_outcome"] == "failed"

    _persist_agent_runs(db, "exec-collision-prov-failed", manager.get_agent_info())
    db.commit()
    failed_hist_rows = (
        db.query(AgentRun)
        .filter(AgentRun.execution_id == "exec-collision-prov-failed")
        .filter(AgentRun.agent_type == "critic")
        .all()
    )
    assert len(failed_hist_rows) == 1
    assert (failed_hist_rows[0].provider, failed_hist_rows[0].model) == (
        orig_provider,
        orig_model,
    )
    assert (
        failed_hist_rows[0].assigned_provider,
        failed_hist_rows[0].assigned_model,
    ) == (
        replacement.provider.provider_name,
        replacement.model,
    )
    assert failed_hist_rows[0].attempt_outcome == "failed"
    assert failed_hist_rows[0].status == "completed_historical"

    # 3. Subsequent successful debate output on replacement updates provenance.
    replacement_out = await manager._run_with_retry(replacement, "Re-critique?")
    assert replacement_out.outcome == "primary_success"
    manager.sync_round_outputs([replacement_out])
    info = {e["agent_id"]: e for e in manager.get_agent_info()}
    active = {e["agent_id"]: e for e in manager.get_active_assignments()}
    assert info[critic.agent_id]["provider_name"] == replacement.provider.provider_name
    assert info[critic.agent_id]["model"] == replacement.model
    assert info[critic.agent_id]["family"] == replacement.family
    assert info[critic.agent_id]["attempt_outcome"] == "primary_success"
    assert info[critic.agent_id]["provenance_source"] == "latest_attempt"
    assert active[critic.agent_id]["attempt_outcome"] == "primary_success"

    _persist_agent_runs(db, "exec-collision-prov-2", manager.get_agent_info())
    db.commit()
    rows = (
        db.query(AgentRun)
        .filter(AgentRun.execution_id == "exec-collision-prov-2")
        .filter(AgentRun.agent_type == "critic")
        .all()
    )
    assert len(rows) == 1
    assert (rows[0].provider, rows[0].model) == (
        replacement.provider.provider_name,
        replacement.model,
    )
    assert (rows[0].assigned_provider, rows[0].assigned_model) == (
        replacement.provider.provider_name,
        replacement.model,
    )
    assert rows[0].attempt_outcome == "primary_success"
    assert rows[0].status == "completed"

    _persist_agent_runs(
        db,
        "exec-collision-prov-3",
        [
            {
                "agent_type": "solver",
                "role_description": "s",
                "model": "m-fail",
                "provider_name": "p-fail",
                "attempt_outcome": "failed",
                "provenance_source": "assigned_only",
            }
        ],
    )
    db.commit()
    failed_rows = (
        db.query(AgentRun)
        .filter(AgentRun.execution_id == "exec-collision-prov-3")
        .all()
    )
    assert len(failed_rows) == 1
    assert failed_rows[0].status == "failed"
    db.close()


def test_agent_manager_prefers_in_place_routing_and_record_attempt_outcome() -> None:
    """In-place synthesizer fallback uses agent._routing and agent.family."""
    from types import SimpleNamespace

    from src.orchestration.agent_manager import AgentManager
    from src.providers.mock_provider import MockProvider

    p_orig = MockProvider(provider_name="pa")
    p_fb = MockProvider(provider_name="pb")
    manager = AgentManager(SimpleNamespace(), "exec-inplace-synth")
    orig_decision = SimpleNamespace(
        provider=p_orig,
        provider_name="pa",
        model="m-orig",
        family="gemini",
        role="synthesizer",
        reason="initial synth",
    )
    agent = manager._instantiate(
        {"agent_type": "synthesizer", "role_description": "Final Synthesizer"},
        orig_decision,
        agent_id="agent_synth",
    )
    fb_decision = SimpleNamespace(
        provider=p_fb,
        provider_name="pb",
        model="m-fb",
        family="qwen",
        role="synthesizer",
        reason="fallback synth",
    )
    agent.provider = p_fb
    agent.model = "m-fb"
    agent.family = "qwen"
    agent._routing = fb_decision

    active = {e["agent_id"]: e for e in manager.get_active_assignments()}
    info = {e["agent_id"]: e for e in manager.get_agent_info()}
    assert active["agent_synth"]["provider_name"] == "pb"
    assert active["agent_synth"]["model"] == "m-fb"
    assert active["agent_synth"]["family"] == "qwen"
    assert active["agent_synth"]["reason"] == "fallback synth"
    assert info["agent_synth"]["assigned_family"] == "qwen"
    assert info["agent_synth"]["assigned_reason"] == "fallback synth"

    manager.record_attempt_outcome("agent_synth", "failed")
    assert manager.get_active_assignments()[0]["attempt_outcome"] == "failed"
    assert manager.get_agent_info()[0]["attempt_outcome"] == "failed"


async def test_run_with_retry_marks_failed_on_non_retryable_errors() -> None:
    """Non-retryable exceptions mark attempt_outcome='failed' in both try blocks."""
    from types import SimpleNamespace

    from src.orchestration.agent_manager import AgentManager
    from src.providers.errors import ProviderDown
    from src.providers.mock_provider import MockProvider

    p_a = MockProvider(provider_name="pa")
    p_b = MockProvider(provider_name="pb")

    class _BoomRouter:
        def fallback_for(
            self, decision: Any, error: Exception, **kwargs: Any
        ) -> SimpleNamespace:
            return SimpleNamespace(
                provider=p_b,
                provider_name="pb",
                model="m-b",
                family="qwen",
                role="solver",
                reason="fb",
            )

    manager = AgentManager(_BoomRouter(), "exec-nonretry-1")
    agent = manager._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        SimpleNamespace(
            provider=p_a,
            provider_name="pa",
            model="m-a",
            family="gemini",
            role="solver",
            reason="primary",
        ),
        agent_id="agent_01",
    )

    async def _primary_boom(*args: Any, **kwargs: Any) -> Any:
        raise ValueError("primary bug")

    agent.run = _primary_boom  # type: ignore[method-assign]
    with pytest.raises(ValueError, match="primary bug"):
        await manager._run_with_retry(agent, "Q?")
    assert manager._latest_attempt_outcome["agent_01"] == "failed"

    # Retry branch non-retryable error
    manager2 = AgentManager(_BoomRouter(), "exec-nonretry-2")
    agent2 = manager2._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        SimpleNamespace(
            provider=p_a,
            provider_name="pa",
            model="m-a",
            family="gemini",
            role="solver",
            reason="primary",
        ),
        agent_id="agent_02",
    )

    async def _primary_down(*args: Any, **kwargs: Any) -> Any:
        raise ProviderDown("pa", "pa down")

    async def _retry_boom(*args: Any, **kwargs: Any) -> Any:
        raise ValueError("retry bug")

    agent2.run = _primary_down  # type: ignore[method-assign]
    p_b.generate = _retry_boom  # type: ignore[method-assign]
    with pytest.raises(ValueError, match="retry bug"):
        await manager2._run_with_retry(agent2, "Q?")
    assert manager2._latest_attempt_outcome["agent_02"] == "failed"


def test_empty_last_output_provenance_does_not_match() -> None:
    """Empty provenance dict must not vacuously match an arbitrary output."""
    from types import SimpleNamespace

    from src.agents.base_agent import AgentOutput
    from src.orchestration.agent_manager import AgentManager
    from src.providers.mock_provider import MockProvider

    p_a = MockProvider(provider_name="pa")
    manager = AgentManager(SimpleNamespace(), "exec-empty-prov")
    agent = manager._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        SimpleNamespace(
            provider=p_a,
            provider_name="pa",
            model="m-a",
            family="gemini",
            role="solver",
            reason="primary",
        ),
        agent_id="agent_01",
    )
    agent.last_output_provenance = {
        "provider_name": "",
        "model": "",
        "family": "",
        "outcome": "primary_success",
    }
    other_out = AgentOutput(
        agent_id="agent_01",
        agent_type="solver",
        position="valid answer",
        confidence=0.8,
        provider="pb",
        model="m-b",
        family="qwen",
        outcome="primary_success",
    )
    assert manager._output_from_active_agent(agent, other_out) is False
    manager._record_completed_provenance(agent, other_out)
    assert manager._completed_output_provenance["agent_01"]["provider_name"] == "pb"
    assert manager._completed_output_provenance["agent_01"]["model"] == "m-b"
    assert manager._completed_output_provenance["agent_01"]["family"] == "qwen"


async def test_debate_round_appends_failed_sentinel_when_prev_missing() -> None:
    """Failure without a previous output emits a failed sentinel for sync."""
    from types import SimpleNamespace

    from src.agents.base_agent import FAILED_POSITION
    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.debate import DebateManager
    from src.providers.mock_provider import MockProvider

    p_a = MockProvider(provider_name="pa")
    manager = AgentManager(SimpleNamespace(), "exec-debate-sentinel")
    agent = manager._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        SimpleNamespace(
            provider=p_a,
            provider_name="pa",
            model="m-a",
            family="gemini",
            role="solver",
            reason="primary",
        ),
        agent_id="agent_01",
    )

    async def _fail(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("boom")

    agent.run = _fail  # type: ignore[method-assign]
    debate = DebateManager("exec-debate-sentinel")
    updated = await debate.run_debate_round([agent], [], "Q?", round_number=1)
    assert len(updated) == 1
    assert updated[0].agent_id == "agent_01"
    assert updated[0].position == FAILED_POSITION
    assert updated[0].failed_round == 1
    assert updated[0].outcome == "failed"

    manager.sync_round_outputs(updated)
    assert manager._latest_attempt_outcome["agent_01"] == "failed"


def test_persist_agent_runs_maps_assigned_only_to_not_run() -> None:
    """assigned_only defaults to not_run unless explicitly failed/not_run."""
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from src.database.base import Base
    from src.database.models import AgentRun

    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    _persist_agent_runs(
        db,
        "exec-assigned-only-map",
        [
            {
                "agent_type": "solver",
                "role_description": "s1",
                "model": "m-1",
                "provider_name": "p-1",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "critic",
                "role_description": "c1",
                "model": "m-2",
                "provider_name": "p-2",
                "attempt_outcome": "failed",
                "provenance_source": "assigned_only",
            },
            {
                "agent_type": "researcher",
                "role_description": "r1",
                "model": None,
                "provider_name": None,
                "assigned_model": "   ",
                "assigned_provider_name": "  ",
                "attempt_outcome": "  failed  ",
                "provenance_source": "assigned_only",
            },
        ],
    )
    db.commit()
    rows = (
        db.query(AgentRun)
        .filter(AgentRun.execution_id == "exec-assigned-only-map")
        .order_by(AgentRun.agent_type.asc())
        .all()
    )
    assert [(r.agent_type, r.status) for r in rows] == [
        ("critic", "failed"),
        ("researcher", "failed"),
        ("solver", "not_run"),
    ]
    assert [
        (r.assigned_provider, r.assigned_model, r.attempt_outcome) for r in rows
    ] == [
        ("p-2", "m-2", "failed"),
        (None, None, "failed"),
        ("p-1", "m-1", None),
    ]
    researcher_row = next(r for r in rows if r.agent_type == "researcher")
    assert researcher_row.model == ""
    assert researcher_row.provider == ""
    db.close()


def test_ensure_agent_run_columns_upgrades_legacy_sqlite_table() -> None:
    """_ensure_agent_run_columns adds nullable assignment/outcome columns safely."""
    from sqlalchemy import create_engine, inspect, text

    from src.database.base import _ensure_agent_run_columns

    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE agent_runs ("
                "id VARCHAR PRIMARY KEY, execution_id VARCHAR NOT NULL, "
                "agent_type VARCHAR NOT NULL, model VARCHAR NOT NULL, "
                "provider VARCHAR NOT NULL, status VARCHAR)"
            )
        )
    _ensure_agent_run_columns(engine)
    cols = {c["name"] for c in inspect(engine).get_columns("agent_runs")}
    assert {"assigned_model", "assigned_provider", "attempt_outcome"}.issubset(cols)
    # Idempotent on second call.
    _ensure_agent_run_columns(engine)
    engine.dispose()


def test_reroute_open_circuit_walks_past_open_second_family(tmp_path: Path) -> None:
    """exclude_models prevents a 2-step cycle so reroute reaches the 3rd family."""
    providers = {
        "pa": [{"id": "pa-m", "family": "gpt-oss", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-m", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-m", "family": "gemini", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    manager = AgentManager(router, "exec-reroute-cycle")
    solver = manager.create_agent("solver", "s")
    assert solver.family == "gpt-oss"

    for _ in range(3):
        manager.breaker.record_failure("pa-m", "solver")
        manager.breaker.record_failure("pb-m", "solver")

    label = manager.reroute_open_circuit(solver)
    assert label is not None
    assert manager.agents[solver.agent_id].family == "gemini"


def test_fallback_walks_past_out_of_pin_second_family(tmp_path: Path) -> None:
    """Both _fallback_skipping_open and BaseAgent._fallback_decision skip qwen."""
    from src.agents.base_agent import BaseAgent

    providers = {
        "pa": [{"id": "pa-m", "family": "gpt-oss", "roles": ["solver"]}],
        "pb": [{"id": "pb-m", "family": "qwen", "roles": ["solver"]}],
        "pc": [{"id": "pc-m", "family": "gemini", "roles": ["solver"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    manager = AgentManager(router, "exec-pin-cycle")
    manager._allowed_families = ["gpt-oss", "gemini"]
    primary = router.route("solver", allowed_families=["gpt-oss", "gemini"])
    assert primary.family == "gpt-oss"

    fb = manager._fallback_skipping_open(primary, RuntimeError("boom"), "solver")
    assert fb is not None
    assert fb.family == "gemini"

    agent = BaseAgent(
        agent_id="agent_01",
        provider=primary.provider,
        model=primary.model,
        router=router,
        routing=primary,
        family=primary.family,
        allowed_families=["gpt-oss", "gemini"],
    )
    agent_fb = agent._fallback_decision(RuntimeError("boom"))
    assert agent_fb is not None
    assert agent_fb.family == "gemini"


async def test_debate_round_treats_non_exception_failed_output_as_failure() -> None:
    """Non-exception failed AgentOutput carries forward prev without CRITIQUE event."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, patch

    from src.agents.base_agent import FAILED_POSITION, AgentOutput
    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.debate import DebateManager
    from src.providers.mock_provider import MockProvider

    p_a = MockProvider(provider_name="pa")
    manager = AgentManager(SimpleNamespace(), "exec-debate-unusable")
    agent = manager._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        SimpleNamespace(
            provider=p_a,
            provider_name="pa",
            model="m-a",
            family="gemini",
            role="solver",
            reason="primary",
        ),
        agent_id="agent_01",
    )
    prev = AgentOutput(
        agent_id="agent_01",
        agent_type="solver",
        position="Round 1 valid answer",
        confidence=0.8,
        provider="pa",
        model="m-a",
        family="gemini",
        outcome="primary_success",
    )
    failed_return = AgentOutput(
        agent_id="agent_01",
        agent_type="solver",
        position=FAILED_POSITION,
        confidence=0.1,
        provider="pa",
        model="m-a",
        family="gemini",
        outcome="failed",
    )

    async def _return_failed(*args: Any, **kwargs: Any) -> AgentOutput:
        return failed_return

    agent.run = _return_failed  # type: ignore[method-assign]
    debate = DebateManager("exec-debate-unusable")
    publish = AsyncMock()
    with patch("src.orchestration.debate.workspace.publish", publish):
        updated = await debate.run_debate_round([agent], [prev], "Q?", round_number=2)
    assert len(updated) == 1
    assert updated[0] is prev
    assert updated[0].position == "Round 1 valid answer"
    assert updated[0].failed_round == 2
    publish.assert_not_awaited()

    with patch("src.orchestration.debate.workspace.publish", publish):
        sentinel = await debate.run_debate_round([agent], [], "Q?", round_number=2)
    assert len(sentinel) == 1
    assert sentinel[0].position == FAILED_POSITION
    assert sentinel[0].failed_round == 2
    assert sentinel[0].outcome == "failed"
    publish.assert_not_awaited()


def test_fallback_for_combines_allowed_forbid_and_exclude_across_wrappers(
    tmp_path: Any,
) -> None:
    """fallback_for applies allowed_families, forbid_families, and exclude_models
    together across ModelRouter, RecordingRouter, and _PinRouter."""
    from unittest.mock import patch

    from src.api.request_context import _filtered_router
    from src.providers.config import load_models_config
    from src.providers.quota import QuotaLimiter
    from src.providers.replay_provider import RecordingRouter
    from src.research.claim_verifier import _router_method_accepts_kwarg
    from tests.conftest import make_models_yaml

    catalog_path = make_models_yaml(tmp_path, _fam4())
    catalog = load_models_config(catalog_path)
    router, _ = _router(
        tmp_path, _fam4(), {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    first = router.route("solver")
    assert (first.provider_name, first.family) == ("pa", "gpt-oss")

    # _fam4 families: pa=gpt-oss, pb=qwen, pc=gemini, pd=mistral
    picked = router.fallback_for(
        first,
        RuntimeError("boom"),
        allowed_families=["qwen", "gemini", "mistral"],
        forbid_families=["qwen"],
        exclude_models=[("pc", "pc-flash")],
    )
    assert picked is not None
    assert (picked.provider_name, picked.family) == ("pd", "mistral")

    rec_router = RecordingRouter(router)
    rec_picked = rec_router.fallback_for(
        first,
        RuntimeError("boom"),
        allowed_families=["qwen", "gemini", "mistral"],
        forbid_families=["qwen"],
        exclude_models=[("pc", "pc-flash")],
    )
    assert rec_picked is not None
    assert (rec_picked.provider_name, rec_picked.family) == ("pd", "mistral")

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
    pin_picked = pin_router.fallback_for(
        first,
        RuntimeError("boom"),
        allowed_families=["qwen", "gemini", "mistral"],
        forbid_families=["qwen"],
        exclude_models=[("pc", "pc-flash")],
    )
    assert pin_picked is not None
    assert (pin_picked.provider_name, pin_picked.family) == ("pd", "mistral")

    assert _router_method_accepts_kwarg(router, "fallback_for", "allowed_families")
    assert _router_method_accepts_kwarg(rec_router, "fallback_for", "allowed_families")
    assert _router_method_accepts_kwarg(pin_router, "fallback_for", "allowed_families")


def test_fallback_walkers_forward_allowed_families_past_many_out_of_pin_models(
    tmp_path: Path,
) -> None:
    """With >8 out-of-pin models ahead, both walkers reach the in-pin backup in 1 call."""
    from src.agents.base_agent import BaseAgent

    providers = {
        "pa": [{"id": "pa-m", "family": "gpt-oss", "roles": ["solver"]}],
        "pb": [
            {"id": f"pb-m-{i}", "family": "qwen", "roles": ["solver"]}
            for i in range(10)
        ],
        "pc": [{"id": "pc-m", "family": "gemini", "roles": ["solver"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    primary = router.route("solver", allowed_families=["gpt-oss", "gemini"])
    assert (primary.provider_name, primary.model) == ("pa", "pa-m")

    orig_fallback = router.fallback_for
    calls = 0

    def _spy(
        decision: Any,
        error: Exception,
        allowed_families: list[str] | None = None,
        *,
        forbid_families: Any = None,
        exclude_models: Any = None,
    ) -> Any:
        nonlocal calls
        calls += 1
        return orig_fallback(
            decision,
            error,
            allowed_families=allowed_families,
            forbid_families=forbid_families,
            exclude_models=exclude_models,
        )

    router.fallback_for = _spy  # type: ignore[method-assign]

    manager = AgentManager(router, "exec-forward-allowed-mgr")
    manager._allowed_families = ["gpt-oss", "gemini"]
    fb = manager._fallback_skipping_open(primary, RuntimeError("boom"), "solver")
    assert fb is not None
    assert (fb.provider_name, fb.model, fb.family) == ("pc", "pc-m", "gemini")
    assert calls == 1

    calls = 0
    agent = BaseAgent(
        agent_id="agent_01",
        provider=primary.provider,
        model=primary.model,
        router=router,
        routing=primary,
        family=primary.family,
        allowed_families=["gpt-oss", "gemini"],
    )
    agent_fb = agent._fallback_decision(RuntimeError("boom"))
    assert agent_fb is not None
    assert (agent_fb.provider_name, agent_fb.model, agent_fb.family) == (
        "pc",
        "pc-m",
        "gemini",
    )
    assert calls == 1


def test_fallback_skipping_open_keeps_anchor_when_exclude_models_supported(
    tmp_path: Path,
) -> None:
    """Keeping `current` anchored lets fallback_for find sibling and cross-family backups."""
    # (a) Primary pa/pa-m (gpt-oss) fails; pb/pb-m1 (qwen) is open -> reaches pb/pb-m2 (qwen).
    providers_a = {
        "pa": [{"id": "pa-m", "family": "gpt-oss", "roles": ["solver"]}],
        "pb": [
            {"id": "pb-m1", "family": "qwen", "roles": ["solver"]},
            {"id": "pb-m2", "family": "qwen", "roles": ["solver"]},
        ],
    }
    dir_a = tmp_path / "a"
    dir_a.mkdir()
    router_a, _ = _router(dir_a, providers_a, {"pa": "k1", "pb": "k2"})
    primary_a = router_a.route("solver")
    assert (primary_a.provider_name, primary_a.model, primary_a.family) == (
        "pa",
        "pa-m",
        "gpt-oss",
    )
    manager_a = AgentManager(router_a, "exec-anchor-a")
    for _ in range(3):
        manager_a.breaker.record_failure("pb-m1", "solver")
    fb_a = manager_a._fallback_skipping_open(primary_a, RuntimeError("boom"), "solver")
    assert fb_a is not None
    assert (fb_a.provider_name, fb_a.model, fb_a.family) == ("pb", "pb-m2", "qwen")

    # (b) With same-family pc/pc-m (gpt-oss) present, still prefers different-family pb/pb-m2.
    providers_b = {
        "pa": [{"id": "pa-m", "family": "gpt-oss", "roles": ["solver"]}],
        "pb": [
            {"id": "pb-m1", "family": "qwen", "roles": ["solver"]},
            {"id": "pb-m2", "family": "qwen", "roles": ["solver"]},
        ],
        "pc": [{"id": "pc-m", "family": "gpt-oss", "roles": ["solver"]}],
    }
    dir_b = tmp_path / "b"
    dir_b.mkdir()
    router_b, _ = _router(dir_b, providers_b, {"pa": "k1", "pb": "k2", "pc": "k3"})
    primary_b = router_b.route("solver")
    assert (primary_b.provider_name, primary_b.model, primary_b.family) == (
        "pa",
        "pa-m",
        "gpt-oss",
    )
    manager_b = AgentManager(router_b, "exec-anchor-b")
    for _ in range(3):
        manager_b.breaker.record_failure("pb-m1", "solver")
    fb_b = manager_b._fallback_skipping_open(primary_b, RuntimeError("boom"), "solver")
    assert fb_b is not None
    assert (fb_b.provider_name, fb_b.model, fb_b.family) == ("pb", "pb-m2", "qwen")


def test_fallback_walkers_unwrap_recording_router_over_legacy_routers(
    tmp_path: Path,
) -> None:
    """RecordingRouter wrapping a legacy 2-arg or **kwargs router still advances `current`."""
    from types import SimpleNamespace

    from src.agents.base_agent import BaseAgent
    from src.providers.mock_provider import MockProvider
    from src.providers.replay_provider import RecordingRouter

    d_a = SimpleNamespace(
        provider=MockProvider(provider_name="pa"),
        provider_name="pa",
        model="m-a",
        family="gemini",
        role="solver",
        reason="primary",
    )
    d_b = SimpleNamespace(
        provider=MockProvider(provider_name="pb"),
        provider_name="pb",
        model="m-b",
        family="qwen",
        role="solver",
        reason="first-fb",
    )
    d_c = SimpleNamespace(
        provider=MockProvider(provider_name="pc"),
        provider_name="pc",
        model="m-c",
        family="llama",
        role="solver",
        reason="second-fb",
    )
    chain = {"m-a": d_b, "m-b": d_c}

    class _Legacy2ArgRouter:
        def fallback_for(self, decision: Any, error: Exception) -> Any:
            return chain.get(decision.model)

    class _LegacyKwargsRouter:
        def fallback_for(self, decision: Any, error: Exception, **_kwargs: Any) -> Any:
            return chain.get(decision.model)

    for label, inner in (
        ("2arg", _Legacy2ArgRouter()),
        ("kwargs", _LegacyKwargsRouter()),
    ):
        rec = RecordingRouter(inner, tmp_path / f"rec-{label}.json")

        # AgentManager: m-b has open circuit breaker -> must walk past m-b to m-c.
        manager = AgentManager(rec, f"exec-rec-{label}")
        for _ in range(3):
            manager.breaker.record_failure("m-b", "solver")
        picked = manager._fallback_skipping_open(d_a, RuntimeError("boom"), "solver")
        assert picked is not None
        assert (picked.provider_name, picked.model, picked.family) == (
            "pc",
            "m-c",
            "llama",
        )

        # BaseAgent: qwen is forbidden -> must walk past m-b to m-c.
        agent = BaseAgent(
            agent_id="agent_01",
            provider=d_a.provider,
            model=d_a.model,
            router=rec,
            routing=d_a,
            family=d_a.family,
            forbid_families={"qwen"},
        )
        agent_fb = agent._fallback_decision(RuntimeError("boom"))
        assert agent_fb is not None
        assert (agent_fb.provider_name, agent_fb.model, agent_fb.family) == (
            "pc",
            "m-c",
            "llama",
        )


def test_reroute_agent_refreshes_provenance_after_replacement_completes(
    tmp_path: Path,
) -> None:
    """Subsequent reroutes capture newer completed provenance from the outgoing agent."""
    providers = {
        "pa": [{"id": "pa-m", "family": "gemini", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-m", "family": "llama", "roles": ["solver", "critic"]}],
        "pc": [{"id": "pc-m", "family": "qwen", "roles": ["solver", "critic"]}],
        "pd": [{"id": "pd-m", "family": "mistral", "roles": ["solver", "critic"]}],
    }
    router, _ = _router(
        tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3", "pd": "k4"}
    )
    manager = AgentManager(router, "exec-reroute-refresh")
    first_dec = router.route("solver", prefer_provider="pa")
    agent_a = manager._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        first_dec,
        agent_id="agent_01",
    )
    agent_a.last_output_provenance = {
        "provider_name": "pa",
        "model": "pa-m",
        "family": "gemini",
        "outcome": "primary_success",
    }

    # First reroute: pa/pa-m -> pb/pb-m (records pa/pa-m as historical completed).
    assert manager.reroute_open_circuit(agent_a) == "pb/pb-m"
    agent_b = manager.agents["agent_01"]
    assert manager._produced_solver_families["agent_01"] == "gemini"
    assert manager._completed_output_provenance["agent_01"]["model"] == "pa-m"

    # Replacement pb/pb-m completes a valid output before a second reroute.
    agent_b.last_output_provenance = {
        "provider_name": "pb",
        "model": "pb-m",
        "family": "llama",
        "outcome": "primary_success",
    }
    for _ in range(3):
        manager.breaker.record_failure("pa-m", "solver")
    assert manager.reroute_open_circuit(agent_b) == "pc/pc-m"
    agent_c = manager.agents["agent_01"]
    assert manager._produced_solver_families["agent_01"] == "llama"
    assert manager._completed_output_provenance["agent_01"]["model"] == "pb-m"
    info = manager.get_agent_info()[0]
    assert info["model"] == "pb-m"
    assert info["assigned_model"] == "pc-m"
    assert info["provenance_source"] == "historical_completed"

    # Third reroute while pc/pc-m has never run keeps pb/pb-m intact.
    for _ in range(3):
        manager.breaker.record_failure("pb-m", "solver")
    assert manager.reroute_open_circuit(agent_c) == "pd/pd-m"
    assert manager._produced_solver_families["agent_01"] == "llama"
    assert manager._completed_output_provenance["agent_01"]["model"] == "pb-m"


async def test_run_one_outer_timeout_records_active_model_failure_without_double_counting(
    tmp_path: Path,
) -> None:
    """Outer asyncio.timeout expiry during retry_agent.run records failure on the active model."""
    import asyncio
    from types import SimpleNamespace

    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.circuit_breaker import cross_run_health
    from src.providers.errors import ProviderDown
    from src.providers.mock_provider import MockProvider

    class _HangingProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> Any:
            await asyncio.sleep(5.0)
            raise AssertionError("unreachable")

    class _FailingProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> Any:
            raise ProviderDown("pa", "pa down")

    class _DirectTimeoutProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> Any:
            raise TimeoutError("direct provider timeout")

    p_fail = _FailingProvider(provider_name="pa")
    p_hang = _HangingProvider(provider_name="pb")
    d_a = SimpleNamespace(
        provider=p_fail,
        provider_name="pa",
        model="m-fail-outer-to",
        family="gemini",
        role="solver",
        reason="primary",
    )
    d_b = SimpleNamespace(
        provider=p_hang,
        provider_name="pb",
        model="m-hang-outer-to",
        family="llama",
        role="solver",
        reason="fallback",
    )

    class _TwoStepRouter:
        def fallback_for(
            self,
            decision: Any,
            error: Exception,
            *,
            exclude_models: Any = None,
            **_kwargs: Any,
        ) -> Any:
            if decision.model == "m-fail-outer-to":
                return d_b
            return None

    cross_run_health().reset()
    try:
        manager = AgentManager(_TwoStepRouter(), "exec-outer-timeout")
        agent = manager._instantiate(
            {"agent_type": "solver", "role_description": "s"},
            d_a,
            agent_id="agent_01",
        )
        with pytest.raises(TimeoutError):
            await manager._run_one(agent, "Q?", timeout_s=0.05)

        assert manager._latest_attempt_outcome["agent_01"] == "failed"
        assert manager.breaker.failure_count("m-fail-outer-to", "solver") == 1
        assert manager.breaker.failure_count("m-hang-outer-to", "solver") == 1
        assert cross_run_health()._failures.get(("m-hang-outer-to", "solver"), 0) == 0

        # Inner TimeoutError (no fallback) must NOT be double-counted by _run_one.
        p_to = _DirectTimeoutProvider(provider_name="pc")
        d_c = SimpleNamespace(
            provider=p_to,
            provider_name="pc",
            model="m-direct-to",
            family="qwen",
            role="solver",
            reason="primary",
        )
        manager2 = AgentManager(
            SimpleNamespace(fallback_for=lambda *a, **k: None), "exec-inner-timeout"
        )
        agent2 = manager2._instantiate(
            {"agent_type": "solver", "role_description": "s"},
            d_c,
            agent_id="agent_02",
        )
        with pytest.raises(TimeoutError):
            await manager2._run_one(agent2, "Q?", timeout_s=5.0)
        assert manager2._latest_attempt_outcome["agent_02"] == "failed"
        assert manager2.breaker.failure_count("m-direct-to", "solver") == 1
        assert cross_run_health()._failures.get(("m-direct-to", "solver")) == 1
    finally:
        cross_run_health().reset()


async def test_run_one_outer_timeout_attributes_validation_fallback_model() -> None:
    """Timeout during BaseAgent validation fallback credits failure to fallback model C, not A."""
    import asyncio
    from types import SimpleNamespace

    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.circuit_breaker import cross_run_health
    from src.providers.base import ProviderResponse
    from src.providers.mock_provider import MockProvider

    class _InvalidJsonProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            return ProviderResponse(
                content="not valid json",
                model="m-primary-a",
                provider="pa",
                input_tokens=1,
                output_tokens=1,
                total_tokens=2,
            )

    class _HangingFallbackProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            await asyncio.sleep(5.0)
            raise AssertionError("unreachable")

    d_a = SimpleNamespace(
        provider=_InvalidJsonProvider(provider_name="pa"),
        provider_name="pa",
        model="m-primary-a",
        family="gemini",
        role="solver",
        reason="primary",
    )
    d_c = SimpleNamespace(
        provider=_HangingFallbackProvider(provider_name="pc"),
        provider_name="pc",
        model="m-fallback-c",
        family="llama",
        role="solver",
        reason="validation-fallback",
    )

    class _ValidationFallbackRouter:
        def fallback_for(
            self,
            decision: Any,
            error: Exception,
            *,
            exclude_models: Any = None,
            **_kwargs: Any,
        ) -> Any:
            if decision.model == "m-primary-a":
                return d_c
            return None

    cross_run_health().reset()
    try:
        manager = AgentManager(_ValidationFallbackRouter(), "exec-val-fb-timeout")
        agent = manager._instantiate(
            {"agent_type": "solver", "role_description": "s"},
            d_a,
            agent_id="agent_01",
        )
        with pytest.raises(TimeoutError):
            await manager._run_one(agent, "Q?", timeout_s=0.05)

        assert manager._latest_attempt_outcome["agent_01"] == "failed"
        assert manager.breaker.failure_count("m-fallback-c", "solver") == 1
        assert manager.breaker.failure_count("m-primary-a", "solver") == 0
        assert cross_run_health()._failures.get(("m-fallback-c", "solver"), 0) == 0
        assert cross_run_health()._failures.get(("m-primary-a", "solver"), 0) == 0
    finally:
        cross_run_health().reset()


async def test_run_with_retry_excludes_failed_validation_fallback_model() -> None:
    """When validation fallback C raises a retryable error, _run_with_retry skips C."""
    from types import SimpleNamespace

    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.circuit_breaker import cross_run_health
    from src.providers.base import ProviderResponse
    from src.providers.errors import RateLimited
    from src.providers.mock_provider import MockProvider

    class _InvalidJsonProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            return ProviderResponse(
                content="not valid json",
                model="m-primary-a",
                provider="pa",
                input_tokens=1,
                output_tokens=1,
                total_tokens=2,
            )

    class _RateLimitedFallbackProvider(MockProvider):
        def __init__(self, provider_name: str) -> None:
            super().__init__(provider_name=provider_name)
            self.calls = 0

        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            self.calls += 1
            raise RateLimited("pc", "rate limited")

    class _HealthyRetryProvider(MockProvider):
        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            return ProviderResponse(
                content=(
                    '{"position":"ok","reasoning_summary":"good","confidence":0.8,'
                    '"evidence":[],"supports":[],"disagrees_with":[],'
                    '"remaining_uncertainty":[]}'
                ),
                model="m-retry-d",
                provider="pd",
                input_tokens=1,
                output_tokens=1,
                total_tokens=2,
            )

    def _make_decisions() -> tuple[Any, Any, Any, _RateLimitedFallbackProvider]:
        p_c = _RateLimitedFallbackProvider(provider_name="pc")
        d_a = SimpleNamespace(
            provider=_InvalidJsonProvider(provider_name="pa"),
            provider_name="pa",
            model="m-primary-a",
            family="gemini",
            role="solver",
            reason="primary",
        )
        d_c = SimpleNamespace(
            provider=p_c,
            provider_name="pc",
            model="m-fallback-c",
            family="llama",
            role="solver",
            reason="validation-fallback",
        )
        d_d = SimpleNamespace(
            provider=_HealthyRetryProvider(provider_name="pd"),
            provider_name="pd",
            model="m-retry-d",
            family="qwen",
            role="solver",
            reason="retry-fallback",
        )
        return d_a, d_c, d_d, p_c

    class _ChainRouter:
        def __init__(self, candidates: list[Any]) -> None:
            self._candidates = candidates
            self.seen_excludes: list[set[tuple[str, str]]] = []

        def fallback_for(
            self,
            decision: Any,
            error: Exception,
            *,
            exclude_models: Any = None,
            **_kwargs: Any,
        ) -> Any:
            excluded = set(exclude_models or ())
            self.seen_excludes.append(excluded)
            for cand in self._candidates:
                if (cand.provider_name, cand.model) not in excluded:
                    return cand
            return None

    cross_run_health().reset()
    try:
        # Case 1: D is available -> C is excluded on retry and D succeeds.
        d_a, d_c, d_d, p_c = _make_decisions()
        router = _ChainRouter([d_c, d_d])
        manager = AgentManager(router, "exec-retry-skip-c")
        agent = manager._instantiate(
            {"agent_type": "solver", "role_description": "s"},
            d_a,
            agent_id="agent_01",
        )
        out = await manager._run_with_retry(agent, "Q?")
        assert out.model == "m-retry-d"
        assert out.outcome == "fallback_success"
        assert p_c.calls == 1
        assert ("pc", "m-fallback-c") in router.seen_excludes[-1]
        assert manager.breaker.failure_count("m-fallback-c", "solver") == 1
        assert manager.breaker.failure_count("m-primary-a", "solver") == 0

        # Case 2: Only A and C exist -> raises RateLimited without re-running C.
        d_a2, d_c2, _d_d2, p_c2 = _make_decisions()
        router2 = _ChainRouter([d_c2])
        manager2 = AgentManager(router2, "exec-retry-no-d")
        agent2 = manager2._instantiate(
            {"agent_type": "solver", "role_description": "s"},
            d_a2,
            agent_id="agent_01",
        )
        with pytest.raises(RateLimited):
            await manager2._run_with_retry(agent2, "Q?")
        assert p_c2.calls == 1
        assert manager2._latest_attempt_outcome["agent_01"] == "failed"
    finally:
        cross_run_health().reset()
