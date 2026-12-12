"""FR-2: every plan has a Solver and a Critic (offline)."""

from fastapi.testclient import TestClient

from src.api.events import ProgressEventType
from src.main import app
from src.orchestration.core_roles import (
    ensure_core_roles,
    final_roles_with_synthesizer,
    single_family_warning,
)
from src.orchestration.orchestrator import cap_label_for_degraded


def test_no_critic_gets_one() -> None:
    roles, adjustments = ensure_core_roles(["solver", "solver"], 4)
    assert "critic" in roles
    assert any("critic" in a for a in adjustments)


def test_no_solver_gets_one() -> None:
    roles, adjustments = ensure_core_roles(["critic", "researcher"], 4)
    assert "solver" in roles
    assert any("solver" in a for a in adjustments)


def test_over_cap_drops_researcher_first() -> None:
    roles, adjustments = ensure_core_roles(
        ["solver", "solver", "researcher", "critic"], 3
    )
    assert len(roles) == 3
    assert "researcher" not in roles
    assert "solver" in roles and "critic" in roles
    assert any("researcher" in a for a in adjustments)


def test_three_minute_tier_keeps_solver_critic_synthesizer() -> None:
    roles, _ = ensure_core_roles(["solver", "researcher", "critic"], 3)
    assert "solver" in roles and "critic" in roles
    final = final_roles_with_synthesizer(roles)
    assert "synthesizer" in final


def test_never_drops_last_solver_or_critic() -> None:
    roles, _ = ensure_core_roles(["solver", "critic"], 2)
    assert roles.count("solver") == 1 and roles.count("critic") == 1
    # Even an absurd cap keeps the pair (cap yields, guarantee wins).
    roles, _ = ensure_core_roles(["solver", "critic", "researcher"], 1)
    assert "solver" in roles and "critic" in roles


def test_preflight_shows_final_roles() -> None:
    client = TestClient(app)
    resp = client.post(
        "/api/preflight",
        json={"question": "What is 2+2?", "time_budget_minutes": 3},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert "final_roles" in data
    assert "solver" in data["final_roles"]
    assert "critic" in data["final_roles"]
    assert "synthesizer" in data["final_roles"]


def test_old_preflight_routes_are_gone() -> None:
    client = TestClient(app)
    for method in ("get", "post"):
        resp = getattr(client, method)(
            "/api/executions/preflight",
            **(
                {"params": {"question": "Hi?", "time_budget_minutes": 3}}
                if method == "get"
                else {"json": {"question": "Hi?", "time_budget_minutes": 3}}
            ),
        )
        assert resp.status_code == 410, resp.text
        assert resp.json()["use"] == "POST /api/preflight"


def test_single_family_warns_and_lowers_confidence() -> None:
    warning = single_family_warning(["gemini"])
    assert warning is not None
    assert "Only one model family" in warning
    assert single_family_warning(["gemini", "qwen"]) is None
    assert cap_label_for_degraded("High", True) == "Moderate"
    assert cap_label_for_degraded("High", False) == "High"
    assert cap_label_for_degraded("high", True) == "medium"
    assert cap_label_for_degraded("high", False) == "high"


def test_effective_consensus_score_tracks_model_confidence() -> None:
    from src.orchestration.consensus import ConsensusReport
    from src.orchestration.orchestrator import effective_consensus_score

    def _report(
        score: float,
        conf: float,
        agree: float = 1.0,
        contra: float = 0.0,
        evid: float = 0.0,
    ) -> ConsensusReport:
        return ConsensusReport(
            score=score,
            decision="FINALIZE",
            reason="ok",
            factors={
                "calibrated_confidence": conf,
                "agreement": agree,
                "contradiction_ratio": contra,
                "evidence_quality": evid,
            },
            open_disagreements=[],
            new_info_rate=0.0,
            agreement_count=3,
            disagreement_count=0,
            average_confidence=conf,
        )

    assert (
        effective_consensus_score(
            _report(0.70, 0.90), needs_research=False, has_sources=False
        )
        >= 0.80
    )
    mod = effective_consensus_score(
        _report(0.70, 0.62), needs_research=False, has_sources=False
    )
    assert 0.50 <= mod < 0.80
    low = effective_consensus_score(
        _report(0.55, 0.18), needs_research=False, has_sources=False
    )
    assert low < 0.50
    assert (
        effective_consensus_score(
            _report(0.72, 0.90), needs_research=True, has_sources=False
        )
        == 0.72
    )
    # Unanimous agreement must not lift a low-confidence team into Moderate.
    low_but_unanimous = effective_consensus_score(
        _report(0.67, 0.40, agree=1.0, contra=0.0),
        needs_research=False,
        has_sources=False,
    )
    assert low_but_unanimous < 0.50


def test_low_complexity_math_agreement_compares_answers_not_trailing_numbers() -> None:
    from src.agents.base_agent import AgentOutput
    from src.orchestration.orchestrator import (
        _extract_math_answer,
        _low_complexity_positions_agree,
    )

    def _out(position: str) -> AgentOutput:
        return AgentOutput(position=position, confidence=0.9)

    # Equivalent phrasings of the same answer still count as agreement.
    assert _low_complexity_positions_agree(
        [_out("1 + 2 + 567 = 570"), _out("The sum is 570.")], "math", 0.5
    )
    assert _low_complexity_positions_agree(
        [_out("462"), _out("The sum is 462.")], "math", 0.5
    )
    # Differing answers that merely restate the same operands must NOT be
    # treated as agreement (Codex: "Answer: 9; the prompt was 4+5" vs 8).
    assert not _low_complexity_positions_agree(
        [
            _out("Answer: 9; the prompt was 4+5"),
            _out("Answer: 8; the prompt was 4+5"),
        ],
        "math",
        0.5,
    )
    assert _extract_math_answer("Answer: 9; the prompt was 4+5") == "9"
    assert _extract_math_answer("1 + 2 + 567 = 570") == "570"
    assert _extract_math_answer("The sum is 570.") == "570"
    assert _extract_math_answer("no numbers here") is None
    # Whole fractions must be parsed, not truncated to the numerator.
    assert _extract_math_answer("Answer: 1/2") == "1/2"
    assert _extract_math_answer("Answer: -3/4") == "-3/4"
    assert not _low_complexity_positions_agree(
        [_out("Answer: 1/2"), _out("Answer: 1/3")], "math", 0.5
    )
    # An expression after the marker must not be confused with the result.
    assert _extract_math_answer("Answer: 5 + 5 = 10") == "10"
    assert _extract_math_answer("Answer: 5 + 6 = 11") == "11"
    assert not _low_complexity_positions_agree(
        [_out("Answer: 5 + 5 = 10"), _out("Answer: 5 + 6 = 11")], "math", 0.5
    )
    # Unevaluated expression with no '=' result: decline shortcut (don't
    # treat the first operand as the answer).
    assert _extract_math_answer("Answer: 5+5") is None
    assert _extract_math_answer("Answer: 5+6") is None
    assert not _low_complexity_positions_agree(
        [_out("Answer: 5+5"), _out("Answer: 5+6")], "math", 0.5
    )
    # Unit/dimension suffix: decline fast-finish rather than dropping units.
    assert _extract_math_answer("Answer: 5 m") is None
    assert _extract_math_answer("Answer: 5 ft") is None
    assert not _low_complexity_positions_agree(
        [_out("Answer: 5 m"), _out("Answer: 5 ft")], "math", 0.5
    )
    # Mixed-number answer: don't compare only the whole-number prefix.
    assert _extract_math_answer("Answer: 1 1/2") is None
    assert _extract_math_answer("Answer: 1 1/3") is None
    assert not _low_complexity_positions_agree(
        [_out("Answer: 1 1/2"), _out("Answer: 1 1/3")], "math", 0.5
    )
    # Parenthesized unevaluated expression: last number token is not the result.
    assert _extract_math_answer("Answer: (4 + 5)") is None
    assert _extract_math_answer("Answer: (5 + 5)") is None
    assert not _low_complexity_positions_agree(
        [_out("Answer: (4 + 5)"), _out("Answer: (5 + 5)")], "math", 0.5
    )
    # Comma-grouped numbers: don't compare only the leading digit group.
    assert _extract_math_answer("Answer: 1,000") is None
    assert _extract_math_answer("Answer: 1,001") is None
    assert not _low_complexity_positions_agree(
        [_out("Answer: 1,000"), _out("Answer: 1,001")], "math", 0.5
    )
    # Do not steal '=' result from later restated prompt/prose.
    assert _extract_math_answer("Answer: 8; the prompt was 4 + 5 = 9") == "8"
    assert _extract_math_answer("Answer: 9; the prompt was 4 + 5 = 9") == "9"
    assert not _low_complexity_positions_agree(
        [
            _out("Answer: 8; the prompt was 4 + 5 = 9"),
            _out("Answer: 9; the prompt was 4 + 5 = 9"),
        ],
        "math",
        0.5,
    )
    # Same for unmarked positions with restated prompt after semicolon.
    assert _extract_math_answer("The sum is 8; the prompt was 4 + 5 = 9") == "8"
    assert _extract_math_answer("The sum is 9; the prompt was 4 + 5 = 9") == "9"
    assert not _low_complexity_positions_agree(
        [
            _out("The sum is 8; the prompt was 4 + 5 = 9"),
            _out("The sum is 9; the prompt was 4 + 5 = 9"),
        ],
        "math",
        0.5,
    )
    # Marker '=' separator must not be parsed as a result ("Answer = 5+5").
    assert _extract_math_answer("Answer = 5+5") is None
    assert _extract_math_answer("Answer = 5+6") is None
    assert not _low_complexity_positions_agree(
        [_out("Answer = 5+5"), _out("Answer = 5+6")], "math", 0.5
    )
    # Unmarked claim followed by restated prompt in a new sentence.
    assert _extract_math_answer("The sum is 8. The prompt was 4+5=9") == "8"
    assert _extract_math_answer("The sum is 9. The prompt was 4+5=9") == "9"
    assert not _low_complexity_positions_agree(
        [
            _out("The sum is 8. The prompt was 4+5=9"),
            _out("The sum is 9. The prompt was 4+5=9"),
        ],
        "math",
        0.5,
    )
    # Non-math perfect representative agreement must not hide within-family conflict.
    from src.orchestration.orchestrator import _low_complexity_positions_agree as _agree

    assert not _agree(
        [_out("Use Redis."), _out("Use PostgreSQL."), _out("Use Redis.")],
        "reasoning",
        1.0,
    )
    # A perfect `reported_agreement` (computed over family representatives)
    # must not bypass the math comparison when an extra valid position
    # claims a different answer.
    assert not _low_complexity_positions_agree(
        [_out("Answer: 42"), _out("Answer: 42"), _out("Answer: 7")], "math", 1.0
    )
    assert _low_complexity_positions_agree(
        [_out("Answer: 42"), _out("42"), _out("The answer is 42.")], "math", 1.0
    )
    # Critic prose qualifiers after a number must not hide matching arithmetic answers,
    # while real units ("5 m", "5 ft", "5 in.") remain rejected.
    assert (
        _extract_math_answer(
            "The answer 3 assumes decimal (base-10) arithmetic, which was never specified."
        )
        == "3"
    )
    assert _extract_math_answer("3 + 4 = 7 in base-10") == "7"
    assert _extract_math_answer("3 + 4 = 7 is correct.") == "7"
    assert _extract_math_answer("Answer: 5 in.") is None
    assert _low_complexity_positions_agree(
        [
            _out("3 + 4 = 7"),
            _out("The answer 7 assumes decimal (base-10) arithmetic."),
        ],
        "math",
        0.5,
    )


def test_plan_adjusted_event_contract() -> None:
    from src.api.events import PAYLOAD_MODELS

    model = PAYLOAD_MODELS[ProgressEventType.PLAN_ADJUSTED]
    payload = model.model_validate(
        {
            "reason": "added critic",
            "added": ["added critic"],
            "removed": [],
            "final_roles": ["solver", "critic", "synthesizer"],
        }
    )
    assert payload.model_dump()["reason"] == "added critic"


async def test_orchestrator_emits_plan_adjusted(orchestrator) -> None:
    from src.providers.mock_provider import MockProvider

    events: list[dict] = []

    async def on_progress(event: dict) -> None:
        events.append(event)

    # Force a plan missing a critic via the mock planner script.
    for provider in orchestrator.router._providers.values():
        if isinstance(provider, MockProvider):
            provider._scripts["plan"] = {
                "problem_type": "general",
                "complexity": "low",
                "needs_research": False,
                "needs_code_execution": False,
                "suggested_roles": ["solver", "solver"],
                "estimated_rounds": 1,
            }
    result = await orchestrator.execute(
        execution_id="fr2-plan-adjusted",
        question="Short question?",
        time_budget_minutes=3,
        on_progress=on_progress,
    )
    assert result.status == "completed"
    kinds = {e["event_type"] for e in events}
    assert "plan.adjusted" in kinds
