"""Issue #182: authoritative consensus factors and critique telemetry (offline)."""

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest
from pydantic import ValidationError

from src.agents.base_agent import FAILED_POSITION, AgentOutput
from src.api.events import (
    ConsensusUpdatedPayload,
    CritiqueActivityPayload,
    ExecutionCompletedPayload,
)
from src.orchestration.budget_controller import BudgetController
from src.orchestration.consensus import ConsensusEngine
from src.orchestration.debate import DebateManager
from src.orchestration.orchestrator import Orchestrator


def _output(agent_id: str, position: str = "Answer") -> AgentOutput:
    return AgentOutput(
        agent_id=agent_id,
        agent_type="solver",
        position=position,
        confidence=0.8,
        provider="mock",
        model="m",
        family=f"fam-{agent_id}",
    )


class _Agent:
    """Debate participant whose critique follows one scripted behavior."""

    agent_type = "critic"
    model = "m"
    provider = SimpleNamespace(provider_name="mock")

    def __init__(self, agent_id: str, behavior: str = "ok") -> None:
        self.agent_id = agent_id
        self.family = f"family-of-{agent_id}"
        self.behavior = behavior

    async def critique(
        self, question: str, others: list, round_number: int
    ) -> AgentOutput:
        if self.behavior == "raise":
            raise RuntimeError("provider down")
        if self.behavior == "hang":
            await asyncio.sleep(30)
        if self.behavior == "sentinel":
            return _output(self.agent_id, FAILED_POSITION)
        return _output(self.agent_id, "Reviewed")

    async def run(self, question: str, context: dict | None = None) -> AgentOutput:
        return _output(self.agent_id, "Solo")


async def _debate(agents: list[_Agent], outputs: list[AgentOutput]) -> list[dict]:
    reports: list[dict] = []

    async def record(counts: dict) -> None:
        reports.append(counts)

    await DebateManager("exec-critique").run_debate_round(
        agents, outputs, "Q?", 2, timeout_s=0.2, on_critique_activity=record
    )
    return reports


# ── Debate rounds ──────────────────────────────────────────────────


async def test_debate_reports_attempts_then_outcomes() -> None:
    agents = [_Agent("a"), _Agent("b")]
    started, finished = await _debate(agents, [_output("a"), _output("b")])
    assert started == {
        "attempted": 2,
        "completed": 0,
        "failed": 0,
        "independent_reruns": 0,
    }
    assert finished == {**started, "completed": 2}


@pytest.mark.parametrize("behavior", ["raise", "hang", "sentinel"])
async def test_failed_critique_is_not_reported_as_completed(behavior: str) -> None:
    """Errors, timeouts and returned error placeholders are all failures."""
    agents = [_Agent("a"), _Agent("b", behavior)]
    _, finished = await _debate(agents, [_output("a"), _output("b")])
    assert finished["attempted"] == 2
    assert (finished["completed"], finished["failed"]) == (1, 1)


async def test_independent_rerun_is_not_a_critique() -> None:
    """Only b has a valid answer, so b has no peer to review and re-runs alone."""
    outputs = [_output("a", FAILED_POSITION), _output("b")]
    _, finished = await _debate([_Agent("a"), _Agent("b")], outputs)
    assert finished == {
        "attempted": 1,
        "completed": 1,
        "failed": 0,
        "independent_reruns": 1,
    }


async def test_cancel_during_the_started_report_leaves_no_critique_running() -> None:
    """A cancel while the started event is being sent must end the round at once."""
    sending = asyncio.Event()

    async def blocked_send(counts: dict) -> None:
        sending.set()
        await asyncio.sleep(30)

    calls: list[str] = []

    class _Recording(_Agent):
        async def critique(
            self, question: str, others: list, round_number: int
        ) -> AgentOutput:
            calls.append(self.agent_id)
            await asyncio.sleep(5)
            return _output(self.agent_id)

    debate = asyncio.create_task(
        DebateManager("exec-cancel").run_debate_round(
            [_Recording("a"), _Recording("b")],
            [_output("a"), _output("b")],
            "Q?",
            2,
            on_critique_activity=blocked_send,
        )
    )
    await sending.wait()
    await asyncio.sleep(0)
    debate.cancel()
    done, _ = await asyncio.wait({debate}, timeout=1)
    assert done, "cancellation waited for critiques to finish"
    assert debate.cancelled()
    assert calls == []


# ── Adversarial strike ─────────────────────────────────────────────


async def _strike(critic: _Agent, outputs: list[AgentOutput]) -> list[dict]:
    reports: list[dict] = []

    async def record(counts: dict) -> None:
        reports.append(counts)

    async def emit_event(event_type: Any, payload: dict) -> None:
        return None

    try:
        await Orchestrator()._run_adversarial_round(
            ConsensusEngine(),
            [critic],
            "Q?",
            outputs,
            1,
            BudgetController(3),
            emit_event,
            timeout_s=0.2,
            on_critique_activity=record,
        )
    except TimeoutError:
        assert critic.behavior == "hang"
    return reports


@pytest.mark.parametrize(
    ("behavior", "completed", "failed"),
    [("ok", 1, 0), ("raise", 0, 1), ("hang", 0, 1), ("sentinel", 0, 1)],
)
async def test_adversarial_strike_reports_its_outcome(
    behavior: str, completed: int, failed: int
) -> None:
    started, finished = await _strike(_Agent("critic", behavior), [_output("a")])
    assert (started["attempted"], started["completed"], started["failed"]) == (1, 0, 0)
    assert finished["attempted"] == 1
    assert (finished["completed"], finished["failed"]) == (completed, failed)


async def test_adversarial_strike_without_peers_reports_nothing() -> None:
    assert await _strike(_Agent("critic"), [_output("critic")]) == []


# ── Event contract ─────────────────────────────────────────────────


def test_critique_outcomes_cannot_exceed_attempts() -> None:
    with pytest.raises(ValidationError):
        CritiqueActivityPayload(round=2, attempted=1, completed=1, failed=1)


def test_older_events_without_the_new_fields_stay_valid() -> None:
    consensus = ConsensusUpdatedPayload(
        score=0.5, new_info_rate=0.0, decision="DEBATE", reason="r", round=1
    )
    assert consensus.factors is None
    # None (not recorded) must stay distinct from [] (no critique round ran).
    assert ExecutionCompletedPayload().critique_activity is None


# ── Full runs ──────────────────────────────────────────────────────


async def _run(
    orchestrator: Orchestrator, question: str, solver: str, critic: str
) -> list[dict]:
    for provider in orchestrator.router._providers.values():
        for role, position, peer in (
            ("solver", solver, "agent_02"),
            ("critic", critic, "agent_01"),
        ):
            provider._scripts[role] = {
                **provider._scripts[role],
                "position": position,
                "confidence": 0.95,
                "evidence": [],
                "sources": [],
                "supports": [peer],
                "disagrees_with": [],
            }
    events: list[dict] = []

    async def on_progress(event: dict) -> None:
        events.append(event)

    result = await orchestrator.execute(
        execution_id="test-critique-telemetry",
        question=question,
        time_budget_minutes=5,
        on_progress=on_progress,
    )
    assert result.status == "completed"
    return events


def _data(events: list[dict], event_type: str) -> list[dict]:
    return [e["data"] for e in events if e["event_type"] == event_type]


async def test_run_reports_engine_factors_and_critiques(
    orchestrator: Orchestrator, monkeypatch: pytest.MonkeyPatch
) -> None:
    reports = []
    evaluate = ConsensusEngine.evaluate

    def spy(self: ConsensusEngine, *args: Any, **kwargs: Any) -> Any:
        reports.append(evaluate(self, *args, **kwargs))
        return reports[-1]

    monkeypatch.setattr(ConsensusEngine, "evaluate", spy)
    events = await _run(
        orchestrator, "1635+76=?", "1635 + 76 = 1,711", "1635 + 76 = 1711"
    )

    updates = _data(events, "consensus.updated")
    weighted = [u for u in updates if u["score_basis"] == "weighted"]
    assert [u["factors"] for u in weighted] == [r.factors for r in reports]
    for update in weighted:
        factors, weights = update["factors"], update["weights"]
        assert update["score"] == pytest.approx(
            factors["agreement"] * weights["agreement"]
            + factors["calibrated_confidence"] * weights["confidence"]
            + factors["evidence_quality"] * weights["evidence"]
            + (1 - factors["contradiction_ratio"]) * weights["contradiction"]
            + factors["stability"] * weights["stability"]
        )
    # No sources were needed or used, so the final score is a different blend
    # and must say so instead of claiming to be the weighted sum.
    assert updates[-1]["score_basis"] == "no_sources"
    assert updates[-1]["factors"] == reports[-1].factors

    # Two agents reviewed each other and no disagreement was ever opened.
    assert _data(events, "disagreement.opened") == []
    finished = {
        "round": 2,
        "kind": "debate",
        "attempted": 2,
        "completed": 2,
        "failed": 0,
        "independent_reruns": 0,
    }
    assert _data(events, "critique.activity") == [
        {**finished, "completed": 0},
        finished,
    ]
    assert _data(events, "execution.completed")[0]["critique_activity"] == [finished]


async def test_final_basis_is_reported_even_when_the_score_is_unchanged(
    orchestrator: Orchestrator, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both formulas can give the same number; the explanation must still match."""
    monkeypatch.setattr(
        "src.orchestration.orchestrator.effective_consensus_score",
        lambda report, **_: report.score,
    )
    events = await _run(
        orchestrator, "1+2+567=?", "1 + 2 + 567 = 570", "The sum is 570."
    )
    first, final = _data(events, "consensus.updated")
    assert final["score"] == first["score"]
    assert (first["score_basis"], final["score_basis"]) == ("weighted", "no_sources")


async def test_run_without_debate_records_that_no_critique_ran(
    orchestrator: Orchestrator,
) -> None:
    events = await _run(
        orchestrator, "1+2+567=?", "1 + 2 + 567 = 570", "The sum is 570."
    )
    assert _data(events, "critique.activity") == []
    assert _data(events, "execution.completed")[0]["critique_activity"] == []
