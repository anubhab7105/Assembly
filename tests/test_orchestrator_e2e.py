"""End-to-end orchestrator execution using only MockProvider (zero network)."""

import asyncio
from typing import Any, NoReturn

from src.orchestration.orchestrator import Orchestrator
from src.orchestration.workspace import EventType, WorkspaceEvent, workspace
from src.providers.base import ChatMessage, ProviderResponse
from src.providers.mock_provider import MockProvider
from src.providers.router import RoutingDecision


async def test_full_execution_end_to_end(orchestrator: Orchestrator) -> None:
    events: list[dict[str, Any]] = []

    async def on_progress(event: dict[str, Any]) -> None:
        events.append(event)

    result = await orchestrator.execute(
        execution_id="test-exec-e2e",
        question="What is the mock answer?",
        time_budget_minutes=3,
        on_progress=on_progress,
    )

    # A final answer is produced.
    assert result.status == "completed"
    assert "FINAL MOCK ANSWER" in result.answer
    assert result.agent_count == 2
    assert result.debate_rounds >= 1
    assert 0.0 <= result.consensus_score <= 1.0

    # Tokens are tracked: every mock call reports 30 tokens, planner
    # included (the planner is a real quota-consuming call; excluding it
    # undercounted each run and broke tpm accounting).
    providers: list[MockProvider] = list(orchestrator.router._providers.values())
    total_calls = sum(len(p.calls) for p in providers)
    assert total_calls > 0
    assert result.total_tokens == total_calls * 30
    assert any(entry.get("stage") == "planner" for entry in (result.call_log or []))

    # Events are published to the progress callback.
    event_types = {e["event_type"] for e in events}
    assert {
        "execution.started",
        "plan.ready",
        "team.ready",
        "consensus.updated",
        "execution.completed",
    } <= event_types
    assert all(e["execution_id"] == "test-exec-e2e" for e in events)
    assert any(
        "answer" in e["data"]
        for e in events
        if e["event_type"] == "execution.completed"
    )
    # Sequence numbers are dense starting at 1.
    assert [e["seq"] for e in events] == list(range(1, len(events) + 1))

    # Only mock providers were used.
    assert set(result.providers_used) <= {"mock-a", "mock-b", "mock-c"}
    assert result.providers_used != []


async def test_execution_closes_owned_router_after_completion(
    orchestrator: Orchestrator,
) -> None:
    class ClosableRouter:
        def __init__(self, delegate):
            self.delegate = delegate
            self.closed = False

        def __getattr__(self, name):
            return getattr(self.delegate, name)

        async def aclose(self):
            self.closed = True

    router = ClosableRouter(orchestrator.router)
    result = await orchestrator.execute(
        execution_id="test-exec-router-cleanup",
        question="What is the mock answer?",
        time_budget_minutes=3,
        router_override=router,
    )

    assert result.status == "completed"
    assert router.closed is True


async def test_attachment_context_is_announced_without_crashing(
    orchestrator: Orchestrator,
) -> None:
    """Attachment runs emit a status event instead of raising.

    Regression: the attachment status event was awaited before its local
    ``emit_event`` helper was defined, so any run with attachment context
    died with UnboundLocalError before the capacity check.
    """
    events: list[dict[str, Any]] = []

    async def on_progress(event: dict[str, Any]) -> None:
        events.append(event)

    result = await orchestrator.execute(
        execution_id="test-exec-attachment",
        question="Summarize the attachment.",
        time_budget_minutes=3,
        on_progress=on_progress,
        attachment_context="<<<UNTRUSTED_WEB_CONTENT title=User attachment: notes.txt>>>\nhello\n<<<END_UNTRUSTED_WEB_CONTENT>>>",
    )

    assert result.status == "completed"
    activities = [
        e["data"].get("activity", "")
        for e in events
        if e["event_type"] == "agent.status"
    ]
    assert any("attached file context" in activity for activity in activities)


async def test_workspace_events_published_during_run(
    orchestrator: Orchestrator,
) -> None:
    seen: list[WorkspaceEvent] = []

    async def listener(event: WorkspaceEvent) -> None:
        seen.append(event)

    execution_id = "test-exec-workspace"
    workspace.subscribe(execution_id, listener)
    try:
        result = await orchestrator.execute(
            execution_id=execution_id,
            question="What is the mock answer?",
            time_budget_minutes=3,
        )
    finally:
        workspace.cleanup(execution_id)

    assert result.status == "completed"
    solutions = [e for e in seen if e.event_type == EventType.SOLUTION]
    assert len(solutions) >= 2
    assert {e.agent_id for e in solutions} == {"agent_01", "agent_02"}


async def test_hung_planner_falls_back_to_heuristic(
    orchestrator: Orchestrator, monkeypatch: Any
) -> None:
    """A planner call past its bound completes via heuristic (never failed).

    Regression: timeout-cancellation escaped plan()'s never-raises contract
    as an empty TimeoutError and failed the run. The orchestrator now
    substitutes the zero-call heuristic instead.
    """
    import src.orchestration.orchestrator as orch_module

    monkeypatch.setattr(orch_module, "PLANNER_CALL_SECONDS", 1)

    class _HangingPlanner(MockProvider):
        async def generate(self, messages, **kwargs):
            if self.select_script_key(messages) == "plan":
                await asyncio.sleep(5)
            return await super().generate(messages, **kwargs)

    providers = list(orchestrator.router._providers.values())
    hanging = _HangingPlanner(provider_name="mock-a")
    hanging._scripts = dict(providers[0]._scripts)
    orchestrator.router._providers["mock-a"] = hanging

    result = await orchestrator.execute(
        execution_id="test-exec-hung-planner",
        question="What is the mock answer?",
        time_budget_minutes=3,
    )
    assert result.status == "completed"
    assert result.answer != ""
    plan_calls = [c for c in hanging.calls if c.get("script_key") == "plan"]
    # At most one planner attempt: the hung call is cancelled mid-flight
    # (it may never reach the mock's call log) and never retried.
    assert len(plan_calls) <= 1


async def test_synthesizer_timeout_falls_back_to_second_provider(
    orchestrator: Orchestrator,
) -> None:
    """If the primary synthesizer hangs, SynthesizerAgent falls back to another provider."""
    import json

    class _HangingSynth(MockProvider):
        async def generate(
            self, messages: list[ChatMessage], **kwargs: Any
        ) -> ProviderResponse:
            if self.select_script_key(messages) == "synthesize":
                await asyncio.sleep(5)
            return await super().generate(messages, **kwargs)

    providers = list(orchestrator.router._providers.values())
    first_name = providers[0].provider_name
    second_provider = providers[1]
    hanging = _HangingSynth(provider_name=first_name)
    hanging._scripts = dict(providers[0]._scripts)
    orchestrator.router._providers[first_name] = hanging

    from src.agents.base_agent import AgentOutput
    from src.agents.synthesizer import SynthesizerAgent
    from tests.conftest import MockAssignment

    def _fallback_for(
        decision: RoutingDecision, error: Exception
    ) -> MockAssignment | None:
        if decision.provider_name == second_provider.provider_name:
            return None
        return MockAssignment(
            provider=second_provider,
            model=second_provider.get_available_models()[0],
            provider_name=second_provider.provider_name,
            role="synthesizer",
            family="mock-alt",
        )

    orchestrator.router.fallback_for = _fallback_for  # type: ignore[attr-defined]
    synth_decision = orchestrator.router.route("synthesizer")

    synth = SynthesizerAgent(
        agent_id="agent_synth",
        provider=synth_decision.provider,
        model=synth_decision.model,
        router=orchestrator.router,
        routing=synth_decision,
        family=synth_decision.family,
    )
    sample_output = AgentOutput(
        agent_id="agent_01",
        agent_type="solver",
        position=json.dumps({"position": "781"}),
        reasoning_summary="Added the four integers.",
        confidence=0.95,
        confidence_raw=0.95,
    )
    res = await synth.synthesize(
        question="1+5+768+7=?",
        agent_outputs=[sample_output],
        consensus_score=0.9,
        debate_rounds=1,
        providers_used=["mock-a", "mock-b"],
        attempt_timeout_s=0.1,
    )
    assert "FINAL MOCK ANSWER" in res.position
    assert res.provider != first_name


async def test_synthesizer_total_timeout_rescues_strongest_team_output(
    orchestrator: Orchestrator, monkeypatch: Any
) -> None:
    """When every synthesizer attempt times out, orchestrator returns the strongest team position."""
    import src.orchestration.time_controller as tc_mod

    monkeypatch.setattr(tc_mod, "SYNTH_TIMEOUT_FLOOR_S", 0.2)
    # Force remaining() right around synthesis time by giving zero synthesis timeout floor
    monkeypatch.setattr(tc_mod.Deadline, "synthesis_timeout", lambda self: 0.2)

    class _AllSynthHang(MockProvider):
        async def generate(
            self, messages: list[ChatMessage], **kwargs: Any
        ) -> ProviderResponse:
            if self.select_script_key(messages) == "synthesize":
                await asyncio.sleep(5)
            return await super().generate(messages, **kwargs)

    for pid, prov in list(orchestrator.router._providers.items()):
        wrapped = _AllSynthHang(provider_name=prov.provider_name)
        wrapped._scripts = dict(prov._scripts)
        orchestrator.router._providers[pid] = wrapped

    result = await orchestrator.execute(
        execution_id="test-exec-synth-rescue",
        question="What is the mock answer?",
        time_budget_minutes=3,
    )
    assert result.status == "completed"
    assert result.answer != ""
    assert (
        "completed team position with the highest calibrated confidence"
        in result.answer
    )
    assert any("Synthesis timed out" in w for w in (result.warnings or []))


async def test_low_complexity_unanimous_skips_redundant_debate(
    orchestrator: Orchestrator,
) -> None:
    """Low-complexity arithmetic skips planner LLM call and redundant debate."""
    for prov in orchestrator.router._providers.values():
        prov._scripts["solver"] = {
            **prov._scripts["solver"],
            "position": "1 + 2 + 567 = 570",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "disagrees_with": [],
        }
        prov._scripts["critic"] = {
            **prov._scripts["critic"],
            "position": "The sum is 570.",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "disagrees_with": [],
        }

    result = await orchestrator.execute(
        execution_id="test-exec-low-fast",
        question="1+2+567=?",
        time_budget_minutes=3,
    )
    assert result.status == "completed"
    assert result.debate_rounds == 1
    # 0 planner + 2 Round-1 agents + 1 synthesizer = 3 LLM calls total.
    assert sum(len(p.calls) for p in orchestrator.router._providers.values()) == 3
    assert result.answer != ""


async def test_low_complexity_mutual_support_stops_at_round_2(
    orchestrator: Orchestrator,
) -> None:
    """When Round 1 declines fast-finish (e.g. comma formatting), mutual support in Round 2 exits."""
    for prov in orchestrator.router._providers.values():
        prov._scripts["solver"] = {
            **prov._scripts["solver"],
            "position": "1635 + 76 = 1,711",
            "confidence": 0.95,
            "evidence": [],
            "sources": [],
            "supports": ["agent_02"],
            "disagrees_with": [],
        }
        prov._scripts["critic"] = {
            **prov._scripts["critic"],
            "position": "1635 + 76 = 1711",
            "confidence": 0.95,
            "evidence": [],
            "sources": [],
            "supports": ["agent_01"],
            "disagrees_with": [],
        }

    result = await orchestrator.execute(
        execution_id="test-exec-low-r2-stop",
        question="1635+76=?",
        time_budget_minutes=5,
    )
    assert result.status == "completed"
    assert result.debate_rounds == 2
    assert result.answer != ""


async def test_single_family_outputs_cap_high_confidence_in_answer_and_event(
    orchestrator: Orchestrator,
) -> None:
    """Single-family outputs must cap High -> Moderate in both markdown and completion event."""
    from types import SimpleNamespace

    from src.providers.mock_provider import MockProvider

    # Two distinct providers so routing diversity passes, both serving the same family.
    orchestrator.router._providers = {
        "pa": MockProvider(provider_name="pa"),
        "pb": MockProvider(provider_name="pb"),
    }
    for prov in orchestrator.router._providers.values():
        prov._scripts["solver"] = {
            **prov._scripts["solver"],
            "position": "3 + 4 = 7",
            "confidence": 0.95,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }
        prov._scripts["critic"] = {
            **prov._scripts["critic"],
            "position": "3 + 4 = 7",
            "confidence": 0.95,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }

    def _same_family_route(
        team_spec: list[dict[str, str]],
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int | None = None,
        allowed_families: list[str] | None = None,
    ) -> SimpleNamespace:
        decisions = [
            SimpleNamespace(
                provider=orchestrator.router._providers["pa"],
                provider_name="pa",
                model="solo-a",
                family="gpt-oss",
                role=spec.get("agent_type", "solver"),
                reason="test single-family assignment",
            )
            if idx == 0
            else SimpleNamespace(
                provider=orchestrator.router._providers["pb"],
                provider_name="pb",
                model="solo-b",
                family="gpt-oss",
                role=spec.get("agent_type", "critic"),
                reason="test single-family assignment",
            )
            for idx, spec in enumerate(team_spec)
        ]
        return SimpleNamespace(
            decisions=decisions,
            degraded=False,
            warnings=[],
            families=["gpt-oss"],
        )

    orchestrator.router.route_team = _same_family_route  # type: ignore[method-assign]
    orchestrator.router.route_synthesizer = lambda *args, **kwargs: SimpleNamespace(  # type: ignore[method-assign]
        provider=orchestrator.router._providers["pa"],
        provider_name="pa",
        model="solo-a",
        family="gpt-oss",
        role="synthesizer",
        reason="test synth",
    )

    events: list[dict] = []

    async def _collect(event: dict) -> None:
        events.append(event)

    result = await orchestrator.execute(
        execution_id="test-exec-single-family-cap",
        question="3+4=?",
        time_budget_minutes=5,
        on_progress=_collect,
    )
    assert result.status == "completed"
    assert result.consensus_score >= 0.80
    assert "**Confidence: Moderate**" in result.answer
    assert "**Confidence: High**" not in result.answer
    completed = [e for e in events if e["event_type"] == "execution.completed"]
    assert len(completed) == 1
    assert completed[0]["data"]["confidence_label"] == "medium"
    assert any("confidence reduced from High to Moderate" in w for w in result.warnings)


async def test_failed_synthesis_provider_excluded_from_attribution(
    orchestrator: Orchestrator,
) -> None:
    """When synthesis fails on a distinct provider, it must not be credited anywhere."""
    from types import SimpleNamespace

    from src.providers.mock_provider import MockProvider

    mock_a = MockProvider(provider_name="mock-a")
    mock_b = MockProvider(provider_name="mock-b")
    mock_c = MockProvider(provider_name="mock-c")
    orchestrator.router._providers = {
        "mock-a": mock_a,
        "mock-b": mock_b,
        "mock-c": mock_c,
    }
    for prov in (mock_a, mock_b, mock_c):
        prov._scripts["solver"] = {
            **prov._scripts["solver"],
            "position": "2 + 2 = 4",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }
        prov._scripts["critic"] = {
            **prov._scripts["critic"],
            "position": "2 + 2 = 4",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }

    def _route_team(
        team_spec: list[dict[str, str]],
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int | None = None,
        allowed_families: list[str] | None = None,
    ) -> SimpleNamespace:
        decisions = [
            SimpleNamespace(
                provider=mock_a if idx % 2 == 0 else mock_b,
                provider_name="mock-a" if idx % 2 == 0 else "mock-b",
                model="model-a" if idx % 2 == 0 else "model-b",
                family="gemini" if idx % 2 == 0 else "llama",
                role=spec.get("agent_type", "solver"),
                reason="test team assignment",
            )
            for idx, spec in enumerate(team_spec)
        ]
        return SimpleNamespace(
            decisions=decisions,
            degraded=False,
            warnings=[],
            families=["gemini", "llama"],
        )

    async def _fail_synth(*args: Any, **kwargs: Any) -> NoReturn:
        raise TimeoutError("mock-c timed out")

    orig_route = orchestrator.router.route

    def _route_with_synth_c(*args: Any, **kwargs: Any) -> Any:
        if kwargs.get("agent_type") == "synthesizer":
            return SimpleNamespace(
                provider=mock_c,
                provider_name="mock-c",
                model="model-c",
                family="qwen",
                role="synthesizer",
                reason="test synth on mock-c",
            )
        return orig_route(*args, **kwargs)

    orchestrator.router.route_team = _route_team  # type: ignore[method-assign]
    orchestrator.router.route = _route_with_synth_c  # type: ignore[method-assign]
    mock_c.generate = _fail_synth  # type: ignore[method-assign]

    events: list[dict] = []

    async def _collect(event: dict) -> None:
        events.append(event)

    result = await orchestrator.execute(
        execution_id="test-exec-synth-fail-attribution",
        question="2+2=?",
        time_budget_minutes=5,
        on_progress=_collect,
    )
    assert result.status == "completed"
    assert "mock-c" not in result.providers_used
    assert set(result.providers_used).issubset({"mock-a", "mock-b"})
    assert "mock-a" in result.providers_used

    completed = [e for e in events if e["event_type"] == "execution.completed"]
    assert len(completed) == 1
    assert completed[0]["data"]["providers_used"] == result.providers_used

    footer = result.answer.rsplit("🤖", 1)[-1]
    assert "Mock-C" not in footer
    assert "mock-c" not in footer.lower()
    for prov in result.providers_used:
        assert prov.title() in footer

    assert any("synthesis" in w.lower() for w in result.warnings)


async def test_successful_synthesis_provider_included_in_attribution(
    orchestrator: Orchestrator,
) -> None:
    """When synthesis succeeds on a distinct provider, it IS credited everywhere."""
    from types import SimpleNamespace

    from src.providers.mock_provider import MockProvider

    mock_a = MockProvider(provider_name="mock-a")
    mock_b = MockProvider(provider_name="mock-b")
    mock_c = MockProvider(provider_name="mock-c")
    orchestrator.router._providers = {
        "mock-a": mock_a,
        "mock-b": mock_b,
        "mock-c": mock_c,
    }
    for prov in (mock_a, mock_b, mock_c):
        prov._scripts["solver"] = {
            **prov._scripts["solver"],
            "position": "2 + 2 = 4",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }
        prov._scripts["critic"] = {
            **prov._scripts["critic"],
            "position": "2 + 2 = 4",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }

    def _route_team(
        team_spec: list[dict[str, str]],
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int | None = None,
        allowed_families: list[str] | None = None,
    ) -> SimpleNamespace:
        decisions = [
            SimpleNamespace(
                provider=mock_a if idx % 2 == 0 else mock_b,
                provider_name="mock-a" if idx % 2 == 0 else "mock-b",
                model="model-a" if idx % 2 == 0 else "model-b",
                family="gemini" if idx % 2 == 0 else "llama",
                role=spec.get("agent_type", "solver"),
                reason="test team assignment",
            )
            for idx, spec in enumerate(team_spec)
        ]
        return SimpleNamespace(
            decisions=decisions,
            degraded=False,
            warnings=[],
            families=["gemini", "llama"],
        )

    orig_route = orchestrator.router.route

    def _route_with_synth_c(*args: Any, **kwargs: Any) -> Any:
        if kwargs.get("agent_type") == "synthesizer":
            return SimpleNamespace(
                provider=mock_c,
                provider_name="mock-c",
                model="model-c",
                family="qwen",
                role="synthesizer",
                reason="test synth on mock-c",
            )
        return orig_route(*args, **kwargs)

    orchestrator.router.route_team = _route_team  # type: ignore[method-assign]
    orchestrator.router.route = _route_with_synth_c  # type: ignore[method-assign]

    events: list[dict] = []

    async def _collect(event: dict) -> None:
        events.append(event)

    result = await orchestrator.execute(
        execution_id="test-exec-synth-ok-attribution",
        question="2+2=?",
        time_budget_minutes=5,
        on_progress=_collect,
    )
    assert result.status == "completed"
    assert "mock-c" in result.providers_used

    completed = [e for e in events if e["event_type"] == "execution.completed"]
    assert len(completed) == 1
    assert completed[0]["data"]["providers_used"] == result.providers_used

    footer = result.answer.rsplit("🤖", 1)[-1]
    assert "Mock-C" in footer
    for prov in result.providers_used:
        assert prov.title() in footer


async def test_failed_and_fallback_synthesis_sync_routing_state(
    orchestrator: Orchestrator,
) -> None:
    """Failed synthesis records failed outcome; in-place fallback syncs routing."""
    from types import SimpleNamespace

    from src.providers.errors import ProviderDown
    from src.providers.mock_provider import MockProvider

    mock_a = MockProvider(provider_name="mock-a")
    mock_b = MockProvider(provider_name="mock-b")
    mock_c = MockProvider(provider_name="mock-c")
    mock_d = MockProvider(provider_name="mock-d")
    orchestrator.router._providers = {
        "mock-a": mock_a,
        "mock-b": mock_b,
        "mock-c": mock_c,
        "mock-d": mock_d,
    }

    def _route_team(
        team_spec: list[dict[str, str]],
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int | None = None,
        allowed_families: list[str] | None = None,
    ) -> SimpleNamespace:
        decisions = [
            SimpleNamespace(
                provider=mock_a if idx % 2 == 0 else mock_b,
                provider_name="mock-a" if idx % 2 == 0 else "mock-b",
                model="model-a" if idx % 2 == 0 else "model-b",
                family="gemini" if idx % 2 == 0 else "llama",
                role=spec.get("agent_type", "solver"),
                reason="team",
            )
            for idx, spec in enumerate(team_spec)
        ]
        return SimpleNamespace(
            decisions=decisions,
            degraded=False,
            warnings=[],
            families=["gemini", "llama"],
        )

    orig_route = orchestrator.router.route

    def _route_synth(*args: Any, **kwargs: Any) -> Any:
        if kwargs.get("agent_type") == "synthesizer":
            return SimpleNamespace(
                provider=mock_c,
                provider_name="mock-c",
                model="model-c",
                family="qwen",
                role="synthesizer",
                reason="initial synth",
            )
        return orig_route(*args, **kwargs)

    async def _fail_down(*args: Any, **kwargs: Any) -> Any:
        raise ProviderDown("mock-c", "synth down")

    orchestrator.router.route_team = _route_team  # type: ignore[method-assign]
    orchestrator.router.route = _route_synth  # type: ignore[method-assign]
    mock_c.generate = _fail_down  # type: ignore[method-assign]

    # Case 1: no fallback -> failed outcome recorded on synthesizer.
    orchestrator.router.fallback_for = lambda *args, **kwargs: None  # type: ignore[method-assign]
    failed_res = await orchestrator.execute(
        execution_id="test-exec-synth-outcome-fail",
        question="2+2=?",
        time_budget_minutes=5,
    )
    synth_active = next(
        e for e in failed_res.active_assignments if e["agent_type"] == "synthesizer"
    )
    synth_info = next(e for e in failed_res.routing if e["agent_type"] == "synthesizer")
    assert synth_active["attempt_outcome"] == "failed"
    assert synth_info["attempt_outcome"] == "failed"
    assert synth_info["provenance_source"] == "assigned_only"

    # Case 2: in-place fallback -> routing & active_assignments reflect fallback.
    def _synth_fb(decision: Any, error: Exception, **kwargs: Any) -> Any:
        if getattr(decision, "role", "") == "synthesizer":
            return SimpleNamespace(
                provider=mock_d,
                provider_name="mock-d",
                model="model-d",
                family="mistral",
                role="synthesizer",
                reason="fallback synth",
            )
        return None

    orchestrator.router.fallback_for = _synth_fb  # type: ignore[method-assign]
    ok_res = await orchestrator.execute(
        execution_id="test-exec-synth-outcome-fb",
        question="2+2=?",
        time_budget_minutes=5,
    )
    synth_active_fb = next(
        e for e in ok_res.active_assignments if e["agent_type"] == "synthesizer"
    )
    synth_info_fb = next(e for e in ok_res.routing if e["agent_type"] == "synthesizer")
    assert synth_active_fb["provider_name"] == "mock-d"
    assert synth_active_fb["model"] == "model-d"
    assert synth_active_fb["family"] == "mistral"
    assert synth_active_fb["reason"] == "fallback synth"
    assert synth_active_fb["attempt_outcome"] == "fallback_success"
    assert synth_info_fb["provider_name"] == "mock-d"
    assert synth_info_fb["family"] == "mistral"


async def test_synthesizer_unusable_fallback_preserves_failed_outcome() -> None:
    """A schema-valid unusable reply from the synthesizer fallback stays 'failed'."""
    import json
    from types import SimpleNamespace

    from src.agents.base_agent import FAILED_POSITION
    from src.agents.synthesizer import SynthesizerAgent
    from src.providers.base import ProviderResponse
    from src.providers.errors import ProviderDown

    class _DownProvider:
        provider_name = "pa"

        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            raise ProviderDown("pa", "503 unavailable")

    class _UnusableProvider:
        provider_name = "pb"

        async def generate(self, *args: Any, **kwargs: Any) -> ProviderResponse:
            return ProviderResponse(
                content=json.dumps(
                    {
                        "position": FAILED_POSITION,
                        "reasoning_summary": "placeholder",
                        "confidence": 0.2,
                    }
                ),
                model="m-b",
                provider="pb",
                input_tokens=1,
                output_tokens=1,
                total_tokens=2,
            )

    fb_decision = SimpleNamespace(
        provider=_UnusableProvider(),
        provider_name="pb",
        model="m-b",
        family="mistral",
        role="synthesizer",
        reason="fallback",
    )
    router = SimpleNamespace(fallback_for=lambda *args, **kwargs: fb_decision)
    synth = SynthesizerAgent(
        agent_id="synth_1",
        provider=_DownProvider(),  # type: ignore[arg-type]
        model="m-a",
        router=router,
        routing=SimpleNamespace(
            provider_name="pa",
            model="m-a",
            family="llama",
            role="synthesizer",
            reason="primary",
        ),
        family="llama",
    )
    result = await synth.synthesize("Q?", [], 0.5, 0)
    assert result.outcome == "failed"
    assert result.position == FAILED_POSITION


async def test_unusable_synthesis_reply_falls_back_to_strongest_team_output(
    orchestrator: Orchestrator,
) -> None:
    """An unusable synthesis reply triggers the strongest-output fallback instead
    of composing FAILED_POSITION as a completed answer."""
    from src.agents.base_agent import FAILED_POSITION

    for prov in orchestrator.router._providers.values():
        prov._scripts["solver"] = {
            **prov._scripts["solver"],
            "position": "Strong completed solver position.",
            "confidence": 0.9,
        }
        prov._scripts["synthesize"] = {
            "position": FAILED_POSITION,
            "reasoning_summary": "placeholder",
            "confidence": 0.2,
            "evidence": [],
            "sources": [],
            "remaining_uncertainty": [],
        }

    result = await orchestrator.execute(
        execution_id="test-exec-synth-unusable-fallback",
        question="What is the best option?",
        time_budget_minutes=3,
    )
    assert result.status == "completed"
    assert FAILED_POSITION not in result.answer
    assert "Strong completed solver position." in result.answer
    assert (
        "completed team position with the highest calibrated confidence"
        in result.answer
    )
    assert any("Synthesis failed" in w for w in (result.warnings or []))
    synth_active = next(
        e for e in result.active_assignments if e["agent_type"] == "synthesizer"
    )
    assert synth_active["attempt_outcome"] == "failed"
    synth_call = next(c for c in result.call_log if c["stage"] == "synthesis")
    assert synth_call["ok"] is False


async def test_unusable_synthesis_fallback_attributes_actual_provider_and_model(
    orchestrator: Orchestrator,
) -> None:
    """When synthesis falls back on validation and returns an unusable reply,
    the failed synthesis call is attributed to the actual fallback provider/model,
    the answer still uses the strongest team position, and failed providers stay
    excluded from successful-provider attribution."""
    import json
    from types import SimpleNamespace

    from src.agents.base_agent import FAILED_POSITION
    from src.providers.base import ProviderResponse
    from src.providers.mock_provider import MockProvider

    mock_a = MockProvider(provider_name="mock-a")
    mock_b = MockProvider(provider_name="mock-b")
    mock_c = MockProvider(
        provider_name="mock-c", always_fail={"synthesize": "malformed"}
    )
    mock_d = MockProvider(provider_name="mock-d")
    orchestrator.router._providers = {
        "mock-a": mock_a,
        "mock-b": mock_b,
        "mock-c": mock_c,
        "mock-d": mock_d,
    }
    for prov in (mock_a, mock_b):
        prov._scripts["solver"] = {
            **prov._scripts["solver"],
            "position": "Strong completed solver position.",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }
        prov._scripts["critic"] = {
            **prov._scripts["critic"],
            "position": "Strong completed solver position.",
            "confidence": 0.9,
            "evidence": [],
            "sources": [],
            "supports": [],
            "disagrees_with": [],
        }

    async def _unusable_fallback_generate(
        *args: Any, **kwargs: Any
    ) -> ProviderResponse:
        return ProviderResponse(
            content=json.dumps(
                {
                    "position": FAILED_POSITION,
                    "reasoning_summary": "placeholder",
                    "confidence": 0.2,
                    "evidence": [],
                    "sources": [],
                    "remaining_uncertainty": [],
                }
            ),
            model="model-d-resolved",
            provider="mock-d",
            input_tokens=11,
            output_tokens=7,
            total_tokens=18,
        )

    mock_d.generate = _unusable_fallback_generate  # type: ignore[method-assign]

    def _route_team(
        team_spec: list[dict[str, str]],
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int | None = None,
        allowed_families: list[str] | None = None,
    ) -> SimpleNamespace:
        decisions = [
            SimpleNamespace(
                provider=mock_a if idx % 2 == 0 else mock_b,
                provider_name="mock-a" if idx % 2 == 0 else "mock-b",
                model="model-a" if idx % 2 == 0 else "model-b",
                family="gemini" if idx % 2 == 0 else "llama",
                role=spec.get("agent_type", "solver"),
                reason="team",
            )
            for idx, spec in enumerate(team_spec)
        ]
        return SimpleNamespace(
            decisions=decisions,
            degraded=False,
            warnings=[],
            families=["gemini", "llama"],
        )

    orig_route = orchestrator.router.route

    def _route_synth(*args: Any, **kwargs: Any) -> Any:
        if kwargs.get("agent_type") == "synthesizer":
            return SimpleNamespace(
                provider=mock_c,
                provider_name="mock-c",
                model="model-c",
                family="qwen",
                role="synthesizer",
                reason="initial synth",
            )
        return orig_route(*args, **kwargs)

    def _synth_fb(decision: Any, error: Exception, **kwargs: Any) -> Any:
        if getattr(decision, "role", "") == "synthesizer":
            return SimpleNamespace(
                provider=mock_d,
                provider_name="mock-d",
                model="model-d",
                family="mistral",
                role="synthesizer",
                reason="validation fallback synth",
            )
        return None

    orchestrator.router.route_team = _route_team  # type: ignore[method-assign]
    orchestrator.router.route = _route_synth  # type: ignore[method-assign]
    orchestrator.router.fallback_for = _synth_fb  # type: ignore[method-assign]

    result = await orchestrator.execute(
        execution_id="test-exec-synth-unusable-fb-meta",
        question="What is the best option?",
        time_budget_minutes=3,
    )
    assert result.status == "completed"
    assert FAILED_POSITION not in result.answer
    assert "Strong completed solver position." in result.answer
    assert "mock-c" not in result.providers_used
    assert "mock-d" not in result.providers_used
    footer = result.answer.rsplit("🤖", 1)[-1].lower()
    assert "mock-c" not in footer
    assert "mock-d" not in footer

    synth_call = next(c for c in result.call_log if c["stage"] == "synthesis")
    assert synth_call["ok"] is False
    assert synth_call["provider"] == "mock-d"
    assert synth_call["model"] == "model-d-resolved"
    assert synth_call["family"] == "mistral"
    assert synth_call["total_tokens"] > 0
    assert result.total_tokens == sum(c["total_tokens"] for c in result.call_log)
    synth_active = next(
        e for e in result.active_assignments if e["agent_type"] == "synthesizer"
    )
    assert synth_active["attempt_outcome"] == "failed"


async def test_unusable_synthesis_reply_without_valid_outputs_fails_run(
    orchestrator: Orchestrator,
) -> None:
    """When valid_outputs is empty, an unusable synthesis reply re-raises and
    fails the run instead of completing with FAILED_POSITION."""
    from unittest.mock import patch

    from src.agents.base_agent import FAILED_POSITION

    events: list[dict[str, Any]] = []

    async def on_progress(event: dict[str, Any]) -> None:
        events.append(event)

    for prov in orchestrator.router._providers.values():
        prov._scripts["synthesize"] = {
            "position": FAILED_POSITION,
            "reasoning_summary": "placeholder",
            "confidence": 0.2,
            "evidence": [],
            "sources": [],
            "remaining_uncertainty": [],
        }

    with patch(
        "src.orchestration.orchestrator._summarize_team_outcomes",
        return_value=([], [], [], True),
    ):
        result = await orchestrator.execute(
            execution_id="test-exec-synth-unusable-no-valid-outputs",
            question="What is the best option?",
            time_budget_minutes=3,
            on_progress=on_progress,
        )

    assert result.status == "failed"
    assert FAILED_POSITION not in result.answer
    assert any(
        e["event_type"] == "execution.failed_partial"
        and e["data"].get("status") == "failed"
        for e in events
    )


async def test_adversarial_round_records_failed_attempt_outcome(
    orchestrator: Orchestrator,
) -> None:
    """_run_adversarial_round marks critic failed on TimeoutError and Exception."""
    from types import SimpleNamespace

    from unittest.mock import patch

    import pytest

    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.budget_controller import BudgetController
    from src.providers.mock_provider import MockProvider

    p_a = MockProvider(provider_name="mock-a")
    manager = AgentManager(SimpleNamespace(), "exec-adv-fail")
    critic = manager._instantiate(
        {"agent_type": "critic", "role_description": "c"},
        SimpleNamespace(
            provider=p_a,
            provider_name="mock-a",
            model="m-a",
            family="llama",
            role="critic",
            reason="primary",
        ),
        agent_id="agent_critic",
    )

    class _Engine:
        def __init__(self, exc: Exception) -> None:
            self._exc = exc

        async def adversarial_round(self, *args: Any, **kwargs: Any) -> Any:
            raise self._exc

    async def _noop_emit(*args: Any, **kwargs: Any) -> None:
        return None

    with (
        patch(
            "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
            return_value=critic,
        ),
        pytest.raises(TimeoutError),
    ):
        await orchestrator._run_adversarial_round(
            _Engine(TimeoutError("adv timeout")),
            [critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )
    assert manager._latest_attempt_outcome["agent_critic"] == "failed"

    manager.record_attempt_outcome("agent_critic", "not_run")
    with patch(
        "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
        return_value=critic,
    ):
        res = await orchestrator._run_adversarial_round(
            _Engine(ValueError("adv boom")),
            [critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )
    assert res is None
    assert manager._latest_attempt_outcome["agent_critic"] == "failed"


async def test_adversarial_round_none_does_not_mark_critic_failed(
    orchestrator: Orchestrator,
) -> None:
    """None return from adversarial_round returns None without marking critic failed."""
    from types import SimpleNamespace
    from unittest.mock import patch

    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.budget_controller import BudgetController
    from src.providers.mock_provider import MockProvider

    p_a = MockProvider(provider_name="mock-a")
    manager = AgentManager(SimpleNamespace(), "exec-adv-none")
    critic = manager._instantiate(
        {"agent_type": "critic", "role_description": "c"},
        SimpleNamespace(
            provider=p_a,
            provider_name="mock-a",
            model="m-a",
            family="llama",
            role="critic",
            reason="primary",
        ),
        agent_id="agent_critic",
    )
    manager.record_attempt_outcome("agent_critic", "primary_success")

    class _NoneEngine:
        async def adversarial_round(self, *args: Any, **kwargs: Any) -> Any:
            return None

    async def _noop_emit(*args: Any, **kwargs: Any) -> None:
        return None

    with patch(
        "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
        return_value=critic,
    ):
        res = await orchestrator._run_adversarial_round(
            _NoneEngine(),
            [critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )
    assert res is None
    assert manager._latest_attempt_outcome["agent_critic"] == "primary_success"


async def test_failed_and_cancelled_execution_preserve_routing(
    orchestrator: Orchestrator,
) -> None:
    """Failed and cancelled returns still expose routing/active_assignments."""
    import asyncio
    from unittest.mock import patch

    with patch(
        "src.orchestration.agent_manager.AgentManager.run_all_independent",
        side_effect=RuntimeError("boom after create"),
    ):
        failed = await orchestrator.execute(
            execution_id="test-exec-fail-routing",
            question="2+2=?",
            time_budget_minutes=5,
        )
    assert failed.status == "failed"
    assert len(failed.routing) > 0
    assert len(failed.active_assignments) > 0

    with patch(
        "src.orchestration.agent_manager.AgentManager.run_all_independent",
        side_effect=asyncio.CancelledError(),
    ):
        cancelled = await orchestrator.execute(
            execution_id="test-exec-cancel-routing",
            question="2+2=?",
            time_budget_minutes=5,
        )
    assert cancelled.status == "cancelled"
    assert len(cancelled.routing) > 0
    assert len(cancelled.active_assignments) > 0


async def test_adversarial_round_failure_clears_inflight_critic_reservation(
    orchestrator: Orchestrator,
) -> None:
    """Timeout, exception, cancel, or None from adversarial_round clears critic reservation."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import patch

    import pytest

    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.budget_controller import BudgetController
    from src.providers.mock_provider import MockProvider

    p_a = MockProvider(provider_name="mock-a")
    p_b = MockProvider(provider_name="mock-b")
    manager = AgentManager(SimpleNamespace(), "exec-adv-inflight-clear")
    solver = manager._instantiate(
        {"agent_type": "solver", "role_description": "s"},
        SimpleNamespace(
            provider=p_a,
            provider_name="mock-a",
            model="m-a",
            family="gemini",
            role="solver",
            reason="primary",
        ),
        agent_id="agent_solver",
    )
    critic = manager._instantiate(
        {"agent_type": "critic", "role_description": "c"},
        SimpleNamespace(
            provider=p_b,
            provider_name="mock-b",
            model="m-b",
            family="llama",
            role="critic",
            reason="primary",
        ),
        agent_id="agent_critic",
    )
    manager._sync_family_exclusions()

    async def _noop_emit(*args: Any, **kwargs: Any) -> None:
        return None

    class _ReservingEngine:
        def __init__(self, outcome: BaseException | None) -> None:
            self._outcome = outcome

        async def adversarial_round(self, *args: Any, **kwargs: Any) -> Any:
            manager._record_inflight_fallback("critic", "agent_critic", "qwen")
            assert "qwen" in solver._forbid_families
            if self._outcome is not None:
                raise self._outcome
            return None

    with (
        patch(
            "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
            return_value=critic,
        ),
        pytest.raises(TimeoutError),
    ):
        await orchestrator._run_adversarial_round(
            _ReservingEngine(TimeoutError("timeout")),
            [solver, critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )
    assert manager._inflight_critic_families == {}
    assert "qwen" not in solver._forbid_families

    with patch(
        "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
        return_value=critic,
    ):
        res = await orchestrator._run_adversarial_round(
            _ReservingEngine(ValueError("eval failed")),
            [solver, critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )
    assert res is None
    assert manager._inflight_critic_families == {}
    assert "qwen" not in solver._forbid_families

    with (
        patch(
            "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
            return_value=critic,
        ),
        pytest.raises(asyncio.CancelledError),
    ):
        await orchestrator._run_adversarial_round(
            _ReservingEngine(asyncio.CancelledError()),
            [solver, critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )
    assert manager._inflight_critic_families == {}
    assert "qwen" not in solver._forbid_families

    with patch(
        "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
        return_value=critic,
    ):
        res = await orchestrator._run_adversarial_round(
            _ReservingEngine(None),
            [solver, critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )
    assert res is None
    assert manager._inflight_critic_families == {}
    assert "qwen" not in solver._forbid_families


async def test_cancelled_direct_rounds_record_not_run_and_preserve_prior_provenance(
    orchestrator: Orchestrator,
) -> None:
    """Cancelled adversarial and debate rounds record not_run without losing earlier provenance."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import patch

    import pytest

    from src.orchestration.agent_manager import AgentManager
    from src.orchestration.budget_controller import BudgetController
    from src.orchestration.consensus import ConsensusReport
    from src.providers.mock_provider import MockProvider

    # 1. Adversarial round cancellation after a prior completed contribution.
    p_a = MockProvider(provider_name="mock-a")
    manager = AgentManager(SimpleNamespace(), "exec-adv-cancel")
    critic = manager._instantiate(
        {"agent_type": "critic", "role_description": "c"},
        SimpleNamespace(
            provider=p_a,
            provider_name="mock-a",
            model="m-a",
            family="llama",
            role="critic",
            reason="primary",
        ),
        agent_id="agent_critic",
    )
    critic.last_output_provenance = {
        "provider_name": "mock-a",
        "model": "m-a",
        "family": "llama",
        "outcome": "primary_success",
    }
    manager.record_attempt_outcome("agent_critic", "primary_success")

    class _CancelEngine:
        async def adversarial_round(self, *args: Any, **kwargs: Any) -> Any:
            raise asyncio.CancelledError()

    async def _noop_emit(*args: Any, **kwargs: Any) -> None:
        return None

    with (
        patch(
            "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
            return_value=critic,
        ),
        pytest.raises(asyncio.CancelledError),
    ):
        await orchestrator._run_adversarial_round(
            _CancelEngine(),
            [critic],
            "Q?",
            [],
            5,
            BudgetController(5),
            _noop_emit,
            agent_manager=manager,
        )

    info = manager.get_agent_info()
    assert len(info) == 1
    assert info[0]["attempt_outcome"] == "not_run"
    assert info[0]["provenance_source"] == "historical_completed"
    assert info[0]["model"] == "m-a"
    assert info[0]["provider_name"] == "mock-a"

    # 1b. Adversarial strike cancelled while delivering completed=1 still syncs
    # the fallback output and clears the in-flight reservation.
    from src.agents.base_agent import AgentOutput

    p_fb = MockProvider(provider_name="mock-fb")
    fb_manager = AgentManager(SimpleNamespace(), "exec-adv-cancel-completed")
    fb_critic = fb_manager._instantiate(
        {"agent_type": "critic", "role_description": "c"},
        SimpleNamespace(
            provider=p_a,
            provider_name="mock-a",
            model="m-a",
            family="llama",
            role="critic",
            reason="primary",
        ),
        agent_id="agent_critic_fb",
    )
    fb_manager._record_inflight_fallback("critic", fb_critic.agent_id, "gemini")
    fb_critic.last_output_provenance = {
        "provider_name": p_fb.provider_name,
        "model": "m-fb",
        "family": "gemini",
        "outcome": "fallback_success",
    }
    fb_output = AgentOutput(
        agent_id=fb_critic.agent_id,
        agent_type="critic",
        position="substantive adversarial challenge",
        reasoning_summary="checked assumptions",
        confidence=0.8,
        confidence_raw=0.8,
        provider=p_fb.provider_name,
        model="m-fb",
        family="gemini",
        outcome="fallback_success",
    )

    class _CompletedEngine:
        async def adversarial_round(self, *args: Any, **kwargs: Any) -> Any:
            return [fb_output], SimpleNamespace()

    sending_completed = asyncio.Event()

    async def _block_on_completed(counts: dict[str, int]) -> None:
        if counts.get("completed"):
            sending_completed.set()
            await asyncio.sleep(30)

    with patch(
        "src.orchestration.consensus.ConsensusEngine.select_adversarial_critic",
        return_value=fb_critic,
    ):
        strike_task = asyncio.create_task(
            orchestrator._run_adversarial_round(
                _CompletedEngine(),
                [fb_critic],
                "Q?",
                [
                    AgentOutput(
                        agent_id="agent_solver",
                        agent_type="solver",
                        position="solver answer",
                        confidence=0.8,
                        family="qwen",
                        outcome="primary_success",
                    )
                ],
                5,
                BudgetController(5),
                _noop_emit,
                agent_manager=fb_manager,
                on_critique_activity=_block_on_completed,
            )
        )
        await asyncio.wait_for(sending_completed.wait(), timeout=2)
        strike_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await strike_task

    assert fb_critic.agent_id not in fb_manager._inflight_critic_families
    assert fb_manager._produced_critic_families[fb_critic.agent_id] == "gemini"
    fb_info = fb_manager.get_agent_info()
    assert fb_info[0]["attempt_outcome"] == "fallback_success"

    # 2. Debate round cancellation during execute() after independent solve succeeded.
    forced_debate = ConsensusReport(
        score=0.3,
        decision="DEBATE",
        reason="open disagreement",
        factors={"agreement": 0.5, "contradiction_ratio": 0.5},
        open_disagreements=[{"agent_id": "agent_01", "disagrees_with": ["agent_02"]}],
        new_info_rate=1.0,
        agreement_count=0,
        disagreement_count=1,
        average_confidence=0.6,
        round_number=1,
    )
    with (
        patch(
            "src.orchestration.consensus.ConsensusEngine.evaluate",
            return_value=forced_debate,
        ),
        patch(
            "src.orchestration.debate.DebateManager.run_debate_round",
            side_effect=asyncio.CancelledError(),
        ),
    ):
        cancelled = await orchestrator.execute(
            execution_id="test-exec-debate-cancel",
            question="Should we adopt microservices or a modular monolith?",
            time_budget_minutes=5,
        )
    assert cancelled.status == "cancelled"
    assert len(cancelled.routing) > 0
    for entry in cancelled.routing:
        assert entry["attempt_outcome"] == "not_run"
        assert entry["provenance_source"] == "historical_completed"
        assert entry["model"]
        assert entry["provider_name"]


async def test_partial_debate_cancellation_preserves_completed_agent_outcome(
    orchestrator: Orchestrator,
) -> None:
    """When one debate critique settles before cancel, only pending agents become not_run."""
    from unittest.mock import patch

    from src.agents.base_agent import AgentOutput
    from src.orchestration.consensus import ConsensusReport
    from src.orchestration.debate import DebateManager

    forced_debate = ConsensusReport(
        score=0.3,
        decision="DEBATE",
        reason="open disagreement",
        factors={"agreement": 0.5, "contradiction_ratio": 0.5},
        open_disagreements=[{"agent_id": "agent_01", "disagrees_with": ["agent_02"]}],
        new_info_rate=1.0,
        agreement_count=0,
        disagreement_count=1,
        average_confidence=0.6,
        round_number=1,
    )
    first_settled = asyncio.Event()
    blocker = asyncio.Event()
    completed_ids: list[str] = []
    pending_ids: list[str] = []
    real_run_debate = DebateManager.run_debate_round

    async def _fake_agent_critique(
        self: DebateManager,
        agent: Any,
        question: str,
        others: list[AgentOutput],
        round_number: int,
        timeout_s: float | None = None,
        attachment_context: str = "",
    ) -> AgentOutput:
        if not completed_ids:
            completed_ids.append(agent.agent_id)
            prov_name = agent.provider.provider_name
            out = AgentOutput(
                agent_id=agent.agent_id,
                agent_type=agent.agent_type,
                position=f"Debate position from {agent.agent_id}",
                reasoning_summary="Completed before cancel.",
                confidence=0.8,
                confidence_raw=0.8,
                provider=prov_name,
                model=agent.model,
                family=agent.family,
                outcome="primary_success",
            )
            agent.last_output_provenance = {
                "provider_name": prov_name,
                "model": agent.model,
                "family": agent.family,
                "outcome": "primary_success",
            }
            return out
        pending_ids.append(agent.agent_id)
        await blocker.wait()
        raise AssertionError("unreachable")

    async def _fake_timed_run(
        agent: Any,
        question: str,
        timeout_s: float | None,
        attachment_context: str = "",
    ) -> AgentOutput:
        pending_ids.append(agent.agent_id)
        await blocker.wait()
        raise AssertionError("unreachable")

    async def _wrapping_run_debate(
        self: DebateManager, *args: Any, **kwargs: Any
    ) -> list[AgentOutput]:
        orig_cb = kwargs.get("on_agent_settled")

        def _cb(agent: Any, outcome: Any) -> None:
            if orig_cb is not None:
                orig_cb(agent, outcome)
            if agent.agent_id in completed_ids:
                first_settled.set()

        kwargs["on_agent_settled"] = _cb
        return await real_run_debate(self, *args, **kwargs)

    with (
        patch(
            "src.orchestration.consensus.ConsensusEngine.evaluate",
            return_value=forced_debate,
        ),
        patch.object(DebateManager, "_agent_critique", _fake_agent_critique),
        patch.object(DebateManager, "_timed_run", staticmethod(_fake_timed_run)),
        patch.object(DebateManager, "run_debate_round", _wrapping_run_debate),
    ):
        task = asyncio.create_task(
            orchestrator.execute(
                execution_id="test-exec-debate-partial-cancel",
                question="Should we adopt microservices or a modular monolith?",
                time_budget_minutes=5,
            )
        )
        await asyncio.wait_for(first_settled.wait(), timeout=5.0)
        task.cancel()
        cancelled = await task

    assert cancelled.status == "cancelled"
    assert len(completed_ids) == 1
    assert len(pending_ids) >= 1
    by_id = {entry["agent_id"]: entry for entry in cancelled.routing}
    done_entry = by_id[completed_ids[0]]
    assert done_entry["attempt_outcome"] == "primary_success"
    assert done_entry["provenance_source"] == "latest_attempt"
    for pid in pending_ids:
        pending_entry = by_id[pid]
        assert pending_entry["attempt_outcome"] == "not_run"
        assert pending_entry["provenance_source"] == "historical_completed"
        assert pending_entry["model"]
        assert pending_entry["provider_name"]


async def test_debate_unusable_reply_records_tokens_and_budget(
    orchestrator: Orchestrator,
) -> None:
    """Unusable debate replies record tokens and a single failed call-log entry."""
    from unittest.mock import patch

    from src.agents.base_agent import FAILED_POSITION, AgentOutput, BaseAgent
    from src.orchestration.consensus import ConsensusReport

    unusable_id: str | None = None

    async def _critique(self: BaseAgent, *args: Any, **kwargs: Any) -> AgentOutput:
        nonlocal unusable_id
        prov_name = getattr(getattr(self, "provider", None), "provider_name", "pa")
        if unusable_id is None:
            unusable_id = self.agent_id
            return AgentOutput(
                agent_id=self.agent_id,
                agent_type=self.agent_type,
                position=FAILED_POSITION,
                reasoning_summary="empty output",
                confidence=0.1,
                family=self.family,
                provider=prov_name,
                model=self.model,
                input_tokens=40_000,
                output_tokens=6_000,
                tokens_used=46_000,
                outcome="failed",
            )
        return AgentOutput(
            agent_id=self.agent_id,
            agent_type=self.agent_type,
            position=f"Valid critique from {self.agent_id}",
            reasoning_summary="valid",
            confidence=0.8,
            family=self.family,
            provider=prov_name,
            model=self.model,
            input_tokens=60,
            output_tokens=40,
            tokens_used=100,
            outcome="primary_success",
        )

    eval_flags: list[tuple[int, bool, bool, bool]] = []

    def _evaluate(
        outputs: Any,
        round_number: int = 0,
        force_finalize: bool = False,
        time_for_round: bool = True,
        quota_ok: bool = True,
        **kwargs: Any,
    ) -> ConsensusReport:
        eval_flags.append((round_number, force_finalize, time_for_round, quota_ok))
        decision = (
            "FINALIZE"
            if (force_finalize or not quota_ok or not time_for_round)
            else "DEBATE"
        )
        return ConsensusReport(
            score=0.3,
            decision=decision,
            reason="budget check" if decision == "FINALIZE" else "open disagreement",
            factors={"agreement": 0.5, "contradiction_ratio": 0.5},
            open_disagreements=[
                {"agent_id": "agent_01", "disagrees_with": ["agent_02"]}
            ],
            new_info_rate=1.0,
            agreement_count=0,
            disagreement_count=1,
            average_confidence=0.6,
            round_number=round_number,
        )

    # Use the 5-min tier (max_debate_rounds=3) while keeping the 50k cap so the
    # token cap, not the round limit or deadline, stops the debate after round 2.
    with (
        patch.object(BaseAgent, "critique", _critique),
        patch(
            "src.orchestration.consensus.ConsensusEngine.evaluate",
            side_effect=_evaluate,
        ),
        patch(
            "src.orchestration.budget_controller.BudgetController.token_cap_for_tier",
            return_value=50_000,
        ),
    ):
        result = await orchestrator.execute(
            execution_id="test-exec-debate-unusable-tokens",
            question="Should we adopt microservices or a modular monolith?",
            time_budget_minutes=5,
        )

    assert result.status == "completed"
    assert unusable_id is not None
    failed_calls = [
        c
        for c in result.call_log
        if c["stage"] == "debate" and c["agent_id"] == unusable_id
    ]
    assert len(failed_calls) == 1
    assert failed_calls[0]["ok"] is False
    assert failed_calls[0]["input_tokens"] == 40_000
    assert failed_calls[0]["output_tokens"] == 6_000
    assert failed_calls[0]["total_tokens"] == 46_000
    assert result.total_tokens == sum(c["total_tokens"] for c in result.call_log)
    # Round 1 allowed debate; round 2 hit the 45k token cap while time remained.
    assert eval_flags[0] == (1, False, True, True)
    assert eval_flags[-1] == (2, True, True, False)
    assert result.debate_rounds == 2


async def test_synthesis_failure_without_valid_outputs_records_failed_outcome(
    orchestrator: Orchestrator,
) -> None:
    """When synthesis fails with no valid_outputs, report failed and latest routing."""
    from types import SimpleNamespace
    from unittest.mock import patch

    import src.orchestration.orchestrator as orch_mod
    from src.agents.synthesizer import SynthesizerAgent
    from src.providers.errors import ProviderDown

    async def _fail_synth(self: SynthesizerAgent, *args: Any, **kwargs: Any) -> Any:
        self.model = "m-fb"
        self._routing = SimpleNamespace(
            provider_name="pb",
            model="m-fb",
            family="mistral",
            role="synthesizer",
            reason="fallback",
        )
        raise ProviderDown("pb", "503 unavailable")

    real_summarize = orch_mod._summarize_team_outcomes
    summarize_calls = 0

    def _summarize_empty_at_synth(agents: Any, outputs: Any) -> Any:
        nonlocal summarize_calls
        summarize_calls += 1
        valid, missing, outcomes, has_solver = real_summarize(agents, outputs)
        # Call 1 evaluates Round 1; call 2 enters Phase 6 synthesis.
        if summarize_calls == 2:
            return ([], missing, outcomes, has_solver)
        return (valid, missing, outcomes, has_solver)

    with (
        patch.object(SynthesizerAgent, "synthesize", _fail_synth),
        patch.object(orch_mod.BudgetController, "can_debate", lambda _self: False),
        patch.object(
            orch_mod, "_summarize_team_outcomes", side_effect=_summarize_empty_at_synth
        ),
    ):
        result = await orchestrator.execute(
            execution_id="test-exec-synth-empty-valid",
            question="What is the best option?",
            time_budget_minutes=3,
        )

    assert summarize_calls == 2
    assert result.status == "failed"
    synth_routing = next(r for r in result.routing if r["agent_type"] == "synthesizer")
    synth_active = next(
        a for a in result.active_assignments if a["agent_type"] == "synthesizer"
    )
    assert synth_routing["attempt_outcome"] == "failed"
    assert synth_active["attempt_outcome"] == "failed"
    assert synth_routing["assigned_model"] == "m-fb"
    assert synth_routing["assigned_reason"] == "fallback"
    assert synth_active["model"] == "m-fb"


async def test_adversarial_timeout_emits_breaker_trip(
    orchestrator: Orchestrator,
) -> None:
    """A breaker trip triggered by an adversarial TimeoutError is emitted before exit."""
    from unittest.mock import patch

    from src.orchestration.circuit_breaker import CircuitBreaker
    from src.orchestration.consensus import ConsensusEngine, ConsensusReport

    events: list[dict[str, Any]] = []

    async def _collect(event: dict[str, Any]) -> None:
        events.append(event)

    def _eval_adv(
        outputs: Any,
        round_number: int = 0,
        allow_adversarial: bool = True,
        **kwargs: Any,
    ) -> ConsensusReport:
        return ConsensusReport(
            score=0.9,
            decision="ADVERSARIAL" if allow_adversarial else "FINALIZE",
            reason="force strike" if allow_adversarial else "done",
            factors={"agreement": 1.0, "contradiction_ratio": 0.0},
            open_disagreements=[],
            new_info_rate=0.0,
            agreement_count=len(outputs),
            disagreement_count=0,
            average_confidence=0.9,
            round_number=round_number,
        )

    async def _adv_timeout(
        self: ConsensusEngine, critic: Any, *args: Any, **kwargs: Any
    ) -> Any:
        raise TimeoutError("strike timed out")

    real_record_failure = CircuitBreaker.record_failure

    def _trip_on_first_failure(self: CircuitBreaker, model: str, role: str) -> bool:
        self.threshold = 1
        return real_record_failure(self, model, role)

    with (
        patch.object(
            ConsensusEngine,
            "select_adversarial_critic",
            staticmethod(lambda critics, outputs: critics[0]),
        ),
        patch.object(ConsensusEngine, "evaluate", side_effect=_eval_adv),
        patch.object(ConsensusEngine, "adversarial_round", _adv_timeout),
        patch.object(CircuitBreaker, "record_failure", _trip_on_first_failure),
    ):
        result = await orchestrator.execute(
            execution_id="test-exec-adv-timeout-breaker",
            question="Should we ship now?",
            time_budget_minutes=5,
            on_progress=_collect,
        )

    assert result.status == "completed"
    assert any(
        e.get("event_type") == "agent.status"
        and "Circuit breaker OPEN" in str((e.get("data") or {}).get("activity", ""))
        for e in events
    )
