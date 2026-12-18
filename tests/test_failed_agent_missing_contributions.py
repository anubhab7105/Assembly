"""Offline regression tests for #180: failed agents as missing contributions."""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from src.agents.base_agent import AgentOutput, FAILED_POSITION, is_successful_output
from src.agents.synthesizer import SynthesizerAgent
from src.orchestration.agent_manager import AgentManager
from src.orchestration.composer import compose_final_answer
from src.orchestration.consensus import ConsensusConfig, ConsensusEngine
from src.orchestration.orchestrator import Orchestrator, _summarize_team_outcomes
from src.orchestration.stagnation import needs_debate
from src.providers.errors import ProviderError


def _make_agent(
    agent_id: str,
    agent_type: str,
    *,
    family: str = "openai",
    model: str = "gpt-test",
    result: AgentOutput | Exception | None = None,
) -> MagicMock:
    agent = MagicMock()
    agent.agent_id = agent_id
    agent.agent_type = agent_type
    agent.family = family
    agent.model = model
    agent.role_description = f"{agent_type} role"
    agent.max_tokens = 2048
    agent.provider = SimpleNamespace(provider_name=family)
    if isinstance(result, Exception):
        agent.run = AsyncMock(side_effect=result)
        agent.critique = AsyncMock(side_effect=result)
    elif result is not None:
        agent.run = AsyncMock(return_value=result)
        agent.critique = AsyncMock(return_value=result)
    else:
        out = AgentOutput(
            agent_id=agent_id,
            agent_type=agent_type,
            position=f"Valid answer from {agent_id}",
            reasoning_summary="Solid reasoning",
            confidence=0.92,
            confidence_raw=0.92,
            provider=family,
            model=model,
            family=family,
        )
        agent.run = AsyncMock(return_value=out)
        agent.critique = AsyncMock(return_value=out)
    return agent


async def test_all_agents_succeed_records_primary_success() -> None:
    mgr = AgentManager(None, "exec-all-ok")
    a1 = _make_agent("solver_1", "solver", family="openai")
    a2 = _make_agent("critic_1", "critic", family="anthropic")

    outputs = await mgr.run_all_independent([a1, a2], "What is 2+2?")

    assert len(outputs) == 2
    assert all(is_successful_output(o) for o in outputs)
    assert [o.outcome for o in outputs] == ["primary_success", "primary_success"]
    valid, missing, outcomes, has_solver = _summarize_team_outcomes([a1, a2], outputs)
    assert len(valid) == 2
    assert missing == []
    assert has_solver is True
    assert [x["outcome"] for x in outcomes] == ["primary_success", "primary_success"]


async def test_timeout_with_fallback_success_records_fallback_outcome() -> None:
    fallback_provider = SimpleNamespace(provider_name="anthropic")
    fallback_decision = SimpleNamespace(
        provider=fallback_provider,
        provider_name="anthropic",
        model="claude-fallback",
        family="anthropic",
        reason="fallback",
    )

    class _FakeRouter:
        def fallback_for(self, decision: Any, error: Exception) -> SimpleNamespace:
            return fallback_decision

    class _DummyAgent:
        def __init__(
            self,
            agent_id: str,
            provider: Any,
            model: str,
            role_description: str,
            router: Any = None,
            routing: Any = None,
            family: str = "",
            allowed_families: Any = None,
            max_tokens: int = 2048,
        ) -> None:
            self.agent_id = agent_id
            self.agent_type = "solver"
            self.provider = provider
            self.model = model
            self.role_description = role_description
            self.router = router
            self.routing = routing
            self.family = family
            self.max_tokens = max_tokens

        async def run(self, question: str) -> AgentOutput:
            if self.model == "primary-model":
                raise TimeoutError("primary timed out")
            return AgentOutput(
                agent_id=self.agent_id,
                agent_type=self.agent_type,
                position="Recovered via fallback",
                reasoning_summary="Fallback succeeded",
                confidence=0.88,
                confidence_raw=0.88,
                provider="anthropic",
                model=self.model,
                family="anthropic",
            )

    mgr = AgentManager(_FakeRouter(), "exec-fallback")
    primary_decision = SimpleNamespace(
        provider=SimpleNamespace(provider_name="openai"),
        provider_name="openai",
        model="primary-model",
        family="openai",
        reason="primary",
    )
    agent = _DummyAgent(
        agent_id="solver_1",
        provider=primary_decision.provider,
        model="primary-model",
        role_description="solver",
        router=_FakeRouter(),
        routing=primary_decision,
        family="openai",
    )
    mgr._decisions["solver_1"] = primary_decision

    outputs = await mgr.run_all_independent([agent], "Test fallback")

    assert len(outputs) == 1
    assert is_successful_output(outputs[0])
    assert outputs[0].outcome == "fallback_success"
    assert outputs[0].model == "claude-fallback"


async def test_exhausted_failure_excluded_from_consensus_and_blocks_early_finalize() -> (
    None
):
    mgr = AgentManager(None, "exec-fail-one")
    a1 = _make_agent("solver_1", "solver", family="openai")
    a2 = _make_agent(
        "critic_1",
        "critic",
        family="anthropic",
        result=ProviderError("anthropic", "secret-provider-error-body"),
    )

    outputs = await mgr.run_all_independent([a1, a2], "Test failure")

    assert is_successful_output(outputs[0]) is True
    assert is_successful_output(outputs[1]) is False
    assert outputs[1].outcome == "failed"
    assert outputs[1].position == FAILED_POSITION
    assert "secret-provider-error-body" not in outputs[1].position
    assert "secret-provider-error-body" not in outputs[1].reasoning_summary

    engine = ConsensusEngine(ConsensusConfig())
    # Feed raw outputs (including failed placeholder): placeholder must be excluded.
    report = engine.evaluate(
        outputs,
        round_number=2,
        time_for_round=True,
        quota_ok=True,
        allow_adversarial=False,
        planned_agent_count=2,
    )
    # With only solver_1 valid (confidence=0.92), failed critic_1 (0.1) did not pull down confidence.
    assert report.average_confidence == pytest.approx(0.92)
    assert report.decision == "DEBATE"
    assert needs_debate(report, missing_contributions=1) is True


def test_incomplete_team_with_no_disagreements_or_evidence_warning_still_needs_debate() -> (
    None
):
    engine = ConsensusEngine(ConsensusConfig())
    s1 = AgentOutput(
        agent_id="solver_1",
        agent_type="solver",
        position="Agreed position",
        confidence=0.95,
        confidence_raw=0.95,
        family="openai",
        outcome="primary_success",
    )
    s2 = AgentOutput(
        agent_id="solver_2",
        agent_type="solver",
        position="Agreed position",
        confidence=0.95,
        confidence_raw=0.95,
        family="anthropic",
        outcome="primary_success",
    )
    # Round 2 with 2/3 planned agents (missing critic), high score, no disagreements.
    engine._previous_positions = {
        "solver_1": "Agreed position",
        "solver_2": "Agreed position",
    }
    report = engine.evaluate(
        [s1, s2],
        round_number=2,
        time_for_round=True,
        quota_ok=True,
        allow_adversarial=False,
        planned_agent_count=3,
    )
    assert report.open_disagreements == []
    assert report.decision != "FINALIZE"
    assert needs_debate(report, missing_contributions=1) is True


async def _run_orchestrator_scenario(
    monkeypatch: pytest.MonkeyPatch,
    agents: list[MagicMock],
    *,
    needs_research: bool = False,
    synth_position: str = "Best-effort synthesized answer.",
) -> tuple[Any, list[dict[str, Any]], list[list[AgentOutput]]]:
    import src.orchestration.orchestrator as orch_mod

    orch = Orchestrator()
    fake_provider = SimpleNamespace(provider_name="openai")
    fake_decision = SimpleNamespace(
        provider=fake_provider,
        provider_name="openai",
        model="m-test",
        family="openai",
        reason="test",
    )
    orch.router = SimpleNamespace(
        providers={
            "openai": fake_provider,
            "anthropic": SimpleNamespace(provider_name="anthropic"),
        },
        available_providers=lambda *a, **k: ["openai", "anthropic"],
        select_model=lambda *a, **k: fake_decision,
        fallback_for=lambda *a, **k: None,
    )
    monkeypatch.setattr(
        orch_mod,
        "ModelRouter",
        lambda *a, **k: orch.router,
    )
    monkeypatch.setattr(
        orch_mod,
        "SearchRouter",
        lambda *a, **k: SimpleNamespace(
            providers=["offline"],
            last_providers_used=["offline"],
            search=AsyncMock(return_value=[]),
        ),
    )

    events: list[dict] = []

    async def on_progress(ev: dict) -> None:
        events.append(ev)

    planner_mock = MagicMock()
    planner_mock.agent_id = "planner_1"
    planner_mock.agent_type = "planner"
    planner_mock.provider = fake_provider
    planner_mock.model = "m-test"
    planner_mock.family = "openai"
    planner_mock.last_usage = {"total_tokens": 5}
    from src.orchestration.planner import PlanResult

    planner_mock.plan = AsyncMock(
        return_value=PlanResult(
            problem_type="general",
            complexity="low",
            team_composition=[
                {
                    "agent_type": a.agent_type,
                    "role_description": a.role_description,
                }
                for a in agents
            ],
            needs_research=needs_research,
            reasoning="test plan",
            capacity=None,
            suggested_roles=[a.agent_type for a in agents],
        )
    )

    synth_mock = MagicMock(spec=SynthesizerAgent)
    synth_mock.agent_id = "synthesizer_1"
    synth_mock.agent_type = "synthesizer"
    synth_mock.model = "synth-model"
    synth_mock.family = "openai"
    synth_mock.provider = fake_provider
    synth_mock.last_usage = {"total_tokens": 10}
    captured_synth_inputs: list[list[AgentOutput]] = []

    async def _fake_synthesize(**kwargs: Any) -> AgentOutput:
        captured_synth_inputs.append(list(kwargs["agent_outputs"]))
        return AgentOutput(
            agent_id="synthesizer_1",
            agent_type="synthesizer",
            position=synth_position,
            confidence=0.9,
            confidence_raw=0.9,
            provider="openai",
            model="synth-model",
            family="openai",
        )

    synth_mock.synthesize = _fake_synthesize

    orig_am_cls = orch_mod.AgentManager

    class _PatchedAM(orig_am_cls):
        def create_agent(self, **kwargs: Any) -> Any:
            if kwargs.get("agent_type") == "planner":
                return planner_mock
            if kwargs.get("agent_type") == "synthesizer":
                return synth_mock
            return super().create_agent(**kwargs)

        def create_team(self, *args: Any, **kwargs: Any) -> list[Any]:
            self.agents = {a.agent_id: a for a in agents}
            self.last_routing = SimpleNamespace(degraded=False, warnings=[])
            return list(agents)

    monkeypatch.setattr(orch_mod, "AgentManager", _PatchedAM)
    monkeypatch.setattr(orch_mod.Planner, "plan", planner_mock.plan)

    result = await orch.execute(
        execution_id=f"exec-180-{len(agents)}",
        question="Test question",
        time_budget_minutes=2,
        on_progress=on_progress,
    )
    return result, events, captured_synth_inputs


async def test_missing_solver_reports_failed_partial(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solver = _make_agent(
        "solver_1",
        "solver",
        family="openai",
        result=ProviderError("openai", "RAW_SECRET_TOKEN_123"),
    )
    critic = _make_agent("critic_1", "critic", family="anthropic")

    result, events, synth_inputs = await _run_orchestrator_scenario(
        monkeypatch, [solver, critic]
    )

    assert result.status == "failed_partial"
    assert result.degraded is True
    assert "solver" in result.missing_roles
    assert synth_inputs == []
    assert "RAW_SECRET_TOKEN_123" not in json.dumps(events)
    assert "RAW_SECRET_TOKEN_123" not in json.dumps(result.warnings)
    failed_events = [e for e in events if e["event_type"] == "execution.failed_partial"]
    assert len(failed_events) == 1
    assert failed_events[0]["data"]["status"] == "failed_partial"
    assert failed_events[0]["data"]["warnings"]
    assert "RAW_SECRET_TOKEN_123" not in json.dumps(
        failed_events[0]["data"]["warnings"]
    )


async def test_missing_critic_marks_degraded_warns_and_caps_high_confidence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solver = _make_agent("solver_1", "solver", family="openai")
    critic = _make_agent(
        "critic_1",
        "critic",
        family="anthropic",
        result=TimeoutError("critic timed out"),
    )

    result, events, synth_inputs = await _run_orchestrator_scenario(
        monkeypatch, [solver, critic]
    )

    assert result.status == "completed"
    assert result.degraded is True
    assert result.missing_roles == ["critic"]
    assert len(synth_inputs) == 1
    assert all(is_successful_output(o) for o in synth_inputs[0])
    assert any("critic" in w.lower() for w in result.warnings)
    assert "critic" in result.answer.lower()
    completed_events = [e for e in events if e["event_type"] == "execution.completed"]
    assert len(completed_events) == 1
    assert completed_events[0]["data"]["degraded"] is True
    assert completed_events[0]["data"]["missing_roles"] == ["critic"]
    assert completed_events[0]["data"]["confidence_label"] != "high"


async def test_researcher_failure_preserves_research_warning_and_completes_degraded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solver = _make_agent("solver_1", "solver", family="openai")
    critic = _make_agent("critic_1", "critic", family="anthropic")
    researcher = _make_agent(
        "researcher_1",
        "researcher",
        family="gemini",
        result=ProviderError("gemini", "researcher down"),
    )

    result, events, _ = await _run_orchestrator_scenario(
        monkeypatch, [solver, critic, researcher], needs_research=True
    )

    assert result.status == "completed"
    assert result.degraded is True
    assert "researcher" in result.missing_roles
    assert any("research degraded" in w.lower() for w in result.warnings)
    assert "research was degraded" in result.answer.lower()
    completed_events = [e for e in events if e["event_type"] == "execution.completed"]
    assert completed_events[0]["data"]["degraded"] is True


async def test_multiple_failures_with_valid_solver_reports_all_missing_roles(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solver = _make_agent("solver_1", "solver", family="openai")
    critic = _make_agent(
        "critic_1", "critic", family="anthropic", result=RuntimeError("critic boom")
    )
    researcher = _make_agent(
        "researcher_1",
        "researcher",
        family="gemini",
        result=RuntimeError("researcher boom"),
    )

    result, events, synth_inputs = await _run_orchestrator_scenario(
        monkeypatch, [solver, critic, researcher], needs_research=True
    )

    assert result.status == "completed"
    assert result.degraded is True
    assert set(result.missing_roles) == {"critic", "researcher"}
    assert len(synth_inputs[0]) == 1
    assert synth_inputs[0][0].agent_id == "solver_1"
    assert any("critic" in w.lower() for w in result.warnings)
    assert any("research degraded" in w.lower() for w in result.warnings)


def test_compose_final_answer_excludes_failed_placeholders_and_caps_confidence() -> (
    None
):
    valid = AgentOutput(
        agent_id="solver_1",
        agent_type="solver",
        position="Valid answer",
        confidence=0.95,
        confidence_raw=0.95,
        family="openai",
        outcome="primary_success",
    )
    failed = AgentOutput(
        agent_id="critic_1",
        agent_type="critic",
        position=FAILED_POSITION,
        confidence=0.1,
        confidence_raw=0.1,
        family="anthropic",
        outcome="failed",
    )
    composed = compose_final_answer(
        agent_outputs=[valid, failed],
        consensus_score=0.95,
        open_disagreements=[],
        sources_pool=[],
        debate_rounds=1,
        synth_position="Valid answer",
        missing_roles=["critic"],
        role_degraded=True,
    )
    assert composed.confidence_label == "Moderate"
    assert composed.verification.agents == 1
    assert any("critic" in w.lower() for w in composed.warnings)
    assert "critic" in composed.answer_markdown.lower()


def test_parse_and_validate_rejects_model_supplied_outcome() -> None:
    from src.agents.base_agent import AgentValidationError, BaseAgent

    class _ConcreteAgent(BaseAgent):
        agent_type = "solver"

        def _build_system_prompt(self, problem_context: Any = None) -> str:
            return "sys"

        def _build_user_prompt(self, question: str, context: Any = None) -> str:
            return question

    agent = _ConcreteAgent(
        agent_id="solver_1",
        role_description="Solver",
        provider=SimpleNamespace(provider_name="openai"),
        model="m-test",
    )
    payload = json.dumps(
        {
            "position": "4",
            "reasoning_summary": "math",
            "confidence": 0.9,
            "outcome": "failed",
        }
    )
    with pytest.raises(AgentValidationError, match="outcome"):
        agent._parse_and_validate(payload)


async def test_base_agent_validation_fallback_records_fallback_success() -> None:
    from src.agents.base_agent import BaseAgent

    class _ConcreteAgent(BaseAgent):
        agent_type = "solver"

        def _build_system_prompt(self, problem_context: Any = None) -> str:
            return "sys"

        def _build_user_prompt(self, question: str, context: Any = None) -> str:
            return question

    bad_provider = SimpleNamespace(
        provider_name="openai",
        generate=AsyncMock(
            return_value=SimpleNamespace(
                content="not json",
                model="m-primary",
                total_tokens=5,
                input_tokens=3,
                output_tokens=2,
            )
        ),
    )
    good_provider = SimpleNamespace(
        provider_name="anthropic",
        generate=AsyncMock(
            return_value=SimpleNamespace(
                content=json.dumps(
                    {
                        "position": "4",
                        "reasoning_summary": "ok",
                        "confidence": 0.85,
                    }
                ),
                model="m-fallback",
                total_tokens=8,
                input_tokens=5,
                output_tokens=3,
            )
        ),
    )
    router = SimpleNamespace(
        fallback_for=lambda *_args, **_kwargs: SimpleNamespace(
            provider=good_provider,
            provider_name="anthropic",
            model="m-fallback",
            family="anthropic",
        )
    )
    agent = _ConcreteAgent(
        agent_id="solver_1",
        role_description="Solver",
        provider=bad_provider,
        model="m-primary",
        family="openai",
        router=router,
        routing=SimpleNamespace(
            provider=bad_provider,
            provider_name="openai",
            model="m-primary",
            family="openai",
        ),
    )
    out = await agent.run("What is 2+2?")
    assert out.outcome == "fallback_success"
    assert out.family == "anthropic"


async def test_debate_round_excludes_failed_placeholders_from_peer_prompts() -> None:
    from src.orchestration.debate import DebateManager

    captured_others: list[list[AgentOutput]] = []

    class _PeerAgent:
        def __init__(self, agent_id: str, agent_type: str) -> None:
            self.agent_id = agent_id
            self.agent_type = agent_type
            self.provider = SimpleNamespace(provider_name="openai")
            self.model = "m-test"
            self.family = "openai"

        async def critique(
            self,
            question: str,
            others: list[AgentOutput],
            round_number: int,
            context: Any = None,
        ) -> AgentOutput:
            captured_others.append(list(others))
            return AgentOutput(
                agent_id=self.agent_id,
                agent_type=self.agent_type,
                position="ok",
                confidence=0.8,
                confidence_raw=0.8,
                provider="openai",
                model="m-test",
                family="openai",
                outcome="primary_success",
            )

    a1 = _PeerAgent("agent_01", "solver")
    a2 = _PeerAgent("agent_02", "critic")
    failed_solver = AgentOutput(
        agent_id="agent_03",
        agent_type="solver",
        position=FAILED_POSITION,
        confidence=0.1,
        confidence_raw=0.1,
        outcome="failed",
    )
    valid_solver = AgentOutput(
        agent_id="agent_01",
        agent_type="solver",
        position="4",
        confidence=0.9,
        confidence_raw=0.9,
        outcome="primary_success",
    )
    valid_critic = AgentOutput(
        agent_id="agent_02",
        agent_type="critic",
        position="4",
        confidence=0.85,
        confidence_raw=0.85,
        outcome="primary_success",
    )

    dm = DebateManager("exec-debate-filter")
    await dm.run_debate_round(
        agents=[a1, a2],
        current_outputs=[valid_solver, valid_critic, failed_solver],
        question="What is 2+2?",
        round_number=2,
    )
    assert len(captured_others) == 2
    for peer_list in captured_others:
        assert all(o.agent_id != "agent_03" for o in peer_list)
        assert all(o.position != FAILED_POSITION for o in peer_list)


async def test_base_agent_initial_success_records_primary_success() -> None:
    from src.agents.base_agent import BaseAgent

    class _ConcreteAgent(BaseAgent):
        agent_type = "solver"

        def _build_system_prompt(self, problem_context: Any = None) -> str:
            return "sys"

        def _build_user_prompt(self, question: str, context: Any = None) -> str:
            return question

    provider = SimpleNamespace(
        provider_name="openai",
        generate=AsyncMock(
            return_value=SimpleNamespace(
                content=json.dumps(
                    {
                        "position": "4",
                        "reasoning_summary": "ok",
                        "confidence": 0.9,
                    }
                ),
                model="m-primary",
                total_tokens=8,
                input_tokens=5,
                output_tokens=3,
            )
        ),
    )
    agent = _ConcreteAgent(
        agent_id="solver_1",
        role_description="Solver",
        provider=provider,
        model="m-primary",
        family="openai",
    )
    out = await agent.run("What is 2+2?")
    assert out.outcome == "primary_success"


async def test_adversarial_round_excludes_failed_peers_from_challenge() -> None:
    captured_others: list[list[AgentOutput]] = []

    class _ChallengeCritic:
        agent_id = "critic_1"
        agent_type = "critic"
        family = "anthropic"

        async def adversarial_challenge(
            self,
            question: str,
            others: list[AgentOutput],
            round_number: int,
        ) -> AgentOutput:
            captured_others.append(list(others))
            return AgentOutput(
                agent_id=self.agent_id,
                agent_type=self.agent_type,
                position="Challenge position",
                confidence=0.8,
                confidence_raw=0.8,
                provider="anthropic",
                model="claude-test",
                family="anthropic",
                outcome="primary_success",
            )

    valid_solver = AgentOutput(
        agent_id="solver_1",
        agent_type="solver",
        position="4",
        confidence=0.9,
        confidence_raw=0.9,
        family="openai",
        outcome="primary_success",
    )
    failed_solver = AgentOutput(
        agent_id="solver_2",
        agent_type="solver",
        position=FAILED_POSITION,
        confidence=0.1,
        confidence_raw=0.1,
        family="gemini",
        outcome="failed",
    )
    critic_out = AgentOutput(
        agent_id="critic_1",
        agent_type="critic",
        position="4",
        confidence=0.85,
        confidence_raw=0.85,
        family="anthropic",
        outcome="primary_success",
    )

    engine = ConsensusEngine()
    res = await engine.adversarial_round(
        critic=_ChallengeCritic(),
        question="What is 2+2?",
        outputs=[valid_solver, failed_solver, critic_out],
        round_number=2,
        planned_agent_count=3,
    )
    assert res is not None
    assert len(captured_others) == 1
    assert [o.agent_id for o in captured_others[0]] == ["solver_1"]
    assert all(o.position != FAILED_POSITION for o in captured_others[0])


def test_summarize_team_outcomes_aggregates_by_role() -> None:
    s1 = _make_agent("solver_1", "solver", family="openai")
    s2 = _make_agent("solver_2", "solver", family="gemini")
    c1 = _make_agent("critic_1", "critic", family="anthropic")

    valid_s1 = AgentOutput(
        agent_id="solver_1",
        agent_type="solver",
        position="4",
        confidence=0.9,
        confidence_raw=0.9,
        outcome="primary_success",
    )
    failed_s2 = AgentOutput(
        agent_id="solver_2",
        agent_type="solver",
        position=FAILED_POSITION,
        confidence=0.1,
        confidence_raw=0.1,
        outcome="failed",
    )
    valid_c1 = AgentOutput(
        agent_id="critic_1",
        agent_type="critic",
        position="4",
        confidence=0.85,
        confidence_raw=0.85,
        outcome="primary_success",
    )

    valid, missing_roles, outcomes, has_solver = _summarize_team_outcomes(
        [s1, s2, c1], [valid_s1, failed_s2, valid_c1]
    )
    assert len(valid) == 2
    assert missing_roles == []
    assert has_solver is True
    assert [o["outcome"] for o in outcomes] == [
        "primary_success",
        "failed",
        "primary_success",
    ]
