"""Issue #182: authoritative consensus factors and critique telemetry (offline)."""

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from src.agents.base_agent import FAILED_POSITION, AgentOutput
import src.api.run as run_mod
from src.api.events import (
    ConsensusUpdatedPayload,
    CritiqueActivityPayload,
    ExecutionCompletedPayload,
)
from src.orchestration.budget_controller import BudgetController
from src.orchestration.circuit_breaker import cross_run_health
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
    """The counts when the round started and when it ended."""
    reports: list[dict] = []

    async def record(counts: dict) -> None:
        reports.append(counts)

    manager = DebateManager("exec-critique")
    await manager.run_debate_round(
        agents, outputs, "Q?", 2, timeout_s=0.2, on_critique_activity=record
    )
    return [reports[0], manager.last_critique_activity]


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


async def test_each_critique_is_reported_as_it_ends() -> None:
    """A client that leaves mid-round already has the outcomes up to then."""
    gates = {name: asyncio.Event() for name in ("a", "b", "c")}
    reported = asyncio.Event()
    reports: list[tuple[int, int]] = []

    class _Gated(_Agent):
        async def critique(
            self, question: str, others: list, round_number: int
        ) -> AgentOutput:
            await gates[self.agent_id].wait()
            return await super().critique(question, others, round_number)

    async def record(counts: dict) -> None:
        reports.append((counts["completed"], counts["failed"]))
        reported.set()

    manager = DebateManager("exec-each")
    round_task = asyncio.create_task(
        manager.run_debate_round(
            [_Gated("a"), _Gated("b", "raise"), _Gated("c")],
            [_output("a"), _output("b"), _output("c")],
            "Q?",
            2,
            on_critique_activity=record,
        )
    )
    for gate in gates.values():
        await asyncio.wait_for(reported.wait(), timeout=2)
        reported.clear()
        gate.set()
    await asyncio.wait_for(round_task, timeout=2)
    # The last outcome is part of the final counts, which the caller reports.
    assert reports == [(0, 0), (1, 0), (1, 1)]
    final = manager.last_critique_activity
    assert (final["completed"], final["failed"]) == (2, 1)


async def test_last_critique_is_reported_while_a_solo_rerun_continues() -> None:
    """Only b has a valid answer: a reviews it, and b re-runs alone."""
    reports: list[int] = []
    critique_reported = asyncio.Event()

    class _SlowRerun(_Agent):
        async def run(self, question: str, context: dict | None = None) -> AgentOutput:
            await asyncio.wait_for(critique_reported.wait(), timeout=2)
            return await super().run(question, context)

    async def record(counts: dict) -> None:
        reports.append(counts["completed"])
        if counts["completed"]:
            critique_reported.set()

    await DebateManager("exec-solo").run_debate_round(
        [_Agent("a"), _SlowRerun("b")],
        [_output("a", FAILED_POSITION), _output("b")],
        "Q?",
        2,
        on_critique_activity=record,
    )
    assert reports == [0, 1]


async def test_cancel_while_publishing_keeps_later_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The successful result is published first; the failure must not be lost."""
    failed: list[str] = []
    publishing = asyncio.Event()

    async def blocked_publish(event: Any) -> None:
        publishing.set()
        await asyncio.sleep(30)

    monkeypatch.setattr("src.orchestration.debate.workspace.publish", blocked_publish)
    round_task = asyncio.create_task(
        DebateManager("exec-publish").run_debate_round(
            [_Agent("ok"), _Agent("down", "raise")],
            [_output("ok"), _output("down")],
            "Q?",
            2,
            on_agent_failed=lambda agent: failed.append(agent.agent_id),
        )
    )
    await asyncio.wait_for(publishing.wait(), timeout=2)
    round_task.cancel()
    await asyncio.wait({round_task}, timeout=1)
    assert round_task.cancelled()
    assert failed == ["down"]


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


async def test_cancel_during_the_started_report_stops_the_critiques() -> None:
    """Reported attempts really began, and a cancel stops them at once."""
    sending = asyncio.Event()

    async def blocked_send(counts: dict) -> None:
        sending.set()
        await asyncio.sleep(30)

    calls: list[str] = []
    stopped: list[str] = []

    class _Recording(_Agent):
        async def critique(
            self, question: str, others: list, round_number: int
        ) -> AgentOutput:
            calls.append(self.agent_id)
            try:
                await asyncio.sleep(5)
            except asyncio.CancelledError:
                stopped.append(self.agent_id)
                raise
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
    assert calls == stopped == ["a", "b"]


async def test_cancel_mid_round_keeps_failures_that_already_happened() -> None:
    """Ended calls keep their outcome; the one stopped by the cancel has none."""
    failed: list[str] = []
    both_ended = asyncio.Event()

    async def on_activity(counts: dict) -> None:
        if counts["completed"] and counts["failed"]:
            both_ended.set()

    manager = DebateManager("exec-mid")
    round_task = asyncio.create_task(
        manager.run_debate_round(
            [_Agent("down", "raise"), _Agent("slow", "hang"), _Agent("ok")],
            [_output("down"), _output("slow"), _output("ok")],
            "Q?",
            2,
            on_agent_failed=lambda agent: failed.append(agent.agent_id),
            on_critique_activity=on_activity,
        )
    )
    await asyncio.wait_for(both_ended.wait(), timeout=10)
    round_task.cancel()
    await asyncio.wait({round_task}, timeout=1)
    assert round_task.cancelled()
    assert failed == ["down"]
    assert manager.last_critique_activity == {
        "attempted": 3,
        "completed": 1,
        "failed": 1,
        "independent_reruns": 0,
    }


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


class _SignallingEngine(ConsensusEngine):
    """Says when the strike has ended, whatever its outcome."""

    def __init__(self) -> None:
        super().__init__()
        self.strike_ended = asyncio.Event()

    async def adversarial_round(self, *args: Any, **kwargs: Any) -> Any:
        try:
            return await super().adversarial_round(*args, **kwargs)
        finally:
            self.strike_ended.set()


async def _cancel_when_set(run: asyncio.Task, sending: asyncio.Event) -> None:
    await asyncio.wait_for(sending.wait(), timeout=10)
    run.cancel()
    await asyncio.wait({run}, timeout=10)
    assert run.done()


async def test_cancel_during_the_strike_report_stops_the_strike() -> None:
    stopped = asyncio.Event()
    sending = asyncio.Event()

    async def blocked_send(counts: dict) -> None:
        sending.set()
        await asyncio.sleep(30)

    class _SlowCritic(_Agent):
        async def critique(
            self, question: str, others: list, round_number: int
        ) -> AgentOutput:
            try:
                await asyncio.sleep(30)
            finally:
                stopped.set()
            return _output(self.agent_id)

    async def emit_event(event_type: Any, payload: dict) -> None:
        return None

    run = asyncio.create_task(
        Orchestrator()._run_adversarial_round(
            ConsensusEngine(),
            [_SlowCritic("critic")],
            "Q?",
            [_output("a")],
            1,
            BudgetController(3),
            emit_event,
            on_critique_activity=blocked_send,
        )
    )
    await _cancel_when_set(run, sending)
    assert run.cancelled()
    assert stopped.is_set()


async def test_strike_timeout_does_not_wait_for_a_blocked_report(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("src.orchestration.orchestrator.PROGRESS_SEND_SECONDS", 0.05)
    reports: list[dict] = []

    async def blocked_send(counts: dict) -> None:
        reports.append(counts)
        await asyncio.sleep(30)

    async def emit_event(event_type: Any, payload: dict) -> None:
        return None

    strike = Orchestrator()._run_adversarial_round(
        ConsensusEngine(),
        [_Agent("critic", "hang")],
        "Q?",
        [_output("a")],
        1,
        BudgetController(3),
        emit_event,
        timeout_s=0.05,
        on_critique_activity=blocked_send,
    )
    async with asyncio.timeout(2) as guard:
        with pytest.raises(TimeoutError):
            await strike
    assert not guard.expired()
    assert [r["failed"] for r in reports] == [0, 1]


@pytest.mark.parametrize("blocked_on", ["attempted", "failed"])
async def test_strike_failure_survives_a_cancel_while_sending(blocked_on: str) -> None:
    """The failure is kept whether the first or the final event is blocked."""
    recorded: list[tuple[str, str]] = []
    sending = asyncio.Event()
    engine = _SignallingEngine()

    async def blocked_send(counts: dict) -> None:
        if counts[blocked_on]:
            await engine.strike_ended.wait()
            sending.set()
            await asyncio.sleep(30)

    class _DownCritic(_Agent):
        async def critique(
            self, question: str, others: list, round_number: int
        ) -> AgentOutput:
            raise ConnectionError("provider down")

    async def emit_event(event_type: Any, payload: dict) -> None:
        return None

    breaker = SimpleNamespace(record_failure=lambda *pair: recorded.append(pair))
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(
            "src.orchestration.agent_manager.RETRYABLE_ERRORS", (ConnectionError,)
        )
        patch.setattr(
            "src.orchestration.circuit_breaker.cross_run_health", lambda: breaker
        )
        run = asyncio.create_task(
            Orchestrator()._run_adversarial_round(
                engine,
                [_DownCritic("critic")],
                "Q?",
                [_output("a")],
                1,
                BudgetController(3),
                emit_event,
                agent_manager=SimpleNamespace(breaker=breaker),
                on_critique_activity=blocked_send,
            )
        )
        await _cancel_when_set(run, sending)
    # Once for this run and once for the memory shared across runs.
    assert recorded == [("m", "critic"), ("m", "critic")]


@pytest.mark.parametrize(
    ("behavior", "completed", "failed"),
    [("ok", 1, 0), ("raise", 0, 1), ("sentinel", 0, 1), ("hang", 0, 1)],
)
async def test_cancel_after_the_strike_ended_keeps_its_outcome(
    behavior: str, completed: int, failed: int
) -> None:
    """The run is cancelled while the outcome waits for the started report."""
    reports: list[dict] = []
    sending = asyncio.Event()
    engine = _SignallingEngine()

    async def blocked_start(counts: dict) -> None:
        reports.append(counts)
        if len(reports) == 1:
            await engine.strike_ended.wait()
            sending.set()
            await asyncio.sleep(30)

    async def emit_event(event_type: Any, payload: dict) -> None:
        return None

    run = asyncio.create_task(
        Orchestrator()._run_adversarial_round(
            engine,
            [_Agent("critic", behavior)],
            "Q?",
            [_output("a")],
            1,
            BudgetController(3),
            emit_event,
            timeout_s=0.02,
            on_critique_activity=blocked_start,
        )
    )
    await _cancel_when_set(run, sending)
    assert run.cancelled()
    assert [(r["completed"], r["failed"]) for r in reports] == [
        (0, 0),
        (completed, failed),
    ]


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


@pytest.fixture()
def orchestrator(mock_router: Any) -> Orchestrator:
    """Full-run telemetry tests expect solver and critic on distinct families."""
    from dataclasses import replace

    orig_route = mock_router.route

    def _route_distinct_critic(agent_type: str, *args: Any, **kwargs: Any) -> Any:
        decision = orig_route(agent_type, *args, **kwargs)
        if agent_type == "critic":
            return replace(decision, family="mock-critic")
        return decision

    mock_router.route = _route_distinct_critic
    orch = Orchestrator()
    orch.router = mock_router  # type: ignore[assignment]
    return orch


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


async def test_debate_failures_are_recorded_before_their_event_is_sent(
    orchestrator: Orchestrator, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cancelling while the event is being sent must not lose the failures."""
    recorded: list[tuple[str, str]] = []
    sending = asyncio.Event()
    health = cross_run_health()

    async def failing_critique(self: DebateManager, *args: Any) -> AgentOutput:
        raise RuntimeError("provider down")

    monkeypatch.setattr(DebateManager, "_agent_critique", failing_critique)
    monkeypatch.setattr(health, "record_failure", lambda *pair: recorded.append(pair))
    # Thin evidence makes round 2 a debate.
    for provider in orchestrator.router._providers.values():
        for role in ("solver", "critic"):
            provider._scripts[role] = {
                **provider._scripts[role],
                "position": f"{role} view",
                "confidence": 0.5,
                "evidence": [],
                "sources": [],
                "supports": [],
                "disagrees_with": [],
            }

    async def on_progress(event: dict) -> None:
        if event["event_type"] == "critique.activity" and event["data"]["failed"]:
            sending.set()
            await asyncio.sleep(30)

    run = asyncio.create_task(
        orchestrator.execute(
            execution_id="test-debate-failure-record",
            question="1635+76=?",
            time_budget_minutes=5,
            on_progress=on_progress,
        )
    )
    await _cancel_when_set(run, sending)
    assert len(recorded) == 2


async def test_cancelled_run_reports_critiques_that_had_finished(
    orchestrator: Orchestrator, monkeypatch: pytest.MonkeyPatch
) -> None:
    one_finished = asyncio.Event()

    async def one_hangs(
        self: DebateManager, agent: Any, question: str, *args: Any
    ) -> AgentOutput:
        if agent.agent_id == "agent_02":
            await asyncio.sleep(30)
        return _output(agent.agent_id)

    monkeypatch.setattr(DebateManager, "_agent_critique", one_hangs)
    for provider in orchestrator.router._providers.values():
        for role in ("solver", "critic"):
            provider._scripts[role] = {
                **provider._scripts[role],
                "position": f"{role} view",
                "confidence": 0.5,
                "evidence": [],
                "sources": [],
                "supports": [],
                "disagrees_with": [],
            }
    events: list[dict] = []

    async def on_progress(event: dict) -> None:
        events.append(event)
        if event["event_type"] == "critique.activity" and event["data"]["completed"]:
            one_finished.set()

    run = asyncio.create_task(
        orchestrator.execute(
            execution_id="test-cancelled-critiques",
            question="1635+76=?",
            time_budget_minutes=5,
            on_progress=on_progress,
        )
    )
    # Stop in the web app closes the stream, so nothing sent after the cancel
    # arrives: the outcome must already have been reported by then.
    await asyncio.wait_for(one_finished.wait(), timeout=10)
    sent_before_cancel = _data(events, "critique.activity")
    await _cancel_when_set(run, one_finished)
    final = _data(events, "critique.activity")[-1]
    assert (final["attempted"], final["completed"], final["failed"]) == (2, 1, 0)
    assert sent_before_cancel[-1] == final
    # Reported before the run ends, so clients still apply it.
    names = [e["event_type"] for e in events]
    assert names.index("execution.cancelled") > names.index("critique.activity") + 1


async def test_web_stop_delivers_an_outcome_that_was_not_sent_yet(
    orchestrator: Orchestrator, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A critique ends, and Stop arrives before its event reaches the browser."""
    entry = run_mod._RunEntry(run_id="run-stop", created_at=run_mod._now(), ip="ip")
    monkeypatch.setattr(run_mod, "_runs", {"run-stop": entry})
    monkeypatch.setattr(run_mod, "client_ip", lambda request: "ip")
    sent_before_stop: list[dict] = []
    stop_status: list[int] = []

    async def stop_as_one_ends(
        self: DebateManager, agent: Any, question: str, *args: Any
    ) -> AgentOutput:
        if agent.agent_id == "agent_02":
            await asyncio.sleep(30)
        # Nothing below yields, so the run cannot report this outcome before
        # Stop arrives, however fast or slow the machine is.
        while not entry.queue.empty():
            sent_before_stop.append(entry.queue.get_nowait())
        response = await run_mod.cancel_run("run-stop", None)  # type: ignore[arg-type]
        stop_status.append(response.status_code)
        return _output(agent.agent_id)

    monkeypatch.setattr(DebateManager, "_agent_critique", stop_as_one_ends)
    monkeypatch.setattr(
        "src.orchestration.orchestrator.Orchestrator", lambda: orchestrator
    )
    for provider in orchestrator.router._providers.values():
        for role in ("solver", "critic"):
            provider._scripts[role] = {
                **provider._scripts[role],
                "position": f"{role} view",
                "confidence": 0.5,
                "evidence": [],
                "sources": [],
                "supports": [],
                "disagrees_with": [],
            }
    entry.task = asyncio.create_task(
        run_mod._execute_run(
            "run-stop",
            "1635+76=?",
            5,
            {},
            set(),
            {},
            [],
            entry,
            router_override=orchestrator.router,
        )
    )
    await asyncio.wait_for(entry.task, timeout=10)
    rest: list[dict] = []
    while (item := entry.queue.get_nowait()) is not None:
        rest.append(item)
    assert stop_status == [202]
    assert _data(sent_before_stop, "critique.activity")[-1]["completed"] == 0
    final = _data(rest, "critique.activity")[-1]
    assert (final["attempted"], final["completed"], final["failed"]) == (2, 1, 0)
    # The stream ends as cancelled, not as a failure.
    assert rest[-1]["event_type"] == "run.finished"
    assert rest[-1]["status"] == "cancelled"
    assert "message" not in rest[-1]
    await asyncio.sleep(0)
    assert run_mod._runs == {}


async def test_only_the_owner_can_stop_a_web_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entry = run_mod._RunEntry(run_id="run-own", created_at=run_mod._now(), ip="owner")
    entry.task = asyncio.create_task(asyncio.sleep(30))
    monkeypatch.setattr(run_mod, "_runs", {"run-own": entry})
    monkeypatch.setattr(run_mod, "client_ip", lambda request: "someone else")
    for run_id in ("run-own", "run-unknown"):
        response = await run_mod.cancel_run(run_id, None)  # type: ignore[arg-type]
        assert response.status_code == 404
    assert not entry.task.cancelling()
    entry.task.cancel()


async def test_guessing_run_ids_is_limited_even_when_a_guess_is_right(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entry = run_mod._RunEntry(run_id="run-own", created_at=run_mod._now(), ip="shared")
    entry.task = asyncio.create_task(asyncio.sleep(30))
    monkeypatch.setattr(run_mod, "_runs", {"run-own": entry})
    monkeypatch.setattr(run_mod, "client_ip", lambda request: "shared")
    for guess in range(run_mod.settings.rate_limit_invalid_per_min_per_ip):
        response = await run_mod.cancel_run(f"run-{guess}", None)  # type: ignore[arg-type]
        assert response.status_code == 404
    with pytest.raises(HTTPException) as refused:
        await run_mod.cancel_run("run-own", None)  # type: ignore[arg-type]
    assert refused.value.status_code == 429
    assert not entry.task.cancelling()
    entry.task.cancel()


async def test_blocked_subscriber_cannot_stop_synthesis_after_a_strike_timeout(
    orchestrator: Orchestrator, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The critic times out while every send is stuck: the run still completes."""
    monkeypatch.setattr("src.orchestration.orchestrator.PROGRESS_SEND_SECONDS", 0.05)
    monkeypatch.setattr(
        "src.orchestration.time_controller.Deadline.timeout_for_call",
        lambda self, *args, **kwargs: 0.3,
    )
    monkeypatch.setattr(
        ConsensusEngine,
        "select_adversarial_critic",
        staticmethod(lambda critics, outputs: critics[0]),
    )
    strike_running = False

    async def hanging_strike(self: ConsensusEngine, *args: Any, **kwargs: Any) -> None:
        nonlocal strike_running
        strike_running = True
        await asyncio.sleep(30)

    monkeypatch.setattr(ConsensusEngine, "adversarial_round", hanging_strike)
    # Same position and no evidence: too agreeable, so the strike runs.
    for provider in orchestrator.router._providers.values():
        for role in ("solver", "critic"):
            provider._scripts[role] = {
                **provider._scripts[role],
                "position": "1711",
                "evidence": [],
                "sources": [],
                "supports": [],
                "disagrees_with": [],
            }
    events: list[dict] = []

    async def on_progress(event: dict) -> None:
        events.append(event)
        if strike_running:
            await asyncio.sleep(30)

    result = await asyncio.wait_for(
        orchestrator.execute(
            execution_id="test-blocked-subscriber",
            question="1635+76=?",
            time_budget_minutes=5,
            on_progress=on_progress,
        ),
        timeout=5,
    )
    assert strike_running
    assert result.status == "completed"
    assert "synthesis.started" in [e["event_type"] for e in events]
    # The failure is still counted, although no event about it was delivered.
    (strike,) = _data(events, "execution.completed")[0]["critique_activity"]
    assert strike["kind"] == "adversarial"
    assert (strike["attempted"], strike["completed"], strike["failed"]) == (1, 0, 1)


async def test_run_without_debate_records_that_no_critique_ran(
    orchestrator: Orchestrator,
) -> None:
    events = await _run(
        orchestrator, "1+2+567=?", "1 + 2 + 567 = 570", "The sum is 570."
    )
    assert _data(events, "critique.activity") == []
    assert _data(events, "execution.completed")[0]["critique_activity"] == []
