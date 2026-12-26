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


def _last_resort_catalog() -> dict[str, list[dict[str, Any]]]:
    """No model offers researcher, so routing it always hits the last resort."""
    return {
        "pa": [
            {"id": "pa-one", "family": "gpt-oss", "roles": list(SOLVER_ROLES)},
            {"id": "pa-two", "family": "qwen", "roles": list(SOLVER_ROLES)},
        ],
        "pb": [{"id": "pb-one", "family": "gemini", "roles": list(SOLVER_ROLES)}],
    }


@pytest.mark.parametrize(
    ("cooling", "expected"),
    [
        ([], ("pa", "pa-one")),
        ([("pa", "pa-one")], ("pa", "pa-two")),
        ([("pa", "pa-one"), ("pa", "pa-two")], ("pb", "pb-one")),
        (
            [("pa", "pa-one"), ("pa", "pa-two"), ("pb", "pb-one")],
            ("pa", "pa-one"),
        ),
    ],
    ids=["none-cooling", "first-model", "first-provider", "all-cooling"],
)
def test_last_resort_prefers_usable_model_and_never_raises_on_cooldown(
    tmp_path: Path, cooling: list[tuple[str, str]], expected: tuple[str, str]
) -> None:
    keys = {"pa": "k1", "pb": "k2"}
    router, limiter = _router(tmp_path, _last_resort_catalog(), keys)
    for provider_id, model_id in cooling:
        limiter.report_429(
            provider_id, fingerprint_key(keys[provider_id]), model_id, retry_after=60.0
        )

    decision = router.route("researcher")

    assert (decision.provider_name, decision.model) == expected
    assert decision.role == "researcher"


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

    # allowed_families alone must also reach the inner router: without it the
    # earlier qwen model would win.
    for wrapper in (router, rec_router, pin_router):
        only_allowed = wrapper.fallback_for(
            first, RuntimeError("boom"), allowed_families=["mistral"]
        )
        assert only_allowed is not None
        assert (only_allowed.provider_name, only_allowed.family) == ("pd", "mistral")

    assert _router_method_accepts_kwarg(router, "fallback_for", "allowed_families")
    assert _router_method_accepts_kwarg(rec_router, "fallback_for", "allowed_families")
    assert _router_method_accepts_kwarg(pin_router, "fallback_for", "allowed_families")


def test_route_team_preserves_three_families_with_researcher_and_critic_in_any_order(
    tmp_path: Path,
) -> None:
    """[solver, researcher, critic] and [solver, critic, researcher] keep 3 families."""
    providers = {
        "pa": [{"id": "pa-llama", "family": "llama", "roles": ["solver"]}],
        "pb": [{"id": "pb-qwen", "family": "qwen", "roles": ["researcher", "critic"]}],
        "pc": [{"id": "pc-gem", "family": "gemini", "roles": ["critic"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})

    for order in (
        ("solver", "researcher", "critic"),
        ("solver", "critic", "researcher"),
    ):
        routing = router.route_team(_team(*order))
        by_role = {d.role: d.family for d in routing.decisions}
        assert by_role == {"solver": "llama", "researcher": "qwen", "critic": "gemini"}
        assert routing.families == [
            {"solver": "llama", "researcher": "qwen", "critic": "gemini"}[r]
            for r in order
        ]
        assert routing.warnings == []


def test_route_team_researcher_avoids_reserved_critic_family_when_another_unused_family_exists(
    tmp_path: Path,
) -> None:
    """Researcher skips reserved critic family when an unreserved unused family exists."""
    providers = {
        "pa": [{"id": "pa-llama", "family": "llama", "roles": ["solver"]}],
        "pb": [{"id": "pb-gem", "family": "gemini", "roles": ["researcher", "critic"]}],
        "pc": [{"id": "pc-qwen", "family": "qwen", "roles": ["researcher"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})

    routing = router.route_team(_team("solver", "researcher", "critic"))
    by_role = {d.role: d.family for d in routing.decisions}
    assert by_role == {"solver": "llama", "researcher": "qwen", "critic": "gemini"}
    assert routing.families == ["llama", "qwen", "gemini"]


# ── Sole-source families across roles ───────────────────────────────

ALL_CORE = ("solver", "critic", "researcher")


def test_solver_leaves_researcher_its_only_family(tmp_path: Path) -> None:
    """Catalog-first solver pick must not take the only researcher family."""
    providers = {
        "pa": [{"id": "pa-m", "family": "mistral", "roles": list(ALL_CORE)}],
        "pb": [{"id": "pb-m", "family": "qwen", "roles": ["critic"]}],
        "pc": [{"id": "pc-m", "family": "gemini", "roles": ["solver"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    for order in (
        ("solver", "researcher", "critic"),
        ("critic", "researcher", "solver"),
    ):
        routing = router.route_team(_team(*order))
        assert {d.role: d.family for d in routing.decisions} == {
            "solver": "gemini",
            "researcher": "mistral",
            "critic": "qwen",
        }


def test_critic_reservation_leaves_researcher_its_only_family(tmp_path: Path) -> None:
    """The reserved critic family is not the researcher's only option."""
    providers = {
        "pa": [{"id": "pa-m", "family": "mistral", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-m", "family": "qwen", "roles": ["solver"]}],
        "pc": [{"id": "pc-m", "family": "llama", "roles": list(ALL_CORE)}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "critic", "researcher"))
    assert {d.role: d.family for d in routing.decisions} == {
        "solver": "qwen",
        "critic": "mistral",
        "researcher": "llama",
    }


def test_solver_leaves_scarce_families_shared_by_later_roles(tmp_path: Path) -> None:
    """Two later roles compete for the same two families, so both are needed."""
    providers = {
        "pa": [{"id": "pa-m", "family": "llama", "roles": ["solver", "critic"]}],
        "pb": [{"id": "pb-m", "family": "gemini", "roles": ["solver"]}],
        "pc": [
            {"id": f"pc-{family}", "family": family, "roles": roles}
            for family, roles in (
                ("qwen", ["researcher", "synthesizer"]),
                ("llama", ["researcher", "synthesizer"]),
            )
        ],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "researcher", "synthesizer"))
    assert routing.decisions[0].family == "gemini"
    assert len(routing.families) == 3


def test_widest_spread_matches_later_agents_jointly() -> None:
    """Both orientations, so set order cannot hide a first-come assignment."""
    spread = ModelRouter._widest_spread
    assert spread({"x", "a"}, set(), [{"a", "b"}, {"b"}]) == {"x"}
    assert spread({"x", "b"}, set(), [{"a", "b"}, {"a"}]) == {"x"}


# ── Thin quota and family spread ─────────────────────────────────────

THIN_LIMITS = {"rpm": 60, "rpd": 1, "tpm": 10000}


def test_critic_is_not_sent_to_a_thin_provider_without_need(tmp_path: Path) -> None:
    """Holding back llama gains no family, and its only critic model is thin."""
    providers = {
        "pa": [{"id": "pa-m", "family": "llama", "roles": ["solver", "researcher"]}],
        "pb": [{"id": "pb-m", "family": "qwen", "roles": ["solver", "critic"]}],
        "pc": [
            {
                "id": "pc-m",
                "family": "llama",
                "roles": ["solver", "critic"],
                "limits": THIN_LIMITS,
            }
        ],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "critic"))
    assert [(d.provider_name, d.family) for d in routing.decisions] == [
        ("pa", "llama"),
        ("pb", "qwen"),
    ]


@pytest.mark.parametrize(
    "providers",
    [
        # qwen is affordable for solvers only; its critic model is thin, so
        # reserving qwen for the critic would waste the family.
        {
            "pa": [("qwen", ["solver"])],
            "pb": [("gemini", list(ALL_CORE))],
            "pc": [("llama", ["solver", "critic"])],
            "pd-thin": [("qwen", ["critic", "researcher"])],
        },
        # A thin critic family must not be held back from the solver either.
        {
            "pa": [("llama", list(ALL_CORE))],
            "pb": [("qwen", ["solver"])],
            "pc-thin": [("gemini", ["solver", "critic"])],
            "pd": [("mistral", list(ALL_CORE))],
        },
        # The researcher's only affordable family is qwen, although a thin
        # gpt-oss researcher exists, so the solver must leave qwen free.
        {
            "pa-thin": [("gpt-oss", ["researcher"])],
            "pb": [("qwen", list(ALL_CORE))],
            "pc": [("gpt-oss", ["solver", "critic"]), ("gemini", ["solver", "critic"])],
        },
        # Solvers can take the only affordable critic family, so the critic
        # still reaches the thin one.
        {
            "pa": [
                ("gpt-oss", ["solver", "critic"]),
                ("qwen", ["solver", "researcher"]),
            ],
            "pb-thin": [("gemini", list(ALL_CORE))],
        },
        # The reserved thin critic family (qwen) is never drawn, so the
        # researcher must be free to use it.
        {
            "pa": [("gemini", ["solver"]), ("llama", ["solver"])],
            "pb": [("gpt-oss", list(ALL_CORE)), ("qwen", ["solver", "researcher"])],
            "pc-thin": [("qwen", ["critic"])],
        },
    ],
)
def test_thin_quota_provider_does_not_reduce_family_spread(
    tmp_path: Path, providers: dict[str, list[tuple[str, list[str]]]]
) -> None:
    """A nearly spent provider must not cost an unpinned team a family."""
    catalog = {
        pid: [
            {
                "id": f"{pid}-{family}",
                "family": family,
                "roles": roles,
                **({"limits": THIN_LIMITS} if pid.endswith("-thin") else {}),
            }
            for family, roles in models
        ]
        for pid, models in providers.items()
    }
    router, _ = _router(tmp_path, catalog, {pid: f"k-{pid}" for pid in catalog})
    for order in (
        ("solver", "researcher", "critic"),
        ("solver", "critic", "researcher"),
    ):
        routing = router.route_team(_team(*order))
        assert len(routing.families) == 3, routing.families


def test_unused_thin_critic_reservation_does_not_reduce_larger_team(
    tmp_path: Path,
) -> None:
    """Holding back a thin critic family must not cost a 5-agent team a family."""
    providers = {
        "pa": [
            {"id": "pa-qwen", "family": "qwen", "roles": ["solver"]},
            {"id": "pa-oss", "family": "gpt-oss", "roles": ["solver", "critic"]},
            {"id": "pa-mis", "family": "mistral", "roles": list(ALL_CORE)},
        ],
        "pb": [
            {"id": "pb-llama", "family": "llama", "roles": ["solver", "researcher"]}
        ],
        "pc": [
            {
                "id": "pc-qwen",
                "family": "qwen",
                "roles": ["solver", "critic"],
                "limits": THIN_LIMITS,
            }
        ],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(
        _team("solver", "solver", "critic", "critic", "researcher")
    )
    assert len(routing.families) == 4, routing.families


def test_researcher_may_use_reserved_family_the_critic_cannot_reach(
    tmp_path: Path,
) -> None:
    """A reserved family served to the critic only by a thin provider is free."""
    providers = {
        "pa": [
            {
                "id": "pa-mis",
                "family": "mistral",
                "roles": ["critic"],
                "limits": THIN_LIMITS,
            }
        ],
        "pb": [
            {"id": "pb-qwen", "family": "qwen", "roles": ["critic", "researcher"]},
            {"id": "pb-mis", "family": "mistral", "roles": ["researcher"]},
        ],
        "pc": [{"id": "pc-oss", "family": "gpt-oss", "roles": ["solver"]}],
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    routing = router.route_team(_team("solver", "solver", "critic", "researcher"))
    assert [d.family for d in routing.decisions] == [
        "gpt-oss",
        "gpt-oss",
        "qwen",
        "mistral",
    ]


def test_fail_open_warning_is_logged_once_per_routed_agent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Look-ahead checks route nothing, so they must not repeat the warning."""
    import src.providers.router as router_mod

    providers = {
        provider: [
            {
                "id": f"{provider}-m",
                "family": family,
                "roles": ["solver", "critic", "researcher"],
                "limits": THIN_LIMITS,
            }
        ]
        for provider, family in (("pa", "gpt-oss"), ("pb", "qwen"), ("pc", "gemini"))
    }
    router, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2", "pc": "k3"})
    messages: list[str] = []
    monkeypatch.setattr(router_mod.logger, "warning", messages.append)
    router.route_team(_team("solver", "solver", "researcher", "critic"))
    fail_open = [m.split("afford ")[1].split()[0] for m in messages if "afford" in m]
    assert fail_open == ["solver", "solver", "researcher", "critic"]
