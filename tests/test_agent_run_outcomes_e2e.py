"""Real orchestrator runs persisted through _run_execution into throwaway SQLite.

Nothing here hand-writes routing or outcome dicts: the rows are what a desktop
execution stores when mock providers fail, retry, and get rerouted (issue #238).
"""

from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

import src.api.executions as exec_mod
import src.orchestration.orchestrator as orch_mod
from src.core.config import settings
from src.database.base import Base
from src.database.models import AgentRun, Execution
from src.orchestration.circuit_breaker import reset_cross_run_health
from src.orchestration.consensus import ConsensusEngine
from src.providers.base import ChatMessage, ProviderResponse
from src.providers.errors import ProviderDown
from src.providers.mock_provider import MockProvider, _default_scripts
from tests.conftest import MockAssignment, MockRouter

PRIMARY, REPLACEMENT, CRITIC, SYNTH = "mock-a", "mock-b", "mock-c", "mock-d"
# (status, model, assigned_model, attempt_outcome)
RunRow = tuple[str, str, str | None, str | None]


class _Provider(MockProvider):
    """Mock whose calls to `failing_role` go down after `healthy_calls` replies."""

    failing_role: str = ""
    healthy_calls: int = 0
    secret: str = ""
    failures: list[str]

    async def generate(
        self, messages: list[ChatMessage], **kwargs: Any
    ) -> ProviderResponse:
        if self.select_script_key(messages) == self.failing_role:
            if self.healthy_calls <= 0:
                self.failures.append(self.provider_name)
                raise ProviderDown(self.provider_name, f"down for {self.secret}")
            self.healthy_calls -= 1
        return await super().generate(messages, **kwargs)


class _Router(MockRouter):
    """One provider per role; `fallback_roles` fall back to REPLACEMENT."""

    fallback_roles: tuple[str, ...] = ("solver",)

    def _decide(self, name: str, role: str) -> MockAssignment:
        return MockAssignment(
            provider=self._providers[name],
            model=f"{name}-model",
            provider_name=name,
            family=f"fam-{name}",
            role=role,
        )

    def route(self, agent_type: str, **_: Any) -> MockAssignment:
        name = {"solver": PRIMARY, "critic": CRITIC}.get(agent_type, SYNTH)
        return self._decide(name, agent_type)

    def fallback_for(
        self, decision: MockAssignment, _error: Exception
    ) -> MockAssignment | None:
        if decision.role not in self.fallback_roles or (
            decision.provider_name == REPLACEMENT
        ):
            return None
        return self._decide(REPLACEMENT, decision.role)


class _Run:
    """Drives one persisted execution and reads its rows back."""

    def __init__(self, sessions: sessionmaker[Session], db_path: Path) -> None:
        self.sessions = sessions
        self.db_path = db_path
        scripts = _default_scripts()
        self.providers = {
            name: _Provider(scripts=scripts, provider_name=name)
            for name in (PRIMARY, REPLACEMENT, CRITIC, SYNTH)
        }
        self.failures: list[str] = []
        for provider in self.providers.values():
            provider.failures = self.failures
        self.plan(["solver", "critic"])

    def plan(self, roles: list[str]) -> None:
        plan = dict(_default_scripts()["plan"])
        plan["team"] = [{"agent_type": r, "role_description": r} for r in roles]
        self.providers[SYNTH]._scripts["plan"] = plan

    def fail(self, name: str, role: str, after: int = 0) -> None:
        self.providers[name].failing_role = role
        self.providers[name].healthy_calls = after

    def reply(self, name: str, role: str, **fields: Any) -> None:
        self.providers[name]._scripts[role] = {**_default_scripts()[role], **fields}

    async def execute(self, **kwargs: Any) -> tuple[str, dict[str, list[RunRow]]]:
        with self.sessions() as db:
            db.add(Execution(id="e1", question="Q?", time_budget_minutes=5))
            db.commit()
        await exec_mod._run_execution("e1", "Q?", 5, **kwargs)
        rows: dict[str, list[RunRow]] = {}
        with self.sessions() as db:
            for run in db.query(AgentRun).filter_by(execution_id="e1"):
                # Provider and model must always describe the same assignment.
                assert run.model == f"{run.provider}-model"
                assert run.assigned_model == f"{run.assigned_provider}-model"
                rows.setdefault(run.agent_type, []).append(
                    (
                        run.status,
                        run.provider,
                        run.assigned_provider,
                        run.attempt_outcome,
                    )
                )
            return db.get(Execution, "e1").status, rows


@pytest.fixture()
def run(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[_Run]:
    monkeypatch.setattr(settings, "app_mode", "dev")
    db_path = tmp_path / "runs.db"
    engine = create_engine(f"sqlite:///{db_path}")
    Base.metadata.create_all(bind=engine)
    sessions = sessionmaker(bind=engine)
    monkeypatch.setattr(exec_mod, "SessionLocal", sessions)
    harness = _Run(sessions, db_path)
    router = _Router(list(harness.providers.values()))
    monkeypatch.setattr(orch_mod, "ModelRouter", lambda *a, **k: router)
    monkeypatch.setattr(exec_mod, "_orchestrator", orch_mod.Orchestrator())
    reset_cross_run_health()
    yield harness
    reset_cross_run_health()
    engine.dispose()


async def test_failed_partial_run_stores_failed_replacement_and_no_key(
    run: _Run, fake_key: str
) -> None:
    """Primary and replacement solver both fail: failed_partial, no false success."""
    for name in (PRIMARY, REPLACEMENT):
        run.providers[name].secret = fake_key
        run.fail(name, "solver")

    status, rows = await run.execute(provider_keys={PRIMARY: fake_key})

    assert status == "failed_partial"
    assert rows == {
        "solver": [("failed", REPLACEMENT, REPLACEMENT, "failed")],
        "critic": [("completed", CRITIC, CRITIC, "primary_success")],
    }
    with run.sessions() as db:
        for table in Base.metadata.sorted_tables:
            assert fake_key not in repr(db.execute(table.select()).all())
    assert fake_key.encode() not in run.db_path.read_bytes()


async def test_validation_fallback_keeps_contributor_apart_from_assignment(
    run: _Run,
) -> None:
    """The assigned solver only returns junk; another model really answered."""
    run.providers[PRIMARY].always_fail = {"solver": "malformed"}

    status, rows = await run.execute()

    assert status == "completed"
    assert rows["solver"] == [("completed", REPLACEMENT, PRIMARY, "fallback_success")]


async def test_replacement_contribution_survives_failed_later_attempt(
    run: _Run,
) -> None:
    """The replacement answered once, then the solver's debate attempt failed.

    The debate may run on the original agent while get_agent_info() lists the
    replacement, so the row must name the provider that was really called last.
    """
    run.fail(PRIMARY, "solver")
    run.fail(REPLACEMENT, "solver", after=1)

    status, rows = await run.execute()

    assert status == "completed"
    assert len(run.failures) == 2  # the first solve attempt and the debate attempt
    assert rows["solver"] == [
        ("completed_historical", REPLACEMENT, run.failures[-1], "failed")
    ]


async def test_carried_contribution_is_not_credited_to_failed_replacement(
    run: _Run,
) -> None:
    """Circuit reroute: PRIMARY answered, its replacement was tried and failed."""
    run.plan(["solver", "solver", "critic"])
    # An open disagreement keeps the debate going until the breaker trips.
    run.reply(
        CRITIC,
        "critic",
        position="The answer is 7.",
        disagrees_with=["agent_01", "agent_02"],
    )
    run.fail(PRIMARY, "solver", after=2)
    run.fail(REPLACEMENT, "solver")

    status, rows = await run.execute()

    assert status == "completed"
    assert (
        rows["solver"] == [("completed_historical", PRIMARY, REPLACEMENT, "failed")] * 2
    )


async def test_timed_out_adversarial_strike_is_not_stored_as_success(
    run: _Run, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The critic's earlier answer counts, but its latest attempt timed out."""

    strikes: list[str] = []

    async def _timeout(_engine: Any, critic: Any, *_: Any, **__: Any) -> None:
        strikes.append(critic.agent_id)
        raise TimeoutError("strike")

    monkeypatch.setattr(ConsensusEngine, "adversarial_round", _timeout)
    # Mutual support in round 1 is suspicious enough to trigger a strike.
    run.reply(PRIMARY, "solver", supports=["agent_02"])
    run.reply(CRITIC, "critic", position="It is 42.", supports=["agent_01"])

    status, rows = await run.execute()

    assert status == "completed"
    assert strikes == ["agent_02"]
    assert rows["critic"] == [("completed_historical", CRITIC, CRITIC, "failed")]
    assert rows["solver"] == [("completed", PRIMARY, PRIMARY, "primary_success")]


@pytest.mark.parametrize(
    ("prepare", "expected"),
    [
        (lambda _run: None, ("completed", SYNTH, SYNTH, "primary_success")),
        (
            lambda run: run.fail(SYNTH, "synthesize"),
            ("failed", SYNTH, SYNTH, "failed"),
        ),
    ],
    ids=["succeeded", "failed"],
)
async def test_synthesizer_outcome_is_recorded(
    run: _Run, prepare: Callable[[_Run], None], expected: RunRow
) -> None:
    prepare(run)
    status, rows = await run.execute()
    assert status == "completed"
    assert rows["synthesizer"] == [expected]


async def test_synthesizer_retry_is_not_stored_as_primary_success(
    run: _Run, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The first synthesis model went down; the fallback wrote the answer."""
    monkeypatch.setattr(_Router, "fallback_roles", ("solver", "synthesizer"))
    run.fail(SYNTH, "synthesize")

    status, rows = await run.execute()

    assert status == "completed"
    assert run.failures == [SYNTH]
    assert rows["synthesizer"] == [
        ("completed", REPLACEMENT, REPLACEMENT, "fallback_success")
    ]
