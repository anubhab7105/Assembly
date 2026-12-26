"""Offline tests for bench/run_assembly.py --pin-team helpers (no network)."""

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from bench import run_assembly
from bench.bench_common import BenchResult
from bench.run_assembly import (
    PIN_MAX_WAIT_CAP_SECONDS,
    PIN_REQUIRED_ROLES,
    _answered_families,
    _check_pin_wait,
    _cooling_providers,
    _has_quota_signal,
    _pin_role_coverage,
    _pin_wait_line,
    _quota_wait_seconds,
    _routed_families,
    parse_args,
    validate_pins,
)
from src.orchestration.orchestrator import ExecutionResult, Orchestrator
from src.providers.mock_provider import MockProvider
from tests.conftest import MockAssignment, MockRouter


def test_parse_args_pin_team_defaults() -> None:
    args = parse_args([])
    assert args.pin_team is False
    assert args.pin_families is None


def test_parse_args_pin_team_flags() -> None:
    args = parse_args(["--pin-team", "--pin-families", "gemini,qwen", "--tier", "5"])
    assert args.pin_team is True
    assert args.pin_families == "gemini,qwen"


def test_answered_families_prefers_successful_calls() -> None:
    result = SimpleNamespace(
        call_log=[
            {"family": "gemini", "total_tokens": 100},
            {"family": "nemotron", "total_tokens": 200},
            {"family": "gpt-oss", "total_tokens": 0},
            {"family": "unknown", "total_tokens": 50},
            {"family": "", "total_tokens": 10},
        ],
        routing=[{"family": "gemini"}, {"family": "gpt-oss"}],
    )
    assert _answered_families(result) == ["gemini", "nemotron"]
    assert _routed_families(result) == ["gemini", "gpt-oss"]


def test_answered_families_falls_back_to_routing() -> None:
    result = SimpleNamespace(call_log=[], routing=[{"family": "qwen"}])
    assert _answered_families(result) == ["qwen"]


def test_answered_families_follow_ok_flag() -> None:
    """ok decides; tokens only count for legacy entries without the flag."""
    result = SimpleNamespace(
        call_log=[
            {"family": "qwen", "total_tokens": 120, "ok": False},
            {"family": "gemini", "total_tokens": 0, "ok": True},
            {"family": "llama", "total_tokens": 80},
            {"family": "gpt-oss", "total_tokens": 0},
        ],
        routing=[],
    )
    assert _answered_families(result) == ["gemini", "llama"]


def _role_family_orchestrator(
    providers: list[MockProvider], monkeypatch: pytest.MonkeyPatch
) -> Orchestrator:
    """Real Orchestrator whose mock router gives every role its own family."""
    router = MockRouter(providers)
    base_route = router.route

    def _route(agent_type: str, *args: Any, **kwargs: Any) -> MockAssignment:
        decision = base_route(agent_type, *args, **kwargs)
        decision.family = f"{agent_type}-family"
        return decision

    monkeypatch.setattr(router, "route", _route)
    orchestrator = Orchestrator()
    orchestrator.router = router  # type: ignore[assignment]
    return orchestrator


@pytest.mark.parametrize(
    ("synthesis_fault", "tokens", "expected"),
    [
        # Providers may omit usage: a successful call still counts.
        (None, 0, ["planner-family", "solver-family", "synthesizer-family"]),
        (None, 10, ["planner-family", "solver-family", "synthesizer-family"]),
        # A failed synthesis never counts, with (malformed) or without tokens.
        ("timeout", 10, ["planner-family", "solver-family"]),
        ("malformed", 10, ["planner-family", "solver-family"]),
    ],
)
async def test_answered_families_from_real_run(
    monkeypatch: pytest.MonkeyPatch,
    synthesis_fault: str | None,
    tokens: int,
    expected: list[str],
) -> None:
    faults = {"critic": "timeout"}
    if synthesis_fault:
        faults["synthesize"] = synthesis_fault
    provider = MockProvider(
        input_tokens=tokens, output_tokens=tokens, always_fail=faults
    )
    result = await _role_family_orchestrator([provider], monkeypatch).execute(
        execution_id="test-bench-answered",
        question="What is the mock answer?",
        time_budget_minutes=3,
    )

    assert result.status == "completed"
    solve = {e["role"]: e for e in result.call_log if e["stage"] == "solve"}
    assert solve["solver"]["ok"] is True
    assert solve["solver"]["total_tokens"] == 2 * tokens
    assert solve["critic"]["ok"] is False
    synthesis = [e for e in result.call_log if e["stage"] == "synthesis"]
    assert [e["family"] for e in synthesis] == ["synthesizer-family"]
    assert synthesis[0]["ok"] is (synthesis_fault is None)
    assert (synthesis[0]["total_tokens"] > 0) is (
        tokens > 0 and synthesis_fault != "timeout"
    )
    assert _answered_families(result) == expected


async def test_answered_families_empty_when_every_real_call_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The failed planner falls back to the zero-call heuristic (not logged).
    provider = MockProvider(
        always_fail={"plan": "timeout", "solver": "timeout", "critic": "timeout"}
    )
    result = await _role_family_orchestrator([provider], monkeypatch).execute(
        execution_id="test-bench-all-failed",
        question="What is the mock answer?",
        time_budget_minutes=3,
    )

    assert result.status == "failed_partial"
    assert result.call_log
    assert all(e["ok"] is False for e in result.call_log)
    # Routing still lists the assigned families; none of them answered.
    assert _routed_families(result) == ["critic-family", "solver-family"]
    assert _answered_families(result) == []


async def test_run_all_saves_no_answering_family_when_every_call_failed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """grade.py reads method["families"] as the families that answered."""
    provider = MockProvider(
        always_fail={"plan": "timeout", "solver": "timeout", "critic": "timeout"}
    )
    orchestrator = _role_family_orchestrator([provider], monkeypatch)
    monkeypatch.setattr(run_assembly, "Orchestrator", lambda: orchestrator)
    args = parse_args(["--tier", "3", "--limit", "1", "--results-dir", str(tmp_path)])
    args.verified_only = False

    (record,) = await run_assembly.run_all(args, "failed-only")

    assert record.method["routed_families"] == ["critic-family", "solver-family"]
    assert record.method["answered_families"] == []
    assert record.method["families"] == []


def _run_result(ok_by_family: dict[str, bool], *warnings: str) -> ExecutionResult:
    """Run result where each routed family made one call with the given outcome."""
    return ExecutionResult(
        answer="42" if any(ok_by_family.values()) else "",
        sources=[],
        consensus_score=0.0,
        problem_type="general",
        complexity="medium",
        agent_count=len(ok_by_family),
        debate_rounds=0,
        total_tokens=0,
        routing=[{"family": f, "provider_name": "mock"} for f in ok_by_family],
        call_log=[{"family": f, "ok": ok} for f, ok in ok_by_family.items()],
        warnings=list(warnings),
    )


async def _run_scripted(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    outcomes: list[ExecutionResult | Exception],
    *flags: str,
) -> tuple[list[BenchResult], list[list[str] | None], list[float]]:
    """run_all over scripted outcomes → (records, pins per execute, sleeps)."""
    pins: list[list[str] | None] = []
    sleeps: list[float] = []
    script = iter(outcomes)

    async def _execute(**kwargs: Any) -> ExecutionResult:
        pins.append(kwargs["allowed_families"])
        outcome = next(script)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    async def _sleep(seconds: float) -> None:
        sleeps.append(seconds)

    router = _stub_router(_full_coverage())
    stub = SimpleNamespace(router=router, execute=_execute)
    monkeypatch.setattr(run_assembly, "Orchestrator", lambda: stub)
    monkeypatch.setattr(run_assembly.asyncio, "sleep", _sleep)
    args = parse_args(["--results-dir", str(tmp_path), *flags])
    args.verified_only = False
    args.sleep_between_seconds = 0
    return await run_assembly.run_all(args, "scripted"), pins, sleeps


@pytest.mark.parametrize(
    "first",
    [
        _run_result({"gemini": False, "qwen": False}, "quota exhausted"),
        RuntimeError("provider outage"),
    ],
    ids=["every-call-failed", "execute-raised"],
)
async def test_auto_pins_wait_for_an_answering_family(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    first: ExecutionResult | Exception,
) -> None:
    """Assigned families that never answered must not become the pins."""
    answered = _run_result({"gemini": False, "qwen": True})
    records, pins, sleeps = await _run_scripted(
        monkeypatch,
        tmp_path,
        [first, answered, answered],
        "--pin-team",
        "--limit",
        "3",
    )

    assert pins == [None, None, ["qwen"]]
    assert "pinned_families" not in records[0].method
    assert [r.method["pinned_families"] for r in records[1:]] == [["qwen"], ["qwen"]]
    assert sleeps == []


@pytest.mark.parametrize(
    ("ok_by_family", "expected"),
    [
        (
            {"gemini": False, "gpt-oss": False},
            "pinned families ['gemini', 'gpt-oss'] did not answer (quota)",
        ),
        (
            {"gemini": True, "gpt-oss": False},
            "pinned families ['gpt-oss'] did not answer (quota)",
        ),
        (
            {"gemini": True, "llama": True},
            "answering families ['gemini', 'llama'] fall outside pins "
            "['gemini', 'gpt-oss']",
        ),
    ],
)
@pytest.mark.parametrize(
    ("flags", "retries", "limit_text"),
    [
        (("--pin-max-retries", "1"), 1, "max retries (1) hit"),
        (("--pin-max-wait-seconds", "30"), 0, "quota reset needs 60s"),
    ],
    ids=["max-retries", "max-wait"],
)
async def test_pin_violation_names_the_actual_cause(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    ok_by_family: dict[str, bool],
    expected: str,
    flags: tuple[str, ...],
    retries: int,
    limit_text: str,
) -> None:
    """A silent pinned family is not reported as an answer outside the pins."""
    outcome = _run_result(ok_by_family, "quota exhausted")
    (record,), _, sleeps = await _run_scripted(
        monkeypatch,
        tmp_path,
        [outcome] * (retries + 1),
        "--pin-families",
        "gemini,gpt-oss",
        "--limit",
        "1",
        *flags,
    )

    assert sleeps == [60.0] * retries
    assert record.method["pin_retries"] == retries
    assert record.errors[-1]["type"] == "PinViolation"
    assert record.errors[-1]["message"].startswith(expected)
    assert limit_text in record.errors[-1]["message"]
    assert capsys.readouterr().out.count(f"(attempt 1): {expected}") == retries


async def test_answered_families_skip_real_failed_call_that_used_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A rejected claim check spends tokens but is logged with ok=False."""
    source = {
        "title": "Doc",
        "url": "https://good.test/doc",
        "snippet": "Water boils at 100C.",
    }

    async def _search(router: Any, *_: Any, **__: Any) -> list[dict[str, str]]:
        router._last_used = ["mock"]
        return [dict(source)]

    async def _crawl(results: list[dict[str, str]], **_: Any) -> list[dict[str, str]]:
        return list(results)

    monkeypatch.setattr("src.research.router.SearchRouter.search", _search)
    monkeypatch.setattr("src.orchestration.orchestrator.crawl_search_results", _crawl)
    reply = {
        "position": "Water boils at 100C [1].",
        "confidence": 0.9,
        "sources": [source],
        "evidence": [{"claim": "Water boils at 100C.", "source_id": "[1]"}],
    }
    plan = {
        "problem_type": "general",
        "complexity": "medium",
        "needs_research": True,
        "team": [
            {"agent_type": "solver", "role_description": "S"},
            {"agent_type": "researcher", "role_description": "R"},
        ],
        "reasoning": "x",
    }
    provider = MockProvider(
        scripts={
            "plan": plan,
            "solver": reply,
            "researcher": reply,
            "synthesize": reply,
        },
        always_fail={"critic": "timeout", "verify_claims": "malformed"},
        input_tokens=10,
        output_tokens=10,
    )
    result = await _role_family_orchestrator([provider], monkeypatch).execute(
        execution_id="test-bench-failed-with-tokens",
        question="At what temperature does water boil?",
        time_budget_minutes=3,
    )

    # The claim check runs on the critic's model, which never answered.
    critic_calls = [e for e in result.call_log if e["family"] == "critic-family"]
    assert any(e["total_tokens"] > 0 for e in critic_calls)
    assert all(e["ok"] is False for e in critic_calls)
    assert "solver-family" in _answered_families(result)
    assert "critic-family" not in _answered_families(result)


def test_has_quota_signal() -> None:
    assert _has_quota_signal([{"type": "RateLimited", "message": "x"}]) is True
    assert _has_quota_signal([{"type": "Warning", "message": "quota spent"}]) is True
    assert _has_quota_signal([{"type": "Warning", "message": "all good"}]) is False
    assert _has_quota_signal([]) is False


def test_quota_wait_seconds() -> None:
    router = SimpleNamespace(
        quota_snapshot=lambda: [
            {"provider": "a", "cooldown_seconds": 12.0},
            {"provider": "b", "cooldown_seconds": 0.0},
        ]
    )
    assert _quota_wait_seconds(router) == 12.0
    assert _quota_wait_seconds(SimpleNamespace()) == 0.0


def test_pin_wait_cap_accepts_up_to_24h() -> None:
    assert _check_pin_wait(1.0) == 1.0
    assert _check_pin_wait(86400.0) == 86400.0
    assert PIN_MAX_WAIT_CAP_SECONDS == 86400.0
    with pytest.raises(SystemExit):
        _check_pin_wait(0.0)
    with pytest.raises(SystemExit):
        _check_pin_wait(-5.0)
    with pytest.raises(SystemExit):
        _check_pin_wait(86400.0 + 1)


def test_cooling_providers_names_who_is_cooling() -> None:
    router = SimpleNamespace(
        quota_snapshot=lambda: [
            {"provider": "groq", "cooldown_seconds": 90.0},
            {"provider": "gemini", "cooldown_seconds": 0.0},
        ]
    )
    assert _cooling_providers(router) == ["groq"]
    assert _cooling_providers(SimpleNamespace()) == []


def test_pin_wait_line_names_provider_and_time() -> None:
    line = _pin_wait_line(["groq"], 90.0)
    assert line.startswith("waiting for groq quota until ")
    multi = _pin_wait_line(["groq", "openrouter"], 60.0)
    assert multi.startswith("waiting for groq, openrouter quota until ")
    assert "T" in line  # ISO-8601 timestamp trails the provider names


# ── Pin validation + enforcement threading ──────────────────────────


def _stub_router(coverage: dict) -> SimpleNamespace:
    """Router double exposing config catalog + live providers (no network)."""

    def _model(family: str, roles: list) -> SimpleNamespace:
        return SimpleNamespace(id=f"{family}-m", family=family, roles=list(roles))

    providers = {}
    for pid, fams in coverage.items():
        providers[pid] = SimpleNamespace(
            models=[_model(fam, roles) for fam, roles in fams]
        )
    return SimpleNamespace(
        get_available_providers=lambda: sorted(providers),
        config=SimpleNamespace(providers=providers),
    )


def _full_coverage() -> dict:
    return {
        "pa": [("gpt-oss", ["solver", "critic", "planner", "synthesizer"])],
        "pb": [("qwen", ["solver", "researcher"])],
        "pc": [("nemotron", ["solver", "critic", "synthesizer"])],
    }


def test_validate_pins_accepts_feasible_set(capsys) -> None:
    validate_pins(_stub_router(_full_coverage()), ["gpt-oss", "qwen", "nemotron"])
    assert "Pins feasible" in capsys.readouterr().out


def test_validate_pins_aborts_on_critic_gap() -> None:
    coverage = {
        "pa": [("gpt-oss", ["solver", "planner", "synthesizer"])],
        "pb": [("qwen", ["solver", "researcher"])],
    }
    with pytest.raises(SystemExit, match="critic"):
        validate_pins(_stub_router(coverage), ["gpt-oss", "qwen"])


def test_validate_pins_warns_only_on_researcher_gap(capsys) -> None:
    coverage = {
        "pa": [("gpt-oss", ["solver", "critic", "planner", "synthesizer"])],
    }
    # No researcher anywhere live: warning, not abort.
    validate_pins(_stub_router(coverage), ["gpt-oss"])
    assert "researcher" in capsys.readouterr().out


def test_pin_role_coverage_reads_live_only() -> None:
    router = _stub_router(_full_coverage())
    coverage = _pin_role_coverage(router)
    assert coverage["critic"] == ["gpt-oss", "nemotron"]
    assert coverage["researcher"] == ["qwen"]
    # A configured-but-keyless provider is not live and stays out.
    live_snapshot = router.get_available_providers()
    router.config.providers["pz"] = SimpleNamespace(
        models=[SimpleNamespace(id="z", family="zzz", roles=list(PIN_REQUIRED_ROLES))]
    )
    router.get_available_providers = lambda: live_snapshot
    assert "zzz" not in _pin_role_coverage(router).get("solver", [])


async def test_manager_fallback_skips_outside_pins() -> None:
    """Retry walks past a disallowed fallback to the pinned healthy model."""
    from src.orchestration.agent_manager import AgentManager
    from src.providers.mock_provider import MockProvider
    from tests.test_circuit_breaker import _StubDecision

    good = SimpleNamespace(provider_name="mock-b")
    chain = [
        _StubDecision(good, "mock-model", "mock-b", "outer-fam"),
        _StubDecision(good, "mock-model-b", "mock-b", "pinned-fam"),
    ]

    class _WalkRouter:
        def fallback_for(self, decision, error):
            for candidate in chain:
                if (candidate.provider_name, candidate.model) != (
                    decision.provider_name,
                    decision.model,
                ):
                    return candidate
            return None

    flaky = MockProvider(provider_name="mock-a")
    manager = AgentManager(_WalkRouter(), "exec-pin-fallback")
    manager._allowed_families = ["pinned-fam"]
    start = _StubDecision(flaky, "mock-model", "mock-a", "pinned-fam")
    picked = manager._fallback_skipping_open(start, RuntimeError("429"), "solver")
    assert picked is not None
    assert picked.family == "pinned-fam"


async def test_orchestrator_execute_honors_pins(orchestrator) -> None:
    """Pinned run stays inside pins; impossible pins raise loud."""
    from src.providers.router import PinViolationError

    result = await orchestrator.execute(
        execution_id="test-exec-pinned-ok",
        question="What is the mock answer?",
        time_budget_minutes=3,
        allowed_families=["mock"],
    )
    assert result.status == "completed"
    fams = {
        entry.get("family", "")
        for entry in (result.call_log or [])
        if entry.get("total_tokens", 0) > 0
    }
    assert fams <= {"mock"}

    with pytest.raises(PinViolationError):
        await orchestrator.execute(
            execution_id="test-exec-pinned-nope",
            question="What is the mock answer?",
            time_budget_minutes=3,
            allowed_families=["no-such-family"],
        )


async def test_planner_pin_gap_falls_back_without_call() -> None:
    """Planner pins without a planner model → zero-call heuristic plan."""
    from src.orchestration.planner import Planner
    from tests.conftest import MockProvider, MockRouter

    router = MockRouter([MockProvider(provider_name="mock-a")])
    planner = Planner(router)
    plan = await planner.plan("What is the mock answer?", 3, allowed_families=["zzz"])
    assert plan.fallback_used is True


# ── Pin prevention: no out-of-pin model is ever CALLED ───────────────


class _PinWalkRouter:
    """Routes solver/planner/synthesizer to mock-out; fallback walks
    mock-out → mock-outer (family "outer") → mock-in (family "mock")."""

    def __init__(self, out, outer, inn):
        self._providers = {"mock-out": out, "mock-outer": outer, "mock-in": inn}
        self._chain = [
            SimpleNamespace(
                provider=outer, model="m", provider_name="mock-outer", family="outer"
            ),
            SimpleNamespace(
                provider=inn, model="m", provider_name="mock-in", family="mock"
            ),
        ]

    def _decision(self, name):
        provider = self._providers[name]
        family = "mock" if name == "mock-in" else "outer"
        return SimpleNamespace(
            provider=provider,
            model="m",
            provider_name=name,
            family=family,
            role="solver",
            reason="pin-walk",
        )

    def route(self, agent_type="solver", *args, **kwargs):
        return self._decision("mock-out")

    def route_for_planning(self, *args, **kwargs):
        return self._decision("mock-out")

    def route_team(self, team, *args, **kwargs):
        from tests.conftest import MockTeamRouting

        return MockTeamRouting(
            decisions=[self._decision("mock-out") for _ in team],
            families=["outer"],
        )

    def fallback_for(self, decision, error):
        for candidate in self._chain:
            if (candidate.provider_name, candidate.model) != (
                decision.provider_name,
                decision.model,
            ):
                return candidate
        return None

    def get_available_providers(self):
        return list(self._providers)


async def test_agent_validation_retry_never_calls_outside_pins() -> None:
    """Solver malformed twice → agent-level walk skips outer, lands mock-in."""
    from src.agents.solver import SolverAgent
    from src.providers.mock_provider import MockProvider

    out = MockProvider(provider_name="mock-out", always_fail={"solver": "malformed"})
    outer = MockProvider(
        provider_name="mock-outer", always_fail={"solver": "malformed"}
    )
    inn = MockProvider(provider_name="mock-in")
    router = _PinWalkRouter(out, outer, inn)
    agent = SolverAgent(
        agent_id="agent_01",
        provider=out,
        model="m",
        router=router,
        routing=SimpleNamespace(
            provider=out, model="m", provider_name="mock-out", family="outer"
        ),
        family="outer",
        allowed_families=["mock"],
    )
    output = await agent.run("What is the mock answer?")
    assert "42" in output.position
    assert outer.calls == [], "outside-pin fallback must never be called"
    assert len(inn.calls) >= 1
    assert output.family == "mock"


async def test_synthesizer_retry_refuses_outside_pins() -> None:
    """Synthesizer transport failure with only-outside fallback → raise."""
    from src.agents.synthesizer import SynthesizerAgent
    from src.providers.mock_provider import MockProvider, MockRateLimitError

    down = MockProvider(provider_name="mock-out")
    inn = MockProvider(provider_name="mock-in")

    async def _always_429(*args, **kwargs):
        raise MockRateLimitError("Mock 429")

    down.generate = _always_429  # type: ignore[method-assign]

    class _OutsideOnlyRouter:
        def fallback_for(self, decision, error):
            return SimpleNamespace(
                provider=inn, model="m", provider_name="mock-in", family="outer"
            )

    agent = SynthesizerAgent(
        agent_id="agent_09",
        provider=down,
        model="m",
        router=_OutsideOnlyRouter(),
        routing=SimpleNamespace(
            provider=down, model="m", provider_name="mock-out", family="mock"
        ),
        family="mock",
        allowed_families=["mock"],
    )
    with pytest.raises(MockRateLimitError):
        await agent.synthesize(
            question="Q?",
            agent_outputs=[],
            consensus_score=0.5,
            debate_rounds=0,
        )
    assert inn.calls == [], "outside-pin fallback must never be called"


async def test_planner_retry_reuses_pinned_model() -> None:
    """Planner invalid-once → outside fallback refused → same-model retry."""
    from src.orchestration.planner import Planner
    from src.providers.mock_provider import MockProvider

    primary = MockProvider(provider_name="mock-a", fail_next={"plan": "malformed"})
    fallback_provider = MockProvider(provider_name="mock-b")

    class _PlannerPinRouter:
        def route_for_planning(self, *args, **kwargs):
            from tests.conftest import MockAssignment

            return MockAssignment(
                provider=primary,
                model="m",
                provider_name="mock-a",
                role="planner",
                family="mock",
            )

        def fallback_for(self, decision, error):
            from tests.conftest import MockAssignment

            return MockAssignment(
                provider=fallback_provider,
                model="m",
                provider_name="mock-b",
                role="planner",
                family="outer",
            )

    planner = Planner(_PlannerPinRouter())
    plan = await planner.plan("What is the mock answer?", 3, allowed_families=["mock"])
    assert plan.fallback_used is False
    assert fallback_provider.calls == [], "outside-pin planner fallback unused"
    assert len(primary.calls) == 2, "same pinned model retried once"


async def test_manager_retry_agent_carries_pins() -> None:
    """Transport retry rebuild keeps pins for the agent-level fallback."""
    from src.orchestration.agent_manager import AgentManager
    from src.providers.mock_provider import MockProvider

    flaky = MockProvider(provider_name="mock-a", always_fail={"solver": "rate_limit"})
    healthy = MockProvider(provider_name="mock-b")
    router = _PinWalkRouter(flaky, healthy, healthy)
    manager = AgentManager(router, "exec-pin-carry")
    manager._allowed_families = ["mock"]
    agent = manager._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        SimpleNamespace(
            provider=flaky,
            model="m",
            provider_name="mock-a",
            family="outer",
        ),
        agent_id="agent_01",
    )
    assert agent._allowed_families == ["mock"]
    assert manager.agents["agent_01"]._allowed_families == ["mock"]
