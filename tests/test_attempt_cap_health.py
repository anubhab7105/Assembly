"""Regression tests for run-local attempt_cap timeout health scoping."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from src.agents.base_agent import AgentOutput, BaseAgent
from src.agents.solver import SolverAgent
from src.orchestration.agent_manager import AgentManager
from src.orchestration.circuit_breaker import CircuitBreaker, cross_run_health
from src.orchestration.consensus import ConsensusEngine, ConsensusReport
from src.orchestration.debate import DebateManager
from src.orchestration.orchestrator import Orchestrator
from src.providers.base import ChatMessage, ProviderResponse
from src.providers.router import RoutingDecision


class _BadValidationProvider:
    provider_name = "pa"

    async def generate(
        self,
        messages: list[ChatMessage],
        model: str,
        temperature: float = 0.2,
        max_tokens: int = 2048,
        **kwargs: Any,
    ) -> ProviderResponse:
        return ProviderResponse(
            content="not valid json",
            model=model,
            provider=self.provider_name,
            total_tokens=10,
        )


class _HangingFallbackProvider:
    def __init__(
        self, *, inner_timeout: bool = False, provider_name: str = "pc"
    ) -> None:
        self.provider_name = provider_name
        self._inner_timeout = inner_timeout

    async def generate(
        self,
        messages: list[ChatMessage],
        model: str,
        temperature: float = 0.2,
        max_tokens: int = 2048,
        **kwargs: Any,
    ) -> ProviderResponse:
        if self._inner_timeout:
            raise TimeoutError("provider timeout")
        await asyncio.sleep(5.0)
        return ProviderResponse(
            content='{"position":"late","reasoning_summary":"late","confidence":0.5,"evidence":[],"supports":[],"disagrees_with":[]}',
            model=model,
            provider=self.provider_name,
            total_tokens=10,
        )


class _GoodReplacementProvider:
    provider_name = "pd"

    async def generate(
        self,
        messages: list[ChatMessage],
        model: str,
        temperature: float = 0.2,
        max_tokens: int = 2048,
        **kwargs: Any,
    ) -> ProviderResponse:
        return ProviderResponse(
            content=(
                '{"position":"ok","reasoning_summary":"done",'
                '"confidence":0.8,"evidence":[],"supports":[],"disagrees_with":[]}'
            ),
            model=model,
            provider=self.provider_name,
            total_tokens=20,
        )


class _TwoStepFallbackRouter:
    def __init__(
        self, fallback_c: RoutingDecision, replacement_d: RoutingDecision
    ) -> None:
        self._fallback_c = fallback_c
        self._replacement_d = replacement_d

    def fallback_for(
        self,
        decision: RoutingDecision,
        error: Exception,
        allowed_families: list[str] | None = None,
        *,
        forbid_families: Any = None,
        exclude_models: set[tuple[str, str]] | None = None,
    ) -> RoutingDecision | None:
        excluded = set(exclude_models or ())
        if (self._fallback_c.provider_name, self._fallback_c.model) not in excluded:
            return self._fallback_c
        if (
            self._replacement_d.provider_name,
            self._replacement_d.model,
        ) not in excluded:
            return self._replacement_d
        return None


async def test_attempt_cap_interrupting_validation_fallback_does_not_charge_cross_run_health(
    monkeypatch: Any,
) -> None:
    """When attempt_cap expires after BaseAgent moves to fallback C, only the
    per-run breaker records C; cross_run_health() must stay untouched."""
    primary_a = RoutingDecision(
        provider=_BadValidationProvider(),  # type: ignore[arg-type]
        model="m-primary-a",
        provider_name="pa",
        family="llama",
        role="solver",
        reason="primary",
    )
    fallback_c = RoutingDecision(
        provider=_HangingFallbackProvider(inner_timeout=False),  # type: ignore[arg-type]
        model="m-fallback-c",
        provider_name="pc",
        family="qwen",
        role="solver",
        reason="validation fallback",
    )
    replacement_d = RoutingDecision(
        provider=_GoodReplacementProvider(),  # type: ignore[arg-type]
        model="m-replacement-d",
        provider_name="pd",
        family="gemini",
        role="solver",
        reason="retry replacement",
    )
    router = _TwoStepFallbackRouter(fallback_c, replacement_d)
    agent = SolverAgent(
        agent_id="solver_1",
        provider=primary_a.provider,
        model=primary_a.model,
        role_description="solve",
        router=router,  # type: ignore[arg-type]
        routing=primary_a,
        family=primary_a.family,
    )
    manager = AgentManager(router=router, execution_id="exec-cap")  # type: ignore[arg-type]
    manager.agents[agent.agent_id] = agent
    manager._decisions[agent.agent_id] = primary_a

    real_timeout = asyncio.timeout

    def _short_cap(delay: float | None) -> Any:
        # Shrink only attempt_cap (<=18.0s); keep outer timeout_s=30.0s intact.
        if delay is not None and delay < 25.0:
            return real_timeout(0.05)
        return real_timeout(delay)

    monkeypatch.setattr(asyncio, "timeout", _short_cap)
    cross_run_health().reset()
    try:
        out = await manager._run_with_retry(agent, "question", timeout_s=30.0)
        assert out.position == "ok"
        assert manager.breaker.failure_count("m-fallback-c", "solver") == 1
        assert not cross_run_health()._failures
    finally:
        cross_run_health().reset()


async def test_attempt_cap_interrupting_primary_charges_cross_run_health(
    monkeypatch: Any,
) -> None:
    """When attempt_cap expires while the primary model hangs, both the
    per-run breaker and cross_run_health() record the primary failure."""
    primary_a = RoutingDecision(
        provider=_HangingFallbackProvider(inner_timeout=False, provider_name="pa"),  # type: ignore[arg-type]
        model="m-primary-a",
        provider_name="pa",
        family="llama",
        role="solver",
        reason="primary",
    )
    replacement_d = RoutingDecision(
        provider=_GoodReplacementProvider(),  # type: ignore[arg-type]
        model="m-replacement-d",
        provider_name="pd",
        family="gemini",
        role="solver",
        reason="retry replacement",
    )
    router = _TwoStepFallbackRouter(replacement_d, replacement_d)
    agent = SolverAgent(
        agent_id="solver_1",
        provider=primary_a.provider,
        model=primary_a.model,
        role_description="solve",
        router=router,  # type: ignore[arg-type]
        routing=primary_a,
        family=primary_a.family,
    )
    manager = AgentManager(router=router, execution_id="exec-cap-primary")  # type: ignore[arg-type]
    manager.agents[agent.agent_id] = agent
    manager._decisions[agent.agent_id] = primary_a

    real_timeout = asyncio.timeout

    def _short_cap(delay: float | None) -> Any:
        # Shrink only attempt_cap (<=18.0s); keep outer timeout_s=30.0s intact.
        if delay is not None and delay < 25.0:
            return real_timeout(0.05)
        return real_timeout(delay)

    monkeypatch.setattr(asyncio, "timeout", _short_cap)
    cross_run_health().reset()
    try:
        out = await manager._run_with_retry(agent, "question", timeout_s=30.0)
        assert out.position == "ok"
        assert manager.breaker.failure_count("m-primary-a", "solver") == 1
        assert cross_run_health()._failures.get(("m-primary-a", "solver")) == 1
    finally:
        cross_run_health().reset()


async def test_inner_timeout_on_validation_fallback_still_charges_cross_run_health() -> (
    None
):
    """A genuine inner TimeoutError raised by fallback C charges both breaker
    and cross_run_health()."""
    primary_a = RoutingDecision(
        provider=_BadValidationProvider(),  # type: ignore[arg-type]
        model="m-primary-a",
        provider_name="pa",
        family="llama",
        role="solver",
        reason="primary",
    )
    fallback_c = RoutingDecision(
        provider=_HangingFallbackProvider(inner_timeout=True),  # type: ignore[arg-type]
        model="m-fallback-c",
        provider_name="pc",
        family="qwen",
        role="solver",
        reason="validation fallback",
    )
    replacement_d = RoutingDecision(
        provider=_GoodReplacementProvider(),  # type: ignore[arg-type]
        model="m-replacement-d",
        provider_name="pd",
        family="gemini",
        role="solver",
        reason="retry replacement",
    )
    router = _TwoStepFallbackRouter(fallback_c, replacement_d)
    agent = SolverAgent(
        agent_id="solver_1",
        provider=primary_a.provider,
        model=primary_a.model,
        role_description="solve",
        router=router,  # type: ignore[arg-type]
        routing=primary_a,
        family=primary_a.family,
    )
    manager = AgentManager(router=router, execution_id="exec-inner-to")  # type: ignore[arg-type]
    manager.agents[agent.agent_id] = agent
    manager._decisions[agent.agent_id] = primary_a

    cross_run_health().reset()
    try:
        out = await manager._run_with_retry(agent, "question", timeout_s=30.0)
        assert out.position == "ok"
        assert manager.breaker.failure_count("m-fallback-c", "solver") == 1
        assert cross_run_health()._failures.get(("m-fallback-c", "solver")) == 1
    finally:
        cross_run_health().reset()


@pytest.mark.parametrize("provider_timeout", [False, True])
async def test_debate_deadline_charges_only_the_per_run_breaker(
    monkeypatch: pytest.MonkeyPatch,
    orchestrator: Orchestrator,
    provider_timeout: bool,
) -> None:
    """Assembly's debate deadline is run-local; a provider timeout is not."""
    real_critique = DebateManager._agent_critique
    breaker_failures: list[str] = []

    async def _critique(self: BaseAgent, *args: Any, **kwargs: Any) -> AgentOutput:
        if provider_timeout:
            raise TimeoutError("provider timeout")
        await asyncio.sleep(30)
        raise AssertionError("unreachable")

    async def _short_deadline(
        self: DebateManager,
        agent: BaseAgent,
        question: str,
        others: list[AgentOutput],
        round_number: int,
        timeout_s: float | None = None,
        attachment_context: str = "",
    ) -> AgentOutput:
        return await real_critique(
            self, agent, question, others, round_number, 0.02, attachment_context
        )

    def _record(self: CircuitBreaker, model: str, role: str) -> None:
        breaker_failures.append(model)

    monkeypatch.setattr(BaseAgent, "critique", _critique)
    monkeypatch.setattr(DebateManager, "_agent_critique", _short_deadline)
    monkeypatch.setattr(CircuitBreaker, "record_failure", _record)
    monkeypatch.setattr(
        ConsensusEngine,
        "evaluate",
        lambda *args, **kwargs: ConsensusReport(
            score=0.3,
            decision="DEBATE",
            reason="open disagreement",
            factors={"agreement": 0.5, "contradiction_ratio": 0.5},
            open_disagreements=[
                {"agent_id": "agent_01", "disagrees_with": ["agent_02"]}
            ],
            new_info_rate=1.0,
            agreement_count=0,
            disagreement_count=1,
            average_confidence=0.6,
            round_number=1,
        ),
    )

    await orchestrator.execute(
        execution_id=f"exec-debate-deadline-{provider_timeout}",
        question="Should we adopt microservices or a modular monolith?",
        time_budget_minutes=3,
    )

    assert breaker_failures
    assert bool(cross_run_health()._failures) is provider_timeout


@pytest.mark.parametrize("transport_error", [False, True])
async def test_debate_unusable_reply_does_not_charge_cross_run_health(
    monkeypatch: pytest.MonkeyPatch,
    orchestrator: Orchestrator,
    transport_error: bool,
) -> None:
    """Unusable schema-valid debate replies stay out of cross_run_health();
    genuine provider transport exceptions still record to both breakers."""
    from src.agents.base_agent import FAILED_POSITION
    from src.providers.errors import ProviderDown

    breaker_failures: list[str] = []
    critique_calls: list[str] = []

    async def _critique(self: BaseAgent, *args: Any, **kwargs: Any) -> AgentOutput:
        critique_calls.append(self.agent_id)
        if transport_error:
            raise ProviderDown("pa", "503 unavailable")
        return AgentOutput(
            agent_id=self.agent_id,
            agent_type=self.agent_type,
            position=FAILED_POSITION,
            reasoning_summary="empty output",
            confidence=0.1,
            family=self.family,
            provider=getattr(getattr(self, "provider", None), "provider_name", "pa"),
            model=self.model,
            outcome="failed",
        )

    def _record(self: CircuitBreaker, model: str, role: str) -> None:
        breaker_failures.append(model)

    monkeypatch.setattr(BaseAgent, "critique", _critique)
    monkeypatch.setattr(CircuitBreaker, "record_failure", _record)
    monkeypatch.setattr(
        ConsensusEngine,
        "evaluate",
        lambda *args, **kwargs: ConsensusReport(
            score=0.3,
            decision="DEBATE",
            reason="open disagreement",
            factors={"agreement": 0.5, "contradiction_ratio": 0.5},
            open_disagreements=[
                {"agent_id": "agent_01", "disagrees_with": ["agent_02"]}
            ],
            new_info_rate=1.0,
            agreement_count=0,
            disagreement_count=1,
            average_confidence=0.6,
            round_number=1,
        ),
    )

    await orchestrator.execute(
        execution_id=f"exec-debate-unusable-{transport_error}",
        question="Should we adopt microservices or a modular monolith?",
        time_budget_minutes=3,
    )

    assert critique_calls
    assert bool(breaker_failures) is transport_error
    assert bool(cross_run_health()._failures) is transport_error


async def test_debate_validation_error_does_not_charge_cross_run_health(
    monkeypatch: pytest.MonkeyPatch,
    orchestrator: Orchestrator,
) -> None:
    """AgentValidationError during debate (e.g. no independent fallback)
    stays on the per-run breaker and must not poison cross_run_health()."""
    from src.agents.base_agent import AgentValidationError

    breaker_failures: list[str] = []

    async def _critique(self: BaseAgent, *args: Any, **kwargs: Any) -> AgentOutput:
        raise AgentValidationError("no independent fallback")

    def _record(self: CircuitBreaker, model: str, role: str) -> None:
        breaker_failures.append(model)

    monkeypatch.setattr(BaseAgent, "critique", _critique)
    monkeypatch.setattr(CircuitBreaker, "record_failure", _record)
    monkeypatch.setattr(
        ConsensusEngine,
        "evaluate",
        lambda *args, **kwargs: ConsensusReport(
            score=0.3,
            decision="DEBATE",
            reason="open disagreement",
            factors={"agreement": 0.5, "contradiction_ratio": 0.5},
            open_disagreements=[
                {"agent_id": "agent_01", "disagrees_with": ["agent_02"]}
            ],
            new_info_rate=1.0,
            agreement_count=0,
            disagreement_count=1,
            average_confidence=0.6,
            round_number=1,
        ),
    )

    await orchestrator.execute(
        execution_id="exec-debate-validation-error",
        question="Should we adopt microservices or a modular monolith?",
        time_budget_minutes=3,
    )

    assert breaker_failures
    assert not cross_run_health()._failures


@pytest.mark.parametrize("provider_timeout", [False, True])
async def test_adversarial_timeout_cross_run_health_distinguishes_deadline(
    provider_timeout: bool,
) -> None:
    """Every _run_adversarial_round TimeoutError records on agent_manager.breaker;
    only provider timeouts charge cross_run_health()."""
    from types import SimpleNamespace

    from src.orchestration.budget_controller import BudgetController

    solver_out = AgentOutput(
        agent_id="agent_01",
        agent_type="solver",
        position="Answer A.",
        reasoning_summary="r",
        confidence=0.9,
        family="llama",
        provider="p1",
        model="m-solver",
        outcome="primary_success",
    )
    recorded_outcomes: list[tuple[str, str]] = []
    cleared: list[tuple[str, str]] = []

    async def _challenge(*args: Any, **kwargs: Any) -> AgentOutput:
        if provider_timeout:
            critic._last_attempted_model = "m-critic-actual"
            raise TimeoutError("provider timeout")
        await asyncio.sleep(30)
        raise AssertionError("unreachable")

    critic = SimpleNamespace(
        agent_id="agent_02",
        agent_type="critic",
        model="m-critic",
        family="qwen",
        _last_attempted_model="m-critic",
        adversarial_challenge=_challenge,
    )
    breaker = CircuitBreaker()
    agent_manager = SimpleNamespace(
        breaker=breaker,
        record_attempt_outcome=lambda aid, outcome: recorded_outcomes.append(
            (aid, outcome)
        ),
        _clear_inflight_fallback=lambda role, aid: cleared.append((role, aid)),
    )

    async def _noop_emit(*args: Any, **kwargs: Any) -> None:
        return None

    for _ in range(2):
        with pytest.raises(TimeoutError):
            await Orchestrator()._run_adversarial_round(
                ConsensusEngine(),
                [critic],
                "Which answer?",
                [solver_out],
                1,
                BudgetController(3),
                _noop_emit,
                agent_manager=agent_manager,
                timeout_s=5.0 if provider_timeout else 0.05,
            )

    expected_model = "m-critic-actual" if provider_timeout else "m-critic"
    assert recorded_outcomes == [("agent_02", "failed"), ("agent_02", "failed")]
    assert cleared == [("critic", "agent_02"), ("critic", "agent_02")]
    assert breaker.failure_count(expected_model, "critic") == 2
    assert breaker.trips == [{"model": expected_model, "role": "critic", "failures": 2}]
    if provider_timeout:
        assert cross_run_health()._failures == {("m-critic-actual", "critic"): 2}
    else:
        assert not cross_run_health()._failures
