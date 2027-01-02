"""
Assembly — Main Orchestrator

The central engine that manages the full execution lifecycle:
Question → Planning → Team Formation → Independent Solving →
Debate → Consensus → Synthesis → Final Answer

This is the core of Assembly (PRD Section 9.2).
"""

import asyncio
import re
from collections.abc import Awaitable, Callable
from functools import partial
from urllib.parse import urlsplit

from src.agents.base_agent import (
    AgentOutput,
    FAILED_POSITION,
    BaseAgent,
    is_successful_output,
    AgentValidationError,
)
from src.agents.synthesizer import SynthesizerAgent
from src.api.events import (
    EventRecorder,
    ProgressEventType,
    confidence_label,
    diff_disagreements,
)
from src.core.keystore import RequestKeyStore
from src.core.logging_config import logger
from src.orchestration.agent_manager import AgentManager
from src.orchestration.budget_controller import BudgetController
from src.orchestration.capacity import (
    AGENT_CALL_SECONDS,
    PLANNER_CALL_SECONDS,
    SEARCH_SECONDS_EACH,
    KeyBudget,
    heuristic_suggestion,
    plan_capacity,
)
from src.orchestration.circuit_breaker import cross_run_health
from src.orchestration.composer import (
    MODERATE_BAND,
    attribution_footer,
    compose_final_answer,
    extract_claim_source_candidates,
    serialize_claim_assessments,
)
from src.orchestration.consensus import ConsensusEngine, ConsensusReport
from src.orchestration.debate import DebateManager, RoundDeadlineExceeded
from src.orchestration.planner import Planner, extract_current_question
from src.orchestration.time_controller import (
    Deadline,
    ExecState,
    InvalidStateTransition,
    StateMachine,
)
from src.orchestration.workspace import workspace
from src.providers.errors import ProviderError
from src.providers.quota import QuotaExhausted
from src.providers.router import (
    ModelRouter,
    PinViolationError,
    normalize_allowed_families,
)
from src.research.claim_verifier import (
    VerifierAttemptUsage,
    evaluate_claim_support,
    has_recorded_verifier_call,
)
from src.research.crawler import crawl_search_results, normalize_search_results
from src.research.router import SearchRouter, default_providers
from src.research.sanitize import sanitize_search_results, summarize_flags


def cap_label_for_degraded(label: str, degraded: bool) -> str:
    """One band down when the team had a single family (WORKFLOW).

    DEGRADED teams cannot claim High confidence: High becomes Moderate
    (and wire lowercase ``"high"`` becomes ``"medium"``).
    """
    if not degraded:
        return label
    if label == "High":
        return "Moderate"
    if label == "high":
        return "medium"
    return label


# Longest wait for the progress callback to deliver one event, so that it
# cannot use up the time reserved for synthesis. The desktop callback has its
# own shorter limit per socket; this is the backstop.
PROGRESS_SEND_SECONDS = 3.0


def uses_no_sources_blend(
    report: ConsensusReport, *, needs_research: bool, has_sources: bool
) -> bool:
    """True when the final score leaves evidence out of the weighted formula."""
    evidence_quality = float((report.factors or {}).get("evidence_quality", 0.0) or 0.0)
    return not (needs_research or has_sources or evidence_quality > 0.0)


def effective_consensus_score(
    report: ConsensusReport,
    *,
    needs_research: bool,
    has_sources: bool,
) -> float:
    """Normalize final score when no external sources are required or retrieved.

    On direct reasoning/coding/math queries where external web research wasn't
    requested and ``evidence_quality`` is 0, the standard 0.25 evidence weight
    would otherwise cap unanimous, high-confidence agreement around 0.70
    (Moderate). Blend confidence, agreement, and contradiction-freedom instead,
    while capping low-confidence runs so uncertain teams stay in Low.
    """
    if not uses_no_sources_blend(
        report, needs_research=needs_research, has_sources=has_sources
    ):
        return report.score

    factors = report.factors or {}
    conf = float(factors.get("calibrated_confidence", report.average_confidence) or 0.0)
    agree = float(factors.get("agreement", 0.0) or 0.0)
    contra_free = 1.0 - float(factors.get("contradiction_ratio", 0.0) or 0.0)
    blended = 0.55 * conf + 0.30 * agree + 0.15 * contra_free
    if conf < MODERATE_BAND:
        # A team that is itself uncertain (model confidence below the
        # Moderate band) must never be reweighted up into Moderate just
        # because it happens to agree; keep it in Low. The ``- 0.01``
        # keeps the rounded score strictly below MODERATE_BAND.
        blended = min(blended, conf + 0.15, MODERATE_BAND - 0.01)
    return round(min(1.0, max(0.0, blended)), 4)


class ExecutionResult:
    """Final result of an orchestrated execution."""

    def __init__(
        self,
        answer: str,
        sources: list,
        consensus_score: float,
        problem_type: str,
        complexity: str,
        agent_count: int,
        debate_rounds: int,
        total_tokens: int,
        providers_used: list | None = None,
        status: str = "completed",
        routing: list | None = None,
        degraded: bool = False,
        warnings: list | None = None,
        verification: dict | None = None,
        claim_assessments: list[dict] | None = None,
        call_log: list | None = None,
        missing_roles: list[str] | None = None,
        agent_outcomes: list[dict] | None = None,
        active_assignments: list[dict] | None = None,
    ):
        self.answer = answer
        self.sources = sources
        self.consensus_score = consensus_score
        self.problem_type = problem_type
        self.complexity = complexity
        self.agent_count = agent_count
        self.debate_rounds = debate_rounds
        self.total_tokens = total_tokens
        self.providers_used = providers_used or []
        self.status = status
        # Per-agent routing provenance (provider/model/family/reason/role).
        self.routing = routing or []
        self.degraded = degraded
        self.warnings = warnings or []
        # Verification summary from the final composer (agents, families,
        # rounds, disagreements resolved, sources verified).
        self.verification = verification or {}
        # Bounded per-(claim, source) verification outcomes for UI / audit.
        self.claim_assessments = claim_assessments or []
        # Per-LLM-call token log for measurement (stage, role,
        # provider/model/family, input/output/reasoning/total). Names and
        # counts only — never keys or prompt content.
        self.call_log = call_log or []
        self.missing_roles = missing_roles or []
        self.agent_outcomes = agent_outcomes or []
        # Latest active assignment and attempt outcome per agent, kept separate
        # from completed-output provenance in `routing`.
        self.active_assignments = active_assignments or []


_FAILED_POSITION = FAILED_POSITION


def _output_succeeded(output: AgentOutput) -> bool:
    """True when an agent output carries a real, non-error position."""
    return is_successful_output(output)


def _summarize_team_outcomes(
    agents: list, outputs: list[AgentOutput]
) -> tuple[list[AgentOutput], list[str], list[dict], bool]:
    """Compare planned agents with outputs to derive valid outputs and role coverage.

    Returns (valid_outputs, missing_roles, agent_outcomes, has_usable_solver).
    """
    outputs_by_id = {o.agent_id: o for o in (outputs or [])}
    valid_outputs = [o for o in (outputs or []) if _output_succeeded(o)]
    valid_ids = {o.agent_id for o in valid_outputs}
    planned_ids = {getattr(a, "agent_id", "") for a in (agents or [])}
    has_matching_ids = any(o.agent_id in planned_ids for o in (outputs or []))
    if not has_matching_ids and valid_outputs:
        synthetic_outcomes = [
            {
                "agent_id": o.agent_id,
                "role": getattr(o, "agent_type", "") or "solver",
                "outcome": (getattr(o, "outcome", "") or "").strip()
                or "primary_success",
            }
            for o in valid_outputs
        ]
        return valid_outputs, [], synthetic_outcomes, True

    agent_outcomes: list[dict] = []
    planned_roles: list[str] = []
    succeeded_roles: set[str] = set()
    for agent in agents or []:
        aid = getattr(agent, "agent_id", "")
        role = getattr(agent, "agent_type", "") or "solver"
        if role not in planned_roles:
            planned_roles.append(role)
        out = outputs_by_id.get(aid)
        if aid in valid_ids and out is not None:
            outcome = (getattr(out, "outcome", "") or "").strip() or "primary_success"
            succeeded_roles.add(role)
        elif out is not None:
            outcome = "failed"
        else:
            outcome = "not_run"
        agent_outcomes.append({"agent_id": aid, "role": role, "outcome": outcome})

    missing_roles = [role for role in planned_roles if role not in succeeded_roles]

    planned_solvers = [
        a for a in (agents or []) if getattr(a, "agent_type", "") == "solver"
    ]
    valid_solvers = [
        o for o in valid_outputs if getattr(o, "agent_type", "") == "solver"
    ]
    planned_ids = {getattr(a, "agent_id", "") for a in (agents or [])}
    has_matching_ids = any(o.agent_id in planned_ids for o in (outputs or []))
    has_usable_solver = (
        (not planned_solvers)
        or bool(valid_solvers)
        or (not has_matching_ids and bool(valid_outputs))
    )
    return valid_outputs, missing_roles, agent_outcomes, has_usable_solver


def _research_degraded(agents: list, call_log: list[dict]) -> bool:
    """True when the team has a researcher but none answered successfully.

    Success is based on the returned output (ok flag), not token telemetry,
    because providers may omit usage metadata (total_tokens == 0).
    Pure helper: easy to unit-test without running an execution.
    """
    if not any(getattr(a, "agent_type", "") == "researcher" for a in agents):
        return False
    for entry in call_log or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("role") != "researcher":
            continue
        if entry.get("stage") not in ("solve", "debate", "adversarial"):
            continue
        if entry.get("ok") is True:
            return False
        # Legacy entries without ok: fall back to token signal.
        if "ok" not in entry:
            try:
                total = int(entry.get("total_tokens", 0) or 0)
            except (TypeError, ValueError):
                total = 0
            if total > 0:
                return False
    return True


_NUMERIC_ANSWER = r"-?\d+(?:\.\d+)?(?:/\d+(?:\.\d+)?)?"
_NUM_TOKEN_RE = re.compile(_NUMERIC_ANSWER)


def _has_operator_in_parens(text: str) -> bool:
    """True when an arithmetic operator appears inside parentheses.

    Linear single pass: tracks paren depth and reports the first operator at
    depth >= 1. Avoids the catastrophic backtracking of a nested
    ``[^)]*`` regex on long inputs without a closing paren.
    """
    depth = 0
    ops = set("+-*/x×÷^")
    for ch in text:
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth > 0:
                depth -= 1
        elif depth > 0 and ch in ops:
            return True
    return False


#: Explicit "answer: 42" / "answer is 42" / "answer = 42" markers. When a
#: position states its answer this way, the claimed value is the number
#: right after the marker — not the last number in the text, which may be
#: a restated operand ("Answer: 9; the prompt was 4+5"). The numeric
#: pattern keeps whole fractions ("1/2") so 1/2 and 1/3 do not collapse
#: to the same "1".
_ANSWER_MARKER_RE = re.compile(
    rf"\banswer\s*(?:is|are|:|equals|=)?\s*({_NUMERIC_ANSWER})",
    re.IGNORECASE,
)
#: The value after an ``=`` (e.g. "1 + 2 + 567 = 570").
_EQUALS_RESULT_RE = re.compile(rf"=\s*({_NUMERIC_ANSWER})")


_PROSE_AFTER_NUMBER = frozenset(
    {
        "although",
        "and",
        "are",
        "as",
        "assumes",
        "assuming",
        "because",
        "but",
        "by",
        "can",
        "could",
        "equals",
        "for",
        "from",
        "given",
        "holds",
        "however",
        "if",
        "is",
        "may",
        "might",
        "must",
        "on",
        "or",
        "remains",
        "should",
        "since",
        "that",
        "though",
        "to",
        "under",
        "unless",
        "was",
        "were",
        "when",
        "whereas",
        "which",
        "while",
        "will",
        "with",
        "without",
        "would",
    }
)


def _has_disqualifying_tail(tail: str) -> bool:
    """True when a parsed number is followed by a mixed fraction, grouping comma, or unit."""
    if re.match(r"\s+\d+(?:\.\d+)?/\d+", tail):
        return True
    if re.match(r"\s*,\s*\d", tail):
        return True
    if re.match(r"^(?:[A-Za-z]|\s*[°%μ])", tail):
        return True
    word_match = re.match(r"\s+([A-Za-z]+)(.*)", tail, re.DOTALL)
    if word_match:
        word = word_match.group(1).lower()
        rest = word_match.group(2)
        if word == "in":
            # "5 in" / "5 in." is inches; "7 in decimal" / "7 in base-10" is prose.
            return not bool(re.match(r"\s+[A-Za-z]+", rest))
        if word not in _PROSE_AFTER_NUMBER:
            return True
    return False


def _extract_math_answer(text: str) -> str | None:
    """Best-effort claimed numeric result from an agent position.

    Precedence: explicit ``answer ...`` marker, then the value after the
    last ``=``, then the final number. Returns ``None`` when no number is
    present. Comparing this claimed result (rather than the last numeric
    token) prevents two disagreeing answers that merely restate the same
    operands from being treated as agreement.
    """
    marker = _ANSWER_MARKER_RE.search(text)
    if marker:
        # "Answer: 5 + 5 = 10" contains an expression after the marker; the
        # first captured number would be the operand ("5"), not the result.
        # Prefer the explicit '=' result when one appears after the marker.
        # Only scan the immediate answer expression (before prose/semi-colon/
        # sentence boundary) so we don't pick up a restated prompt's "=".
        # Search after the captured number (marker.end()), not from marker.start(),
        # so the marker's own "Answer = 5" separator is not misread as a result.
        after_num = text[marker.end() :]
        after_expr = re.split(
            r"[;\n]|(?<=\d)\.(?:\s+[A-Za-z]|$)", after_num, maxsplit=1
        )[0]
        if "=" in after_expr:
            eq = list(_EQUALS_RESULT_RE.finditer(after_expr))
            if eq:
                if _has_disqualifying_tail(after_expr[eq[-1].end() :]):
                    return None
                return eq[-1].group(1)
        # "Answer: 5+5" is an unevaluated expression with no '=' result.
        # Decline the shortcut instead of reading the first operand as answer.
        tail = text[marker.end() :]
        if re.match(r"\s*[+\-*/x×÷^]\s*-?\d", tail):
            return None
        if _has_disqualifying_tail(tail):
            return None
        return marker.group(1)
    # No explicit answer marker: only trust "=" / final number from the
    # leading claim, not from restated prompt/prose after clause/sentence breaks.
    claim_text = re.split(r"[;\n]|\.(?=\s+[A-Z]|\s*$)", text, maxsplit=1)[0]
    equals = list(_EQUALS_RESULT_RE.finditer(claim_text))
    if equals:
        if _has_disqualifying_tail(claim_text[equals[-1].end() :]):
            return None
        return equals[-1].group(1)
    numbers = list(_NUM_TOKEN_RE.finditer(claim_text))
    if numbers:
        # Reject unfinished expressions: an unmarked claim containing an
        # operator (e.g. "4+5", "6+5", "5-3") is not a complete numeric claim,
        # so its last token must not be mistaken for a result.
        if (
            _has_operator_in_parens(claim_text)
            or re.search(r"[+*/x×÷^]", claim_text)
            or re.search(r"\d\s*-", claim_text)
        ):
            return None
        if _has_disqualifying_tail(claim_text[numbers[-1].end() :]):
            return None
        return numbers[-1].group(0)
    return None


def _low_complexity_positions_agree(
    valid_outputs: list[AgentOutput],
    problem_type: str,
    reported_agreement: float,
) -> bool:
    """True when >=2 valid low-complexity outputs reach the same answer.

    In Round 1 independent solve, agents cannot see each other's outputs so
    `ConsensusEngine._calculate_agreement` falls back to exact string equality.
    Equivalently phrased answers (e.g. `"462"` vs `"The sum is 462."`) on
    low-complexity math/simple prompts shouldn't trigger 3 extra debate rounds.
    """
    if len(valid_outputs) < 2:
        return False
    if problem_type == "math":
        # Check the claimed numeric answers BEFORE honoring
        # `reported_agreement`: agreement is computed over family
        # representatives, so on a two-agent family plus one other agent it
        # can read 1.0 while the extra valid position claims a different
        # answer. Decline the shortcut when any position has no parseable
        # answer rather than assuming agreement.
        answers: list[str] = []
        for out in valid_outputs:
            claimed = _extract_math_answer(str(out.position or ""))
            if claimed is None:
                return False
            answers.append(claimed)
        return len(set(answers)) == 1
    normalized = {
        " ".join(str(o.position or "").strip().lower().strip(".!?").split())
        for o in valid_outputs
    }
    if len(normalized) == 1:
        return True
    # Representative agreement can hide within-family conflicts; don't skip.
    if reported_agreement >= 1.0:
        return False
    return False


class Orchestrator:
    """
    The main orchestration engine for Assembly.

    Lifecycle:
    1. Planner classifies the problem
    2. Agent Manager forms a temporary team
    3. Agents solve independently (preventing groupthink)
    4. Debate Manager runs cross-agent debate rounds
    5. Consensus Engine evaluates agreement
    6. If consensus insufficient and time remains → more debate
    7. Synthesizer produces the final answer
    8. User receives answer + sources
    """

    def __init__(self):
        self.router = ModelRouter()
        # Search is built per execution (per-request keys + keyless
        # fallback); no shared search state across runs.
        # Live per-execution deadlines, keyed by execution id. Populated on
        # execute() entry, removed when the run settles. request_cancel()
        # flips the flag here; the API layer also cancels the task itself.
        self._deadlines: dict[str, Deadline] = {}

    def request_cancel(self, execution_id: str) -> bool:
        """Flag a running execution for user cancellation.

        Returns True when a live run was flagged. The orchestrator checks
        the flag at phase boundaries; the API layer additionally cancels
        the background task for prompt delivery.
        """
        deadline = self._deadlines.get(execution_id)
        if deadline is None:
            return False
        deadline.request_cancel()
        logger.info(f"Exec    │ Cancellation requested for {execution_id[:8]}...")
        return True

    async def execute(
        self,
        execution_id: str,
        question: str,
        time_budget_minutes: int,
        on_progress: Callable[[dict], Awaitable[None]] | None = None,
        provider_keys: dict[str, str] | None = None,
        search_keys: dict[str, str] | None = None,
        deadline: Deadline | None = None,
        router_override=None,
        allowed_families: list[str] | None = None,
        attachment_context: str = "",
    ) -> ExecutionResult:
        """
        Run the full orchestration pipeline.

        Args:
            execution_id: Unique execution identifier.
            question: User's question.
            time_budget_minutes: Time budget (3/5/10/15 minutes).
            on_progress: Async callback for real-time progress events.
            attachment_context: Bounded untrusted document text, held in memory
                for this run only and appended to agent prompts.
            provider_keys: Per-request BYOK keys (web mode). Held in memory
                for this run only via RequestKeyStore and wiped afterwards;
                when None, the router's own (mode) key set is used.
            search_keys: Per-request search keys (e.g. {"tavily": ...}).
                In memory only for this run; without a Tavily key the
                research router uses keyless providers. Never logged.
            deadline: Wall-clock budget. Built from time_budget_minutes when
                omitted; tests inject short/fake-clock deadlines directly.
            router_override: Optional router instance to use instead of the default.
                Used for injecting ReplayRouter during demo mode.
            allowed_families: Bench family pins — planner, team, and
                synthesizer stay inside these families. A role with no
                pinned candidate raises PinViolationError (loud) instead
                of substituting silently; the planner instead falls back
                to its zero-call heuristic. None = unconstrained.

        State transitions follow docs/WORKFLOW.md section 2 and are
        validated by StateMachine (CREATED → CAPACITY_CHECK → PLANNING →
        TEAM_READY → SOLVING → EVALUATING ⇄ DEBATING → SYNTHESIZING →
        COMPLETED, with CANCELLED reachable from anywhere). A user cancel
        surfaces as asyncio.CancelledError and returns status "cancelled";
        an expired deadline instead falls through to synthesis with
        whatever positions exist.
        """
        # Logs show only the start of the ID: a web run's full ID can cancel it.
        logger.info(f"═══ EXECUTION START: {execution_id[:8]}... ═══")
        logger.info(f"Question chars: {len(question)}")
        logger.info(f"Budget: {time_budget_minutes} minutes")
        if allowed_families is not None:
            allowed_families = normalize_allowed_families(allowed_families)
            logger.info(f"Pins    │ family pins: {', '.join(allowed_families or [])}")

        # Per-request keys get an isolated in-memory store + router.
        key_store = (
            RequestKeyStore(provider_keys) if provider_keys is not None else None
        )
        if router_override is not None:
            router = router_override
        else:
            router = (
                ModelRouter(keys=key_store.get_keys()) if key_store else self.router
            )

        # Per-request search keys for this run only (names never logged).
        # Without a Tavily key the router still serves keyless providers.
        # A present-but-empty field means "no search key"; an absent field
        # keeps the legacy server-key behavior where allowed.
        if search_keys is None:
            tavily_key = None
        else:
            tavily_key = (search_keys or {}).get("tavily", "")
        search_router = SearchRouter(providers=default_providers(tavily_key=tavily_key))

        # Initialize components
        budget = BudgetController(time_budget_minutes)
        if deadline is None:
            deadline = Deadline(budget_seconds=time_budget_minutes * 60)
        self._deadlines[execution_id] = deadline
        state_machine = StateMachine()
        consensus_engine = ConsensusEngine()
        planner = Planner(router)
        agent_manager = AgentManager(router, execution_id)
        debate_manager = DebateManager(execution_id, getattr(router, "config", None))

        total_tokens = 0
        warnings: list[str] = []
        call_log: list[dict] = []
        recorder = EventRecorder(execution_id)
        open_disagreement_keys: dict = {}
        disagreements_resolved = 0
        quota_warned = False

        def _record_call(
            stage: str,
            role: str,
            agent_id: str,
            provider: str,
            model: str,
            family: str,
            input_tokens: int,
            output_tokens: int,
            reasoning_tokens: int,
            total: int,
            round_no: int = 0,
            *,
            ok: bool = True,
        ) -> None:
            """Append one LLM-call record (names + counts only, never keys)."""
            entry = {
                "stage": stage,
                "round": round_no,
                "role": role,
                "agent_id": agent_id,
                "provider": provider or "unknown",
                "model": model or "unknown",
                "family": family or "unknown",
                "input_tokens": int(input_tokens or 0),
                "output_tokens": int(output_tokens or 0),
                "reasoning_tokens": int(reasoning_tokens or 0),
                "total_tokens": int(total or 0),
                "ok": bool(ok),
            }
            call_log.append(entry)
            logger.info(
                f"Tokens  │ {stage} r{round_no} {role} {agent_id} "
                f"{entry['provider']}/{entry['model']} "
                f"in={entry['input_tokens']} out={entry['output_tokens']} "
                f"reason={entry['reasoning_tokens']} total={entry['total_tokens']}"
            )

        async def emit_event(
            event_type: ProgressEventType | str,
            payload: dict,
        ) -> dict | None:
            """Validate + sequence one §8 event, then forward it.

            The current lifecycle state rides in the envelope so the API
            can persist live phases. A contract violation here is an
            orchestrator bug, never a reason to kill the run: log it
            loudly (tests assert zero drops on mock runs) and continue
            without the event.
            """
            try:
                event = recorder.emit(
                    event_type, payload, state=state_machine.state.value
                )
            except Exception as e:  # noqa: BLE001 — observability must not break runs
                logger.error(
                    "Exec    │ Dropping invalid progress event (type=%s)",
                    type(e).__name__,
                )
                return None
            await self._send_event(on_progress, event)
            return event

        async def transition(
            state: ExecState,
            event_type: ProgressEventType | str,
            payload: dict,
        ) -> dict | None:
            """Validate a lifecycle move and publish it as a progress event."""
            state_machine.transition(state)
            return await emit_event(event_type, payload)

        # Latest counts per (round, kind); the finished event replaces the
        # started one, so the completion summary holds one entry per round.
        critique_activity: dict[tuple[int, str], dict] = {}

        async def emit_critique_activity(
            round_number: int, kind: str, counts: dict[str, int]
        ) -> None:
            """critique.activity: real agent-to-agent critique calls."""
            entry = {"round": round_number, "kind": kind, **counts}
            critique_activity[(round_number, kind)] = entry
            await emit_event(ProgressEventType.CRITIQUE_ACTIVITY, entry)

        def consensus_breakdown(report: ConsensusReport) -> dict:
            """Engine factors plus the weights that were applied to them."""
            weights = consensus_engine.config
            return {
                "factors": report.factors or None,
                "weights": {
                    "agreement": weights.w_agreement,
                    "confidence": weights.w_confidence,
                    "evidence": weights.w_evidence,
                    "contradiction": weights.w_contradiction,
                    "stability": weights.w_stability,
                },
            }

        async def emit_consensus(report, round_number: int) -> None:
            """consensus.updated + timer.tick + disagreement deltas, in order."""
            nonlocal open_disagreement_keys, quota_warned, disagreements_resolved
            await emit_event(
                ProgressEventType.CONSENSUS_UPDATED,
                {
                    "score": report.score,
                    **consensus_breakdown(report),
                    "new_info_rate": report.new_info_rate,
                    "decision": report.decision,
                    "reason": report.reason,
                    "round": round_number,
                },
            )
            await emit_event(
                ProgressEventType.TIMER_TICK,
                {"seconds_remaining": budget.state.remaining_seconds},
            )
            deltas, open_disagreement_keys = diff_disagreements(
                open_disagreement_keys, report.open_disagreements, round_number
            )
            for event_type, payload in deltas:
                await emit_event(event_type, payload)
                if event_type == ProgressEventType.DISAGREEMENT_RESOLVED:
                    disagreements_resolved += 1
            if budget.is_token_limited() and not quota_warned:
                quota_warned = True
                await emit_event(
                    ProgressEventType.QUOTA_WARNING,
                    {
                        "provider": "token-budget",
                        "remaining": float(
                            max(0, budget.state.max_tokens - budget.state.tokens_used)
                        ),
                        "detail": "Execution token budget nearly exhausted.",
                    },
                )

        breaker_trips_seen = 0

        async def emit_breaker_trips() -> None:
            """agent.status events for newly tripped (model, role) pairs.

            The circuit breaker itself only counts; surfacing each trip as
            a visible progress event keeps reroutes auditable in the UI
            and the event log (no new event types: trips ride agent.status).
            """
            nonlocal breaker_trips_seen
            trips = agent_manager.breaker.trips[breaker_trips_seen:]
            breaker_trips_seen = len(agent_manager.breaker.trips)
            for trip in trips:
                await emit_event(
                    ProgressEventType.AGENT_STATUS,
                    {
                        "role": str(trip.get("role", "")),
                        "activity": (
                            f"Circuit breaker OPEN for {trip.get('model')} on "
                            f"{trip.get('role')} after {trip.get('failures')} "
                            "failures; further calls rerouted to a healthy model."
                        )[:500],
                        "state": state_machine.state.value,
                    },
                )

        try:
            await emit_event(
                ProgressEventType.EXECUTION_STARTED,
                {
                    "tier_minutes": time_budget_minutes,
                    "deadline_seconds": float(deadline.budget_seconds),
                },
            )
            # ════════════════════════════════════════════════════════════
            # PHASE 0: CAPACITY CHECK — What can we afford? (advisory)
            # ════════════════════════════════════════════════════════════
            await transition(
                ExecState.CAPACITY_CHECK,
                ProgressEventType.AGENT_STATUS,
                {
                    "role": "system",
                    "activity": "Checking available capacity...",
                    "state": ExecState.CAPACITY_CHECK.value,
                },
            )
            # Report metadata only: never include attachment text in events or logs.
            if attachment_context:
                await emit_event(
                    ProgressEventType.AGENT_STATUS,
                    {
                        "role": "system",
                        "activity": "Using attached file context (untrusted data).",
                        "state": ExecState.CAPACITY_CHECK.value,
                    },
                )
            warning_texts, quota_payload = self._advisory_capacity_check(
                router, question
            )
            warnings.extend(warning_texts)
            if quota_payload is not None:
                await emit_event(ProgressEventType.QUOTA_WARNING, quota_payload)

            # ════════════════════════════════════════════════════════════
            # PHASE 1: PLANNING — Classify the problem
            # ════════════════════════════════════════════════════════════
            await transition(
                ExecState.PLANNING,
                ProgressEventType.AGENT_STATUS,
                {
                    "role": "planner",
                    "activity": "Analyzing your question...",
                    "state": ExecState.PLANNING.value,
                },
            )

            try:
                async with asyncio.timeout(
                    deadline.timeout_for_call(PLANNER_CALL_SECONDS)
                ):
                    plan = await planner.plan(
                        question + attachment_context,
                        time_budget_minutes,
                        allowed_families=allowed_families,
                    )
            except TimeoutError:
                # The planner LLM call hung past its bound. asyncio delivers
                # the expiry as cancellation, which escapes plan()'s
                # never-raises contract (it only catches Exception, and
                # CancelledError must keep propagating for user cancels) —
                # so fall back to the zero-call heuristic here instead of
                # failing the run. A user cancel still surfaces as
                # CancelledError and is unaffected.
                logger.warning(
                    "Planner │ Classification timed out; using zero-call heuristic plan"
                )
                plan = planner.heuristic_plan(
                    question + attachment_context,
                    time_budget_minutes,
                    "planner call timed out",
                )
                plan.capacity = planner.read_capacity(time_budget_minutes)

            if plan.planner_provider or plan.planner_total_tokens:
                _record_call(
                    "planner",
                    "planner",
                    "planner",
                    plan.planner_provider,
                    plan.planner_model,
                    plan.planner_family,
                    plan.planner_input_tokens,
                    plan.planner_output_tokens,
                    plan.planner_reasoning_tokens,
                    plan.planner_total_tokens,
                    0,
                )
                # The planner is a real LLM call against quota: count it in
                # the execution total and the token budget (previously it
                # was logged but excluded, undercounting ~400 tokens/run).
                total_tokens += plan.planner_total_tokens
                budget.record_tokens(plan.planner_total_tokens)

            await emit_event(
                ProgressEventType.PLAN_READY,
                {
                    "problem_type": plan.problem_type,
                    "complexity": plan.complexity,
                    "agent_count": len(plan.team_composition),
                },
            )
            # FR-2: surface solver/critic adds or tight-cap drops.
            plan_adjustments = list(getattr(plan, "plan_adjustments", []) or [])
            if plan_adjustments:
                from src.orchestration.core_roles import final_roles_with_synthesizer

                await emit_event(
                    ProgressEventType.PLAN_ADJUSTED,
                    {
                        "reason": "; ".join(plan_adjustments)[:500],
                        "added": [a for a in plan_adjustments if a.startswith("added")],
                        "removed": [
                            a for a in plan_adjustments if a.startswith("dropped")
                        ],
                        "final_roles": final_roles_with_synthesizer(
                            list(getattr(plan, "suggested_roles", []) or [])
                        ),
                    },
                )

            # ════════════════════════════════════════════════════════════
            # PHASE 2: TEAM FORMATION — Create agents
            # ════════════════════════════════════════════════════════════
            await emit_event(
                ProgressEventType.AGENT_STATUS,
                {
                    "role": "",
                    "activity": f"Assembling a team of {len(plan.team_composition)} experts...",
                    "state": ExecState.PLANNING.value,
                },
            )

            agents = agent_manager.create_team(
                team_composition=plan.team_composition,
                problem_type=plan.problem_type,
                complexity=plan.complexity,
                time_budget_minutes=time_budget_minutes,
                allowed_families=allowed_families,
            )

            for agent in agents:
                budget.record_agent_created()

            state_machine.transition(ExecState.TEAM_READY)

            # Send agent info to frontend
            agent_info = agent_manager.get_agent_info()

            # Track which providers produced a completed output (fall back to
            # active assignments only until the first completed output lands).
            completed_output_providers: set[str] = set()

            def _refresh_providers_used(
                new_outputs: list[AgentOutput] | None = None,
            ) -> list[str]:
                for out in new_outputs or ():
                    if _output_succeeded(out):
                        prov = str(getattr(out, "provider", "") or "").strip()
                        if prov and prov != "unknown":
                            completed_output_providers.add(prov)
                if completed_output_providers:
                    return sorted(completed_output_providers)
                active_providers = {
                    a.provider.provider_name
                    for a in agent_manager.agents.values()
                    if getattr(getattr(a, "provider", None), "provider_name", "")
                }
                return sorted(active_providers)

            providers_used = list(
                {a.get("provider_name", "unknown") for a in agent_info}
            )

            await emit_event(
                ProgressEventType.TEAM_READY,
                {
                    "roles": [
                        {
                            "agent_id": entry.get("agent_id", ""),
                            "agent_type": entry.get("agent_type", ""),
                            "model": entry.get("model", ""),
                            "provider_name": entry.get("provider_name", ""),
                            "role_description": entry.get("role_description", ""),
                            "family": entry.get("family", ""),
                        }
                        for entry in agent_info
                    ],
                },
            )
            # FR-2: single-family teams cannot give the critic a different
            # family; warn in the run and lower confidence downstream.
            try:
                from src.orchestration.core_roles import single_family_warning

                team_families = [str(e.get("family", "") or "") for e in agent_info]
                fam_warning = single_family_warning(team_families)
                if fam_warning:
                    warnings.append(fam_warning)
                    plan.reasoning = (plan.reasoning + " " + fam_warning).strip()
                    await emit_event(
                        ProgressEventType.PLAN_ADJUSTED,
                        {
                            "reason": fam_warning[:500],
                            "added": [],
                            "removed": [],
                            "final_roles": sorted(
                                {str(e.get("agent_type", "")) for e in agent_info}
                                | {"synthesizer"}
                            ),
                        },
                    )
            except Exception:  # noqa: BLE001, S110 — warning must not break the run
                pass

            # ════════════════════════════════════════════════════════════
            # PHASE 3: WEB RESEARCH (if needed)
            # ════════════════════════════════════════════════════════════
            search_results = []
            if (
                plan.needs_research
                and budget.can_search()
                and not deadline.should_synthesize_now()
            ):
                await emit_event(
                    ProgressEventType.AGENT_STATUS,
                    {
                        "role": "researcher",
                        "activity": "Searching for evidence...",
                        "state": ExecState.TEAM_READY.value,
                    },
                )

                # SearchRouter may try several providers sequentially. Bound
                # the complete provider pass by both its estimated cost and
                # the room left after protecting the synthesis reserve.
                search_estimate = SEARCH_SECONDS_EACH * max(
                    1, len(search_router.providers)
                )
                search_timeout_s = min(
                    search_estimate,
                    max(0.0, deadline.remaining() - deadline.synth_reserve),
                )
                raw_search_results = []
                if search_timeout_s > 0:
                    try:
                        async with asyncio.timeout(search_timeout_s):
                            raw_search_results = await search_router.search(
                                question,
                                problem_type=getattr(plan, "problem_type", "general"),
                            )
                    except TimeoutError:
                        warning = (
                            "Web research timed out within the execution budget; "
                            "continuing without external search results."
                        )
                        warnings.append(warning)
                        logger.warning("Research │ Search phase timed out; continuing")
                # SearchRouter owns search-attempt accounting (one unit per
                # completed provider pass). Result cardinality is not usage.
                used_sources = search_router.last_providers_used

                # Crawl static HTML opportunistically within the execution
                # deadline. Searching remains useful when a page is blocked,
                # non-HTML, unsafe, or too slow to fetch.
                crawl_seconds = min(8.0, max(0.0, deadline.remaining() - 25.0))
                if raw_search_results and crawl_seconds > 0:
                    await emit_event(
                        ProgressEventType.AGENT_STATUS,
                        {
                            "role": "researcher",
                            "activity": "Reading permitted source pages (bounded static crawl)...",
                            "state": ExecState.TEAM_READY.value,
                        },
                    )
                    search_results = await crawl_search_results(
                        raw_search_results,
                        total_timeout_seconds=crawl_seconds,
                    )
                else:
                    search_results = normalize_search_results(raw_search_results)
                if search_results and used_sources:
                    await emit_event(
                        ProgressEventType.AGENT_STATUS,
                        {
                            "role": "researcher",
                            "activity": f"Web search via {', '.join(used_sources)}."[
                                :500
                            ],
                            "state": ExecState.TEAM_READY.value,
                        },
                    )
                elif not search_results:
                    await emit_event(
                        ProgressEventType.AGENT_STATUS,
                        {
                            "role": "researcher",
                            "activity": (
                                "Web search returned nothing; "
                                "no external sources were used."
                            ),
                            "state": ExecState.TEAM_READY.value,
                        },
                    )
                scan = sanitize_search_results(search_results)
                if scan.flags:
                    logger.warning(
                        f"Exec    │ Web search tripwire: {summarize_flags(scan.flags)}"
                    )
                    await emit_event(
                        ProgressEventType.AGENT_STATUS,
                        {
                            "role": "researcher",
                            "activity": (
                                f"Flagged {len(scan.flags)} suspicious web "
                                f"snippet(s) ({summarize_flags(scan.flags)}) — "
                                "sanitized before use."
                            )[:500],
                            "state": ExecState.TEAM_READY.value,
                        },
                    )
                for hit in search_results:
                    url = str(hit.get("url", ""))
                    await emit_event(
                        ProgressEventType.SOURCE_FOUND,
                        {
                            "title": str(hit.get("title", "Untitled"))[:200],
                            "domain": urlsplit(url).netloc,
                            "url": url,
                        },
                    )

            # ════════════════════════════════════════════════════════════
            # PHASE 4: INDEPENDENT SOLVING — Each agent works alone
            # ════════════════════════════════════════════════════════════
            state_machine.transition(ExecState.SOLVING)
            await emit_event(
                ProgressEventType.AGENT_STATUS,
                {
                    "role": "",
                    "activity": "Agents solving independently...",
                    "state": ExecState.SOLVING.value,
                },
            )

            # Inject search results for researcher agents
            for agent in agents:
                if hasattr(agent, "search_results"):
                    agent.search_results = search_results
                await emit_event(
                    ProgressEventType.AGENT_STATUS,
                    {
                        "role": agent.agent_type,
                        "activity": "Solving independently...",
                        "state": "working",
                    },
                )

            deadline.raise_if_cancelled()
            outputs = await agent_manager.run_all_independent(
                agents,
                question + attachment_context,
                timeout_s=deadline.timeout_for_call(),
            )
            agent_manager.sync_round_outputs(outputs)
            agent_manager.reroute_critic_family_collisions(agents)
            providers_used = _refresh_providers_used(outputs)

            # Aggregate token usage from independent solving phase
            for o in outputs:
                failed_agent = not _output_succeeded(o)
                await emit_event(
                    ProgressEventType.AGENT_STATUS,
                    {
                        "role": o.agent_type or "solver",
                        "agent_id": o.agent_id,
                        "activity": (
                            "Position ready" if not failed_agent else "Failed"
                        ),
                        "state": "done" if not failed_agent else "failed",
                    },
                )
                total_tokens += o.tokens_used
                _record_call(
                    "solve",
                    o.agent_type or "solver",
                    o.agent_id,
                    o.provider,
                    o.model,
                    o.family,
                    o.input_tokens,
                    o.output_tokens,
                    o.reasoning_tokens,
                    o.tokens_used,
                    1,
                    ok=not failed_agent,
                )
            budget.record_tokens(sum(o.tokens_used for o in outputs))
            # Solve-phase transport failures were already counted by the
            # manager retry path; surface any trips they caused.
            await emit_breaker_trips()

            valid_outputs, missing_roles, agent_outcomes, has_usable_solver = (
                _summarize_team_outcomes(agents, outputs)
            )
            if not has_usable_solver:
                reason = (
                    "No solver produced a valid contribution after retries/fallbacks. "
                    f"Unavailable role(s): {', '.join(missing_roles) or 'solver'}. "
                    "See server logs for details."
                )
                logger.warning("Exec    │ %s %s", execution_id[:8], reason)
                partial_warnings = (
                    [reason]
                    + list(getattr(agent_manager.last_routing, "warnings", []) or [])
                    + warnings
                )
                state_machine.transition(ExecState.FAILED_PARTIAL)
                await emit_event(
                    ProgressEventType.EXECUTION_FAILED_PARTIAL,
                    {
                        "status": "failed_partial",
                        "reason": reason,
                        "answer": "",
                        "missing_roles": missing_roles,
                        "warnings": partial_warnings,
                    },
                )
                workspace.cleanup(execution_id)
                if key_store is not None:
                    key_store.clear()
                return ExecutionResult(
                    answer="",
                    sources=[],
                    consensus_score=0.0,
                    problem_type=plan.problem_type,
                    complexity=plan.complexity,
                    agent_count=len(agents),
                    debate_rounds=0,
                    total_tokens=total_tokens,
                    providers_used=providers_used,
                    status="failed_partial",
                    routing=agent_manager.get_agent_info(),
                    active_assignments=agent_manager.get_active_assignments(),
                    degraded=True,
                    warnings=partial_warnings,
                    call_log=list(call_log),
                    missing_roles=missing_roles,
                    agent_outcomes=agent_outcomes,
                )

            # ════════════════════════════════════════════════════════════
            # PHASE 5: DEBATE — Cross-agent critique rounds
            # ════════════════════════════════════════════════════════════
            round_number = 1
            adversarial_done = False
            state_machine.transition(ExecState.EVALUATING)
            consensus_result = consensus_engine.evaluate(
                valid_outputs,
                round_number,
                time_for_round=budget.has_time_for_debate()
                and deadline.can_start_round(AGENT_CALL_SECONDS),
                # Token budget is the only quota signal the budget
                # controller owns; treat near-exhaustion as quota pressure.
                quota_ok=not budget.is_token_limited(),
                planned_agent_count=len(agents),
            )

            await emit_consensus(consensus_result, round_number)

            # FR-5: stagnation guard — never launch another plain debate after
            # a stagnant round; failed-agent rounds never count as no-change.
            from src.orchestration.stagnation import (
                compute_round_delta,
                needs_debate,
                stagnation_note,
            )

            stagnant_seen = False
            # Debate loop: DEBATE and ADVERSARIAL both mean "not done yet";
            # FINALIZE and FORCE_FINALIZE fall through to synthesis. The
            # deadline is a hard cutoff: once only the synthesis reserve
            # remains, no new round starts and current positions go to
            # synthesis as-is.
            while (
                consensus_result.decision in ("DEBATE", "ADVERSARIAL")
                and budget.can_debate()
                and not budget.should_force_synthesis()
                and not deadline.should_synthesize_now()
            ):
                # User cancellation surfaces here even between phases.
                deadline.raise_if_cancelled()
                if not deadline.can_start_round(AGENT_CALL_SECONDS):
                    logger.info(
                        f"Exec    │ {execution_id[:8]}... out of time for "
                        "another round — synthesizing from current positions"
                    )
                    break
                # FR-5: after a stagnant round, never launch another plain
                # debate — adversarial once, else force-finalize with note.
                if stagnant_seen and consensus_result.decision == "DEBATE":
                    note = stagnation_note()
                    if note not in warnings:
                        warnings.append(note)
                    logger.info("Exec    │ debate stagnated — forcing final synthesis")
                    break
                valid_outputs, missing_roles, agent_outcomes, has_usable_solver = (
                    _summarize_team_outcomes(agents, outputs)
                )
                missing_agent_count = sum(
                    1
                    for o in agent_outcomes
                    if o.get("outcome") in ("failed", "not_run")
                )
                # FR-5: plain debate needs an open disagreement, thin evidence,
                # or missing planned contributions; otherwise skip.
                if consensus_result.decision == "DEBATE" and not needs_debate(
                    consensus_result, missing_contributions=missing_agent_count
                ):
                    logger.info(
                        "Exec    │ no open disagreement or missing evidence — "
                        "skipping further debate"
                    )
                    break
                valid_round_outputs = [
                    o for o in valid_outputs if o.failed_round is None
                ]
                all_mutually_supporting = (
                    round_number >= 2
                    and len(valid_round_outputs) >= 2
                    and all(
                        bool(getattr(o, "supports", None))
                        and not getattr(o, "disagrees_with", None)
                        for o in valid_round_outputs
                    )
                )
                if (
                    plan.complexity == "low"
                    and not plan.needs_research
                    and missing_agent_count == 0
                    and not consensus_result.open_disagreements
                    and consensus_result.factors.get("contradiction_ratio", 1.0) == 0.0
                    and consensus_result.average_confidence >= 0.75
                    and consensus_result.decision != "ADVERSARIAL"
                    and not (stagnant_seen and not adversarial_done)
                    and (
                        all_mutually_supporting
                        or _low_complexity_positions_agree(
                            valid_round_outputs,
                            plan.problem_type,
                            consensus_result.factors.get("agreement", 0.0),
                        )
                    )
                ):
                    logger.info(
                        "Exec    │ low-complexity unanimous agreement — "
                        "skipping redundant debate/adversarial rounds"
                    )
                    break
                if (
                    consensus_result.decision == "ADVERSARIAL"
                    or (stagnant_seen and not adversarial_done)
                ) and not adversarial_done:
                    adversarial_done = True
                    # The strike is a targeted round: EVALUATING → DEBATING.
                    state_machine.transition(ExecState.DEBATING)

                    def _record_adversarial_usage(challenge: AgentOutput) -> None:
                        nonlocal total_tokens
                        total_tokens += challenge.tokens_used
                        budget.record_tokens(challenge.tokens_used)
                        _record_call(
                            "adversarial",
                            challenge.agent_type or "critic",
                            challenge.agent_id,
                            challenge.provider,
                            challenge.model,
                            challenge.family,
                            challenge.input_tokens,
                            challenge.output_tokens,
                            challenge.reasoning_tokens,
                            challenge.tokens_used,
                            round_number,
                            ok=_output_succeeded(challenge),
                        )

                    try:
                        challenged = await self._run_adversarial_round(
                            consensus_engine,
                            agents,
                            question,
                            outputs,
                            round_number,
                            budget,
                            emit_event,
                            agent_manager,
                            timeout_s=deadline.timeout_for_call(),
                            attachment_context=attachment_context,
                            on_critique_activity=partial(
                                emit_critique_activity,
                                round_number,
                                "adversarial",
                            ),
                            on_failed_output=_record_adversarial_usage,
                        )
                    except TimeoutError:
                        logger.warning(
                            "Exec    │ Adversarial challenge timed out; "
                            "proceeding to synthesis"
                        )
                        await emit_breaker_trips()
                        state_machine.transition(ExecState.EVALUATING)
                        break
                    await emit_breaker_trips()
                    if challenged is not None:
                        outputs, consensus_result, challenge = challenged
                        if challenge is not None:
                            agent_manager.sync_round_outputs([challenge])
                            providers_used = _refresh_providers_used([challenge])
                            _record_adversarial_usage(challenge)
                        budget.record_debate_round()
                        state_machine.transition(ExecState.EVALUATING)
                        await emit_consensus(consensus_result, round_number)
                        continue
                    if (
                        not budget.can_debate()
                        or budget.should_force_synthesis()
                        or deadline.should_synthesize_now()
                        or not deadline.can_start_round(AGENT_CALL_SECONDS)
                    ):
                        logger.info(
                            "Exec    │ Budget or deadline reached after adversarial "
                            "strike; proceeding to synthesis"
                        )
                        state_machine.transition(ExecState.EVALUATING)
                        break
                    # No eligible critic (or the strike failed):
                    # fall through to a normal debate round (already in
                    # DEBATING when the strike was attempted).
                if state_machine.state != ExecState.DEBATING:
                    state_machine.transition(ExecState.DEBATING)
                round_number += 1

                await emit_event(
                    ProgressEventType.ROUND_STARTED,
                    {"round": round_number, "goal": f"Debate round {round_number}"},
                )

                # Circuit breaker: agents whose (model, role) tripped are
                # swapped onto a healthy model before the round (same
                # agent_id, so supports/disagrees_with refs keep working).
                for idx, agent in enumerate(list(agents)):
                    if agent_manager.should_avoid(agent.model, agent.agent_type):
                        label = agent_manager.reroute_open_circuit(agent)
                        if label is not None:
                            agents[idx] = agent_manager.agents[agent.agent_id]
                            await emit_event(
                                ProgressEventType.AGENT_STATUS,
                                {
                                    "role": agent.agent_type,
                                    "activity": (
                                        f"Circuit breaker rerouted {agent.agent_id} "
                                        f"({agent.agent_type}) to {label} after "
                                        "repeated failures."
                                    )[:500],
                                    "state": state_machine.state.value,
                                },
                            )
                        else:
                            logger.warning(
                                f"Exec    │ {agent.agent_id} circuit-open but no "
                                "healthy fallback; keeping original model"
                            )

                collision_reroutes = agent_manager.reroute_critic_family_collisions(
                    agents
                )
                if collision_reroutes:
                    for agent_id, label in collision_reroutes:
                        await emit_event(
                            ProgressEventType.AGENT_STATUS,
                            {
                                "role": "critic",
                                "activity": (
                                    f"Rerouted {agent_id} (critic) to {label} to "
                                    "preserve solver-critic family independence."
                                )[:500],
                                "state": state_machine.state.value,
                            },
                        )

                # Run debate round
                prev_outputs = list(outputs)
                prev_contradiction = float(
                    (consensus_result.factors or {}).get("contradiction_ratio", 0.0)
                    or 0.0
                )
                settled_ids: set[str] = set()
                local_only_failure_ids: set[str] = set()

                def _on_debate_settled(
                    settled_agent: object,
                    settled_outcome: AgentOutput | BaseException,
                ) -> None:
                    aid = str(getattr(settled_agent, "agent_id", "") or "")
                    if not aid:
                        return
                    settled_ids.add(aid)
                    if isinstance(
                        settled_outcome, (RoundDeadlineExceeded, AgentValidationError)
                    ):
                        local_only_failure_ids.add(aid)
                    role = str(getattr(settled_agent, "agent_type", "") or "")
                    if isinstance(settled_outcome, asyncio.CancelledError):
                        agent_manager._clear_inflight_fallback(role, aid)
                        agent_manager.record_attempt_outcome(aid, "not_run")
                    elif isinstance(
                        settled_outcome, BaseException
                    ) or not is_successful_output(settled_outcome):
                        agent_manager._clear_inflight_fallback(role, aid)
                        agent_manager.record_attempt_outcome(aid, "failed")
                    else:
                        agent_manager.sync_round_outputs([settled_outcome])

                # Debate critiques bypass the manager retry path, so record
                # this round's transport failures here for the breaker,
                # per-run and cross-run alike. Schema-valid unusable replies
                # are handled in-run without calling on_agent_failed.
                def record_agent_failure(agent: BaseAgent) -> None:
                    failed_model = (
                        getattr(agent, "_last_attempted_model", None) or agent.model
                    )
                    agent_manager.breaker.record_failure(failed_model, agent.agent_type)
                    # Assembly's own deadline and validation/independence refusals
                    # say nothing about provider transport health.
                    if agent.agent_id not in local_only_failure_ids:
                        cross_run_health().record_failure(
                            failed_model, agent.agent_type
                        )

                try:
                    outputs = await debate_manager.run_debate_round(
                        agents=agents,
                        current_outputs=outputs,
                        question=question,
                        round_number=round_number,
                        timeout_s=deadline.timeout_for_call(),
                        attachment_context=attachment_context,
                        on_critique_activity=partial(
                            emit_critique_activity, round_number, "debate"
                        ),
                        on_agent_failed=record_agent_failure,
                        on_agent_settled=_on_debate_settled,
                    )
                    agent_manager.sync_round_outputs(outputs)
                    budget.record_debate_round()
                except asyncio.CancelledError:
                    for agent in agents:
                        if agent.agent_id in settled_ids:
                            continue
                        agent_manager._clear_inflight_fallback(
                            agent.agent_type, agent.agent_id
                        )
                        agent_manager.record_attempt_outcome(agent.agent_id, "not_run")
                    raise
                finally:
                    # Also when cancelled, so calls that had already ended keep
                    # their outcome instead of the started event's zeros.
                    await emit_critique_activity(
                        round_number, "debate", debate_manager.last_critique_activity
                    )
                await emit_breaker_trips()

                # Aggregate token usage from debate round (fresh calls only;
                # carry-forwards with failed_round == round_number reuse stale
                # output and must not double-count tokens). Unusable replies
                # from this round are tracked separately so their tokens count
                # once without attributing them to providers_used.
                fresh = [o for o in outputs if o.failed_round != round_number]
                failed_debate = list(
                    getattr(debate_manager, "last_failed_outputs", []) or []
                )
                if hasattr(debate_manager, "last_failed_outputs"):
                    debate_manager.last_failed_outputs = []
                providers_used = _refresh_providers_used(fresh)
                round_tokens = sum(o.tokens_used for o in fresh) + sum(
                    o.tokens_used for o in failed_debate
                )
                total_tokens += round_tokens
                budget.record_tokens(round_tokens)
                for o in fresh:
                    _record_call(
                        "debate",
                        o.agent_type or "solver",
                        o.agent_id,
                        o.provider,
                        o.model,
                        o.family,
                        o.input_tokens,
                        o.output_tokens,
                        o.reasoning_tokens,
                        o.tokens_used,
                        round_number,
                        ok=_output_succeeded(o),
                    )
                for o in failed_debate:
                    _record_call(
                        "debate",
                        o.agent_type or "solver",
                        o.agent_id,
                        o.provider,
                        o.model,
                        o.family,
                        o.input_tokens,
                        o.output_tokens,
                        o.reasoning_tokens,
                        o.tokens_used,
                        round_number,
                        ok=False,
                    )

                # Re-evaluate consensus (valid outputs only)
                valid_outputs, missing_roles, agent_outcomes, has_usable_solver = (
                    _summarize_team_outcomes(agents, outputs)
                )
                force = budget.should_force_synthesis()
                state_machine.transition(ExecState.EVALUATING)
                consensus_result = consensus_engine.evaluate(
                    valid_outputs,
                    round_number,
                    force_finalize=force,
                    time_for_round=budget.has_time_for_debate()
                    and deadline.can_start_round(AGENT_CALL_SECONDS),
                    quota_ok=not budget.is_token_limited(),
                    allow_adversarial=not adversarial_done,
                    planned_agent_count=len(agents),
                )

                await emit_event(
                    ProgressEventType.ROUND_FINISHED,
                    {
                        "round": round_number,
                        "outcome": f"Round {round_number} complete: "
                        f"{consensus_result.decision}",
                    },
                )
                await emit_consensus(consensus_result, round_number)
                # FR-5: stagnant rounds emit round.stagnated (no extra LLM).
                try:
                    curr_contradiction = float(
                        (consensus_result.factors or {}).get("contradiction_ratio", 0.0)
                        or 0.0
                    )
                except (TypeError, ValueError):
                    curr_contradiction = 0.0
                delta = compute_round_delta(
                    prev_outputs,
                    outputs,
                    prev_contradiction,
                    curr_contradiction,
                    consensus_result.new_info_rate,
                    round_number,
                )
                if delta.stagnant:
                    stagnant_seen = True
                    await emit_event(
                        ProgressEventType.ROUND_STAGNATED,
                        {
                            "round": round_number,
                            "reason": delta.reason[:500],
                            "delta": delta.to_dict(),
                        },
                    )
                    if adversarial_done:
                        note = stagnation_note()
                        if note not in warnings:
                            warnings.append(note)
                        logger.info(
                            "Exec    │ debate stagnated after adversarial — "
                            "forcing final synthesis"
                        )
                        break

            # ════════════════════════════════════════════════════════════
            # PHASE 6: FINAL SYNTHESIS — Produce the answer
            # ════════════════════════════════════════════════════════════
            valid_outputs, missing_roles, agent_outcomes, has_usable_solver = (
                _summarize_team_outcomes(agents, outputs)
            )
            if not has_usable_solver:
                reason = (
                    "No solver produced a valid contribution after retries/fallbacks. "
                    f"Unavailable role(s): {', '.join(missing_roles) or 'solver'}. "
                    "See server logs for details."
                )
                partial_warnings = (
                    [reason]
                    + list(getattr(agent_manager.last_routing, "warnings", []) or [])
                    + warnings
                )
                state_machine.transition(ExecState.FAILED_PARTIAL)
                await emit_event(
                    ProgressEventType.EXECUTION_FAILED_PARTIAL,
                    {
                        "status": "failed_partial",
                        "reason": reason,
                        "answer": "",
                        "missing_roles": missing_roles,
                        "warnings": partial_warnings,
                    },
                )
                workspace.cleanup(execution_id)
                if key_store is not None:
                    key_store.clear()
                return ExecutionResult(
                    answer="",
                    sources=[],
                    consensus_score=0.0,
                    problem_type=plan.problem_type,
                    complexity=plan.complexity,
                    agent_count=len(agents),
                    debate_rounds=round_number,
                    total_tokens=total_tokens,
                    providers_used=providers_used,
                    status="failed_partial",
                    routing=agent_manager.get_agent_info(),
                    active_assignments=agent_manager.get_active_assignments(),
                    degraded=True,
                    warnings=partial_warnings,
                    call_log=list(call_log),
                    missing_roles=missing_roles,
                    agent_outcomes=agent_outcomes,
                )

            has_team_sources = any(bool(o.sources) for o in valid_outputs)
            final_consensus_score = effective_consensus_score(
                consensus_result,
                needs_research=bool(plan.needs_research),
                has_sources=has_team_sources,
            )
            # Decided by the formula used, not by whether the number changed:
            # both formulas can give the same score.
            if uses_no_sources_blend(
                consensus_result,
                needs_research=bool(plan.needs_research),
                has_sources=has_team_sources,
            ):
                await emit_event(
                    ProgressEventType.CONSENSUS_UPDATED,
                    {
                        "score": final_consensus_score,
                        **consensus_breakdown(consensus_result),
                        "score_basis": "no_sources",
                        "new_info_rate": consensus_result.new_info_rate,
                        "decision": consensus_result.decision,
                        "reason": consensus_result.reason,
                        "round": round_number,
                    },
                )

            deadline.raise_if_cancelled()
            state_machine.transition(ExecState.SYNTHESIZING)
            await emit_event(ProgressEventType.SYNTHESIS_STARTED, {})

            # Create synthesizer agent
            synthesizer = agent_manager.create_agent(
                agent_type="synthesizer",
                role_description="Final Answer Synthesizer",
                problem_type=plan.problem_type,
                complexity=plan.complexity,
                time_budget_minutes=time_budget_minutes,
                allowed_families=allowed_families,
            )

            # Cast to SynthesizerAgent for the synthesize() method
            assert isinstance(synthesizer, SynthesizerAgent)

            # Bounded by whatever wall-clock remains (floored): synthesis
            # must finish even when the deadline already passed, because
            # there is nothing else left to produce an answer.
            synth_budget = deadline.synthesis_timeout()
            attempt_timeout = max(12.0, min(35.0, synth_budget * 0.6))
            synthesis_succeeded = False
            try:
                async with asyncio.timeout(deadline.synthesis_timeout()):
                    final_output = await synthesizer.synthesize(
                        question=question + attachment_context,
                        agent_outputs=valid_outputs,
                        consensus_score=final_consensus_score,
                        debate_rounds=round_number,
                        providers_used=providers_used,
                        attempt_timeout_s=attempt_timeout,
                    )
                synthesis_succeeded = _output_succeeded(final_output)
                if not synthesis_succeeded:
                    raise AgentValidationError(
                        "synthesis returned an unusable reply",
                        output=final_output,
                    )
                numbered_sources = final_output._numbered_sources
            except (
                TimeoutError,
                ProviderError,
                AgentValidationError,
                QuotaExhausted,
            ) as synth_exc:
                if not valid_outputs:
                    synth_routing = getattr(synthesizer, "_routing", None)
                    if synth_routing is not None:
                        agent_manager._decisions[synthesizer.agent_id] = synth_routing
                    agent_manager.record_attempt_outcome(synthesizer.agent_id, "failed")
                    raise
                logger.warning(
                    "Synth   │ Synthesis failed (%s); falling back to strongest team output",
                    type(synth_exc).__name__,
                )
                best = max(valid_outputs, key=lambda o: o.calibrated_confidence)
                numbered_sources = best._numbered_sources
                uncertainties = list(best.remaining_uncertainty)
                uncertainties.append(
                    "Final synthesis was unavailable. Showing the completed team position with the highest calibrated confidence."
                )
                failed_reply = (
                    synth_exc.output
                    if isinstance(synth_exc, AgentValidationError)
                    else None
                )
                synth_usage = getattr(synthesizer, "last_usage", {}) or {}
                has_synth_usage = any(
                    int(synth_usage.get(k, 0) or 0) > 0
                    for k in (
                        "total_tokens",
                        "input_tokens",
                        "output_tokens",
                        "reasoning_tokens",
                    )
                )
                default_provider = (
                    getattr(getattr(synthesizer, "provider", None), "provider_name", "")
                    or ""
                )
                default_model = str(getattr(synthesizer, "model", "") or "")
                default_family = str(getattr(synthesizer, "family", "") or "")
                if failed_reply is not None:
                    synth_provider = (
                        str(getattr(failed_reply, "provider", "") or "")
                        or default_provider
                    )
                    synth_model = (
                        str(getattr(failed_reply, "model", "") or "") or default_model
                    )
                    same_provider = (
                        not default_provider or synth_provider == default_provider
                    )
                    synth_family = str(getattr(failed_reply, "family", "") or "") or (
                        default_family if same_provider else ""
                    )
                else:
                    synth_provider = default_provider
                    synth_model = default_model
                    synth_family = default_family
                use_reply_tokens = failed_reply is not None and not has_synth_usage
                final_output = AgentOutput(
                    agent_id=synthesizer.agent_id,
                    agent_type="synthesizer",
                    position=best.position
                    + attribution_footer(len(outputs), providers_used),
                    reasoning_summary=(
                        "Synthesizer fallback from strongest completed team output."
                    ),
                    confidence=best.confidence,
                    confidence_raw=best.confidence_raw,
                    evidence=list(best.evidence),
                    sources=list(best.sources),
                    remaining_uncertainty=uncertainties,
                    provider=synth_provider,
                    model=synth_model,
                    family=synth_family,
                    tokens_used=(
                        int(getattr(failed_reply, "tokens_used", 0) or 0)
                        if use_reply_tokens
                        else int(synth_usage.get("total_tokens", 0) or 0)
                    ),
                    input_tokens=(
                        int(getattr(failed_reply, "input_tokens", 0) or 0)
                        if use_reply_tokens
                        else int(synth_usage.get("input_tokens", 0) or 0)
                    ),
                    output_tokens=(
                        int(getattr(failed_reply, "output_tokens", 0) or 0)
                        if use_reply_tokens
                        else int(synth_usage.get("output_tokens", 0) or 0)
                    ),
                    reasoning_tokens=(
                        int(getattr(failed_reply, "reasoning_tokens", 0) or 0)
                        if use_reply_tokens
                        else int(synth_usage.get("reasoning_tokens", 0) or 0)
                    ),
                    outcome="failed",
                )
                warnings.append(
                    "Synthesis timed out; answer reflects the strongest completed team position."
                    if isinstance(synth_exc, TimeoutError)
                    else "Synthesis failed; answer reflects the strongest completed team position."
                )

            synth_routing = getattr(synthesizer, "_routing", None)
            if synth_routing is not None:
                agent_manager._decisions[synthesizer.agent_id] = synth_routing
            agent_manager.record_attempt_outcome(
                synthesizer.agent_id,
                (final_output.outcome or "primary_success")
                if synthesis_succeeded
                else "failed",
            )

            # Aggregate token usage from synthesis
            if synthesis_succeeded:
                providers_used = _refresh_providers_used([final_output])
            total_tokens += final_output.tokens_used
            budget.record_tokens(final_output.tokens_used)
            _record_call(
                "synthesis",
                final_output.agent_type or "synthesizer",
                final_output.agent_id,
                final_output.provider,
                final_output.model,
                final_output.family,
                final_output.input_tokens,
                final_output.output_tokens,
                final_output.reasoning_tokens,
                final_output.tokens_used,
                round_number,
                ok=synthesis_succeeded,
            )

            # ════════════════════════════════════════════════════════════
            # DONE — Compose the final answer and return the result
            # ════════════════════════════════════════════════════════════
            output_families = {
                str(o.family).strip()
                for o in valid_outputs
                if str(getattr(o, "family", "") or "").strip()
            }
            family_degraded = (
                bool(getattr(agent_manager.last_routing, "degraded", False))
                or len(output_families) == 1
            )
            role_degraded = bool(missing_roles)
            is_degraded = (
                bool(getattr(agent_manager.last_routing, "degraded", False))
                or role_degraded
            )

            claim_candidates, _, _, _ = extract_claim_source_candidates(
                final_output.position,
                list(final_output.evidence),
                numbered_sources,
            )
            evaluated_assessments = None
            if (
                claim_candidates or has_recorded_verifier_call(router)
            ) and not deadline.cancel_requested:
                verify_attempts: list[VerifierAttemptUsage] = []
                verify_usage_recorded = False

                def _track_verify_usage(attempt: VerifierAttemptUsage) -> None:
                    verify_attempts.append(attempt)

                def _flush_verify_usage(
                    *, fallback_run: object = None, force_failed: bool = False
                ) -> None:
                    nonlocal total_tokens, verify_usage_recorded
                    if verify_usage_recorded:
                        return
                    verify_usage_recorded = True
                    if verify_attempts:
                        for attempt in verify_attempts:
                            total_tokens += attempt.total_tokens
                            budget.record_tokens(attempt.total_tokens)
                            _record_call(
                                "verification",
                                "claim_verifier",
                                "claim_verifier",
                                attempt.provider,
                                attempt.model,
                                attempt.family,
                                attempt.input_tokens,
                                attempt.output_tokens,
                                attempt.reasoning_tokens,
                                attempt.total_tokens,
                                round_number,
                                ok=False if force_failed else attempt.ok,
                            )
                    elif fallback_run is not None and (
                        getattr(fallback_run, "called_model", False)
                        or getattr(fallback_run, "total_tokens", 0)
                    ):
                        run_tokens = int(getattr(fallback_run, "total_tokens", 0) or 0)
                        total_tokens += run_tokens
                        budget.record_tokens(run_tokens)
                        _record_call(
                            "verification",
                            "claim_verifier",
                            "claim_verifier",
                            str(getattr(fallback_run, "provider", "") or ""),
                            str(getattr(fallback_run, "model", "") or ""),
                            str(getattr(fallback_run, "family", "") or ""),
                            int(getattr(fallback_run, "input_tokens", 0) or 0),
                            int(getattr(fallback_run, "output_tokens", 0) or 0),
                            int(getattr(fallback_run, "reasoning_tokens", 0) or 0),
                            run_tokens,
                            round_number,
                            ok=False
                            if force_failed
                            else (not bool(getattr(fallback_run, "failed", False))),
                        )
                    elif force_failed:
                        _record_call(
                            "verification",
                            "claim_verifier",
                            "claim_verifier",
                            "",
                            "",
                            "",
                            0,
                            0,
                            0,
                            0,
                            round_number,
                            ok=False,
                        )

                try:
                    verify_run = await evaluate_claim_support(
                        candidates=claim_candidates,
                        sources_pool=numbered_sources,
                        retrieved_sources=search_results,
                        router=router,
                        time_budget_minutes=time_budget_minutes,
                        allowed_families=allowed_families,
                        remaining_seconds=deadline.remaining(),
                        on_usage=_track_verify_usage,
                    )
                except asyncio.CancelledError:
                    if verify_attempts:
                        _flush_verify_usage(force_failed=True)
                    raise
                except Exception as verify_exc:  # noqa: BLE001 — preserve synthesized answer on unexpected verifier error
                    logger.warning(
                        "Verify  │ Claim verification raised unexpected %s; keeping answer unassessed",
                        type(verify_exc).__name__,
                    )
                    _flush_verify_usage(force_failed=True)
                    warnings.append(
                        "Claim-support evaluation failed; cited sources remain unassessed."
                    )
                else:
                    _flush_verify_usage(fallback_run=verify_run)
                    warnings.extend(verify_run.warnings)
                    evaluated_assessments = verify_run.assessments

            composed = compose_final_answer(
                agent_outputs=valid_outputs,
                consensus_score=final_consensus_score,
                open_disagreements=consensus_result.open_disagreements,
                sources_pool=numbered_sources,
                debate_rounds=round_number,
                disagreements_resolved=disagreements_resolved,
                agent_count=len(agents),
                providers_used=providers_used,
                synth_position=final_output.position,
                synth_uncertainty=list(final_output.remaining_uncertainty),
                synth_evidence=list(final_output.evidence),
                research_degraded=_research_degraded(agents, call_log),
                research_failures=agent_manager.breaker.failures_for_role("researcher"),
                circuit_breaker_trips=[
                    f"{trip.get('model')} on {trip.get('role')}"
                    for trip in agent_manager.breaker.trips
                ],
                family_degraded=family_degraded,
                missing_roles=missing_roles,
                role_degraded=role_degraded,
                claim_assessments=evaluated_assessments,
            )
            warnings.extend(composed.warnings)
            sources = [s.model_dump() for s in composed.sources]

            # DEGRADED (single-family or missing-role) teams cannot claim High confidence.
            raw_label = confidence_label(final_consensus_score)
            completed_label = cap_label_for_degraded(
                raw_label, family_degraded or role_degraded
            )
            if raw_label.lower() == "high" and completed_label.lower() in {
                "moderate",
                "medium",
            }:
                if role_degraded and not family_degraded:
                    warnings.append(
                        f"Incomplete team (unavailable role(s): {', '.join(missing_roles)}): "
                        "confidence reduced from High to Moderate."
                    )
                else:
                    warnings.append(
                        "Single model family: no independent verification; "
                        "confidence reduced from High to Moderate."
                    )

            result = ExecutionResult(
                answer=composed.answer_markdown,
                sources=sources,
                consensus_score=final_consensus_score,
                problem_type=plan.problem_type,
                complexity=plan.complexity,
                agent_count=len(agents),
                debate_rounds=round_number,
                total_tokens=total_tokens,
                providers_used=providers_used,
                status="completed",
                routing=agent_manager.get_agent_info(),
                active_assignments=agent_manager.get_active_assignments(),
                degraded=is_degraded,
                warnings=list(getattr(agent_manager.last_routing, "warnings", []) or [])
                + warnings,
                verification=composed.verification.to_dict(),
                claim_assessments=serialize_claim_assessments(composed),
                call_log=list(call_log),
                missing_roles=missing_roles,
                agent_outcomes=agent_outcomes,
            )

            state_machine.transition(ExecState.COMPLETED)
            await emit_event(
                ProgressEventType.EXECUTION_COMPLETED,
                {
                    "status": "completed",
                    "answer": result.answer,
                    "sources": result.sources,
                    "confidence_label": completed_label,
                    "consensus_score": result.consensus_score,
                    "agent_count": result.agent_count,
                    "providers_used": result.providers_used,
                    "tokens_used": total_tokens,
                    "debate_rounds": round_number,
                    "elapsed_seconds": round(budget.state.elapsed_seconds, 1),
                    "resolved_disagreement_count": result.verification.get(
                        "disagreements_resolved"
                    ),
                    "verification": result.verification,
                    "claim_assessments": result.claim_assessments,
                    "critique_activity": list(critique_activity.values()),
                    "degraded": result.degraded,
                    "warnings": result.warnings,
                    "missing_roles": result.missing_roles,
                },
            )

            logger.info(
                f"═══ EXECUTION COMPLETE: {execution_id[:8]}... ═══\n"
                f"    Consensus: {final_consensus_score:.0%}\n"
                f"    Agents: {len(agents)}\n"
                f"    Debate rounds: {round_number}\n"
                f"    Time: {budget.state.elapsed_seconds:.1f}s"
            )

            # Cleanup workspace
            workspace.cleanup(execution_id)

            # Drop per-request keys: they must not outlive this run.
            if key_store is not None:
                key_store.clear()

            return result

        except PinViolationError:
            # Bench family pins cannot serve a role: clean up exactly like
            # the failure path (workspace + per-request keys) but re-raise
            # so the bench records a PinViolation instead of a generic
            # failure. Unreachable in production (pins are bench-only).
            logger.error(f"═══ EXECUTION PIN-VIOLATION: {execution_id[:8]}... ═══")
            workspace.cleanup(execution_id)
            if key_store is not None:
                key_store.clear()
            raise
        except asyncio.CancelledError:
            # User cancellation (API cancel endpoint or deadline flag):
            # no new work, keys wiped, state CANCELLED from anywhere.
            logger.info(f"═══ EXECUTION CANCELLED: {execution_id[:8]}... ═══")
            try:
                if not state_machine.terminal:
                    state_machine.transition(ExecState.CANCELLED)
            except InvalidStateTransition as e:
                logger.warning(f"Exec    │ Cancel transition issue: {e}")
            workspace.cleanup(execution_id)
            if key_store is not None:
                key_store.clear()
            try:
                await emit_event(
                    ProgressEventType.EXECUTION_CANCELLED,
                    {
                        "status": "cancelled",
                        "reason": "Execution cancelled by user.",
                    },
                )
            except Exception as e:  # noqa: BLE001 — best-effort final event only
                logger.debug(f"Exec    │ Cancel event unsent: {e}")
            return ExecutionResult(
                answer="",
                sources=[],
                consensus_score=0.0,
                problem_type="unknown",
                complexity="unknown",
                agent_count=0,
                debate_rounds=0,
                total_tokens=total_tokens,
                status="cancelled",
                routing=(
                    agent_manager.get_agent_info()
                    if "agent_manager" in locals()
                    else []
                ),
                active_assignments=(
                    agent_manager.get_active_assignments()
                    if "agent_manager" in locals()
                    else []
                ),
                call_log=list(call_log) if "call_log" in locals() else [],
            )
        except Exception as e:  # noqa: BLE001 — execution must fail closed, never crash the worker
            # Server side keeps the full (masked) error; clients get a
            # generic message — exception text may carry provider details.
            logger.error(
                "═══ EXECUTION FAILED: %s... (error_type=%s) ═══",
                execution_id[:8],
                type(e).__name__,
            )
            await emit_event(
                ProgressEventType.EXECUTION_FAILED_PARTIAL,
                {
                    "status": "failed",
                    "reason": "Execution failed; see server logs for details.",
                    "answer": "",
                },
            )
            workspace.cleanup(execution_id)
            if key_store is not None:
                key_store.clear()
            return ExecutionResult(
                answer="An error occurred while processing your question. Please try again.",
                sources=[],
                consensus_score=0.0,
                problem_type="unknown",
                complexity="unknown",
                agent_count=0,
                debate_rounds=0,
                total_tokens=0,
                status="failed",
                routing=(
                    agent_manager.get_agent_info()
                    if "agent_manager" in locals()
                    else []
                ),
                active_assignments=(
                    agent_manager.get_active_assignments()
                    if "agent_manager" in locals()
                    else []
                ),
                call_log=list(call_log) if "call_log" in locals() else [],
            )
        finally:
            # The run settled: drop the deadline registration so a later
            # cancel request correctly reports "unknown run".
            self._deadlines.pop(execution_id, None)
            # Routers built from request keys or supplied by the request
            # context are run-owned. Shared APP_MODE routers stay open.
            if router_override is not None or key_store is not None:
                close_router = getattr(router, "aclose", None)
                if callable(close_router):
                    try:
                        await close_router()
                    except Exception as cleanup_error:  # noqa: BLE001 — preserve the run result
                        logger.warning(
                            "Exec    │ Provider cleanup failed (type=%s)",
                            type(cleanup_error).__name__,
                        )

    @staticmethod
    def _advisory_capacity_check(
        router, question: str
    ) -> tuple[list[str], dict | None]:
        """WORKFLOW section 4 review: what can this run afford?

        Advisory only — findings become warnings on the result, never a
        veto. Anything failing here degrades to silence, never to a crash:
        the planner and consensus still do their jobs.

        Returns (warnings, quota payload or None): a quota.warning event
        goes out only when the verdict actually downgrades the tier or
        finds nothing affordable.
        """
        snapshot = getattr(router, "quota_snapshot", None)
        if not callable(snapshot):
            return [], None
        try:
            keys = [
                KeyBudget(
                    provider=entry.get("provider", "unknown"),
                    rpm_limit=entry.get("rpm_limit"),
                    rpd_remaining=entry.get("rpd_remaining"),
                    tpm_limit=entry.get("tpm_limit"),
                    tpd_remaining=entry.get("tpd_remaining"),
                )
                for entry in snapshot()
            ]
            suggestion = heuristic_suggestion(extract_current_question(question))
            # Tier is unknown before planning; use the largest tier so the
            # review reflects total affordable capacity, not a tier cap.
            verdict = plan_capacity(keys, 15, suggestion)
            logger.info(
                f"Capacity │ Advisory check: {verdict.explanation} "
                f"(affordable={verdict.affordable_calls})"
            )
            quota_payload = None
            if verdict.affordable_calls is not None and (
                verdict.downgraded or not verdict.feasible
            ):
                quota_payload = {
                    "provider": "aggregate",
                    "remaining": float(verdict.affordable_calls),
                    "detail": verdict.explanation[:200],
                }
            return list(verdict.warnings), quota_payload
        except Exception as e:  # noqa: BLE001 — advisory only, never break the run
            logger.warning(
                "Capacity │ Advisory check skipped (type=%s)", type(e).__name__
            )
            return [], None

    async def _run_adversarial_round(
        self,
        consensus_engine,
        agents,
        question: str,
        outputs,
        round_number: int,
        budget,
        emit_event,
        agent_manager=None,
        timeout_s: float | None = None,
        attachment_context: str = "",
        on_critique_activity: Callable[[dict[str, int]], Awaitable[None]] | None = None,
        on_failed_output: Callable[[AgentOutput], None] | None = None,
    ):
        """One WORKFLOW 5b strike: a different-family critic attacks the consensus.

        Returns (outputs, report, challenge_output), or None when there is
        no eligible critic or the strike itself fails — the caller then runs
        a normal debate round instead. ``emit_event`` is the recorder-backed
        emitter so the strike announcement keeps the run's dense sequence.
        challenge_output is the critic's fresh AgentOutput (with per-call
        input/output/reasoning tokens) or None.
        """
        from src.orchestration.consensus import ConsensusEngine

        critics = [a for a in agents if a.agent_type == "critic"]
        critic = ConsensusEngine.select_adversarial_critic(critics, outputs)
        if critic is None:
            logger.info(
                "Orchestrator │ No different-family critic for adversarial "
                "round — debating normally"
            )
            return None

        if attachment_context:
            # The agent is run-local; this metadata is not retained outside
            # this execution and is consumed by its prompt builder.
            critic.attachment_context = attachment_context

        await emit_event(
            ProgressEventType.ROUND_STARTED,
            {
                "round": round_number,
                "goal": f"Adversarial challenge by {critic.agent_id} — "
                "assuming the consensus is wrong",
            },
        )

        # The strike reviews peers' answers; with none there is no critique.
        critic_family = (getattr(critic, "family", "") or "").strip()
        has_peers = any(
            o.agent_id != critic.agent_id
            and _output_succeeded(o)
            and (
                not critic_family
                or (getattr(o, "family", "") or "").strip() != critic_family
            )
            for o in outputs
        )

        async def report_critique(completed: int = 0, failed: int = 0) -> None:
            if on_critique_activity is not None and has_peers:
                await on_critique_activity(
                    {
                        "attempted": 1,
                        "completed": completed,
                        "failed": failed,
                        "independent_reruns": 0,
                    }
                )

        # Runs alongside the strike: the critic's call has begun by the time the
        # attempt is reported, and it never waits for event delivery.
        started = asyncio.create_task(report_critique())

        async def report_outcome(completed: int = 0, failed: int = 0) -> None:
            # The started event comes first, but delivery is best effort: a
            # blocked subscriber must not hold up recovery or synthesis.
            try:
                await asyncio.wait({started}, timeout=PROGRESS_SEND_SECONDS)
            finally:
                # Also when the run is cancelled during the wait: the strike has
                # ended, so its outcome is still reported before the run closes.
                started.cancel()
                try:
                    async with asyncio.timeout(PROGRESS_SEND_SECONDS):
                        await report_critique(completed=completed, failed=failed)
                except TimeoutError:
                    logger.warning(
                        "Orchestrator │ Critique outcome not delivered in time; "
                        "continuing"
                    )

        def _clear_inflight() -> None:
            clear = getattr(agent_manager, "_clear_inflight_fallback", None)
            if callable(clear):
                clear(critic.agent_type, critic.agent_id)

        def _record_outcome(outcome: str) -> None:
            record = getattr(agent_manager, "record_attempt_outcome", None)
            if callable(record):
                record(critic.agent_id, outcome)

        deadline_cm: asyncio.Timeout | None = None
        try:
            async with asyncio.timeout(timeout_s) as deadline_cm:
                adv_result = await consensus_engine.adversarial_round(
                    critic,
                    question,
                    outputs,
                    round_number,
                    time_for_round=budget.has_time_for_debate(),
                    quota_ok=not budget.is_token_limited(),
                    planned_agent_count=len(agents),
                )
        except TimeoutError:
            _clear_inflight()
            _record_outcome("failed")
            if agent_manager is not None:
                failed_model = (
                    getattr(critic, "_last_attempted_model", None) or critic.model
                )
                agent_manager.breaker.record_failure(failed_model, critic.agent_type)
                if deadline_cm is not None and not deadline_cm.expired():
                    from src.orchestration.circuit_breaker import cross_run_health

                    cross_run_health().record_failure(failed_model, critic.agent_type)
            # Let the caller route directly to synthesis; falling back to a
            # normal debate round here could consume the reserved final window.
            await report_outcome(failed=1)
            raise
        except Exception as e:  # noqa: BLE001 — a failed strike must not kill the run
            logger.error(
                "Orchestrator │ Adversarial round failed (type=%s)", type(e).__name__
            )
            _clear_inflight()
            _record_outcome("failed")
            failed_output = e.output if isinstance(e, AgentValidationError) else None
            if failed_output is not None and on_failed_output is not None:
                on_failed_output(failed_output)
            if agent_manager is not None:
                from src.orchestration.agent_manager import RETRYABLE_ERRORS
                from src.orchestration.circuit_breaker import cross_run_health

                if isinstance(e, RETRYABLE_ERRORS):
                    failed_model = (
                        getattr(critic, "_last_attempted_model", None) or critic.model
                    )
                    agent_manager.breaker.record_failure(
                        failed_model, critic.agent_type
                    )
                    cross_run_health().record_failure(failed_model, critic.agent_type)
            # After the failure is recorded, so a cancelled send cannot lose it.
            await report_outcome(failed=1)
            return None
        except BaseException:
            _clear_inflight()
            _record_outcome("not_run")
            raise
        else:
            if adv_result is None:
                _clear_inflight()
                return None
            new_outputs, report = adv_result
            challenge = next(
                (o for o in new_outputs if o.agent_id == critic.agent_id), None
            )
            if challenge is not None:
                sync = getattr(agent_manager, "sync_round_outputs", None)
                if callable(sync):
                    sync([challenge])
            _clear_inflight()
            if _output_succeeded(challenge):
                await report_outcome(completed=1)
            else:
                await report_outcome(failed=1)
            return new_outputs, report, challenge
        finally:
            # Only still pending when the run was cancelled.
            started.cancel()
            await asyncio.gather(started, return_exceptions=True)

    async def _send_event(
        self,
        callback: Callable[[dict], Awaitable[None]] | None,
        event: dict,
    ):
        """Forward a recorder-built wire event to the frontend callback.

        Bounded by ``PROGRESS_SEND_SECONDS`` so a stalled subscriber delays
        the run briefly instead of blocking it.
        """
        if callback:
            try:
                async with asyncio.timeout(PROGRESS_SEND_SECONDS):
                    await callback(event)
            except Exception as e:  # noqa: BLE001 — a broken callback must not kill the run
                logger.error(
                    "Orchestrator │ Progress callback failed (type=%s)",
                    type(e).__name__,
                )
