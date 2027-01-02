"""
Assembly — Debate Manager

Runs cross-agent debate rounds. Each agent reviews others' conclusions
and produces critiques. Enforces that every round adds value (PRD Section 7.3).

Implements context compression to prevent O(N²) context window bloat
when teams are large or debates run for many rounds.
"""

import asyncio
from collections.abc import Awaitable, Callable
from functools import partial
from typing import Any

from src.agents.base_agent import (
    FAILED_POSITION,
    AgentOutput,
    BaseAgent,
    is_successful_output,
)
from src.core.logging_config import logger
from src.orchestration.time_controller import TaskTracker
from src.orchestration.workspace import EventType, WorkspaceEvent, workspace


class RoundDeadlineExceeded(TimeoutError):
    """Assembly's own per-call deadline expired, not a provider timeout."""


class DebateManager:
    """
    Manages multi-round agent debates.

    In each round:
    1. Each agent sees ALL other agents' latest positions (compressed)
    2. Each agent produces a critique / updated position
    3. Results are published to the shared workspace

    Every round must resolve a disagreement, add evidence,
    improve a solution, remove an error, or increase confidence —
    not produce conversational filler (PRD Section 7.3).
    """

    # Context compression limits (fallback when a model's context is unknown)
    MAX_POSITION_CHARS = 1500  # Truncate long positions
    MAX_EVIDENCE_ITEMS = 3  # Keep only top evidence points
    MAX_REASONING_CHARS = 500  # Truncate reasoning
    # Token budget shaping for known contexts (chars ≈ 4 per token).
    MAX_DEBATE_PROMPT_TOKENS = 12000  # cap critique context even for huge windows
    ANSWER_RESERVE_TOKENS = 4500  # max_tokens (4096) + margin for the reply
    PROMPT_OVERHEAD_TOKENS = 500  # question + instructions around the context
    MIN_PER_OTHER_CHARS = 1200  # floor so a critique stays usable
    CHARS_PER_TOKEN = 4

    def __init__(self, execution_id: str, config: Any = None) -> None:
        self.execution_id = execution_id
        # ModelsConfig for per-recipient context budgets; None keeps the
        # legacy fixed caps (used by older call sites and unit tests).
        self._config = config
        # Critique counts of the latest round, for the caller to report. After a
        # cancelled round they cover the calls that had already ended.
        self.last_critique_activity: dict[str, int] = {}
        # Non-exception unusable outputs from the latest round, kept separate
        # from carry-forward positions so callers account for their tokens once.
        self.last_failed_outputs: list[AgentOutput] = []

    async def run_debate_round(
        self,
        agents: list[BaseAgent],
        current_outputs: list[AgentOutput],
        question: str,
        round_number: int,
        timeout_s: float | None = None,
        tracker: TaskTracker | None = None,
        attachment_context: str = "",
        on_critique_activity: Callable[[dict[str, int]], Awaitable[None]] | None = None,
        on_agent_failed: Callable[[BaseAgent], None] | None = None,
        on_agent_settled: (
            Callable[[BaseAgent, AgentOutput | BaseException], None] | None
        ) = None,
    ) -> list[AgentOutput]:
        """
        Run one debate round: all agents review each other's work in parallel.

        Args:
            agents: Active agent instances.
            current_outputs: Each agent's latest output.
            question: Original user question.
            round_number: Current round number.
            timeout_s: per-critique wall-clock bound (stragglers become
                stale carry-forwards instead of hanging the run).
            tracker: task registry for bulk cancel + leak detection.
            on_critique_activity: receives this round's critique counts
                once the calls have started, and again when a call ends while
                others are still running. The final counts are left in
                ``last_critique_activity``.
            on_agent_failed: called once for each agent whose call raised,
                also when the round is cancelled after that failure. Calls
                stopped by the cancellation itself are not failures.

        Returns:
            Updated list of AgentOutput after debate.
        """
        logger.info(f"Debate  │ Round {round_number} — {len(agents)} agents debating")

        # Previous outputs by agent for stale carry-forward on failure.
        output_map = {o.agent_id: o for o in current_outputs}

        own_tracker = (
            tracker
            if tracker is not None
            else TaskTracker(owner=f"{self.execution_id}:debate-{round_number}")
        )

        # Each agent critiques all others IN PARALLEL, compressed to fit
        # THAT agent's own model context (per-recipient budgets).
        # Aligned with ``agents``. No peers means a solo re-run, which is not
        # an agent-to-agent critique. Critics also skip same-family outputs to
        # preserve independence.
        peer_outputs: list[list[AgentOutput]] = []
        for agent in agents:
            critic_family = (
                (getattr(agent, "family", "") or "").strip()
                if getattr(agent, "agent_type", "") == "critic"
                else ""
            )
            eligible_outputs = [
                o
                for o in current_outputs
                if o.agent_id != agent.agent_id and is_successful_output(o)
            ]
            if critic_family:
                others_raw = [
                    o
                    for o in eligible_outputs
                    if (getattr(o, "family", "") or "").strip() != critic_family
                ]
                if len(others_raw) < len(eligible_outputs):
                    logger.warning(
                        "Debate  │ Excluding %d same-family output(s) (%s) "
                        "from critic %s to preserve independence",
                        len(eligible_outputs) - len(others_raw),
                        critic_family,
                        agent.agent_id,
                    )
            else:
                others_raw = eligible_outputs
            peer_outputs.append(others_raw)
        attempted = sum(1 for peers in peer_outputs if peers)
        activity = {
            "attempted": attempted,
            "completed": 0,
            "failed": 0,
            "independent_reruns": len(agents) - attempted,
        }
        self.last_critique_activity = activity
        self.last_failed_outputs = []
        tasks = []
        for agent, others_raw in zip(agents, peer_outputs, strict=True):
            if others_raw:
                per_other = self._per_other_chars(agent, len(others_raw))
                others = self._compress_outputs(others_raw, per_other)
                if attachment_context:
                    make_coro: Callable[[], Awaitable[AgentOutput]] = partial(
                        self._agent_critique,
                        agent,
                        question,
                        others,
                        round_number,
                        timeout_s,
                        attachment_context,
                    )
                else:
                    # Preserve the legacy call shape when no files were attached.
                    make_coro = partial(
                        self._agent_critique,
                        agent,
                        question,
                        others,
                        round_number,
                        timeout_s,
                    )
            else:
                # No others to critique — re-run independently
                make_coro = partial(
                    self._timed_run, agent, question, timeout_s, attachment_context
                )
            if on_agent_settled is not None:
                callback = on_agent_settled

                async def _run_and_notify(
                    target: BaseAgent = agent,
                    factory: Callable[[], Awaitable[AgentOutput]] = make_coro,
                    cb: Callable[[BaseAgent, AgentOutput | BaseException], None] = (
                        callback
                    ),
                ) -> AgentOutput:
                    try:
                        # Create the inner coroutine only after this wrapper starts,
                        # so early parent cancellation never leaves it unawaited.
                        res = await factory()
                    except BaseException as exc:
                        cb(target, exc)
                        raise
                    cb(target, res)
                    return res

                coro: Awaitable[AgentOutput] = _run_and_notify()
            else:
                coro = make_coro()
            tasks.append(
                own_tracker.create(
                    coro, name=f"assembly:{self.execution_id}:{agent.agent_id}"
                )
            )

        def count_outcomes() -> None:
            """Count the critiques that ended. Cancelled ones have no known outcome."""
            ended = [
                task
                for peers, task in zip(peer_outputs, tasks, strict=True)
                if peers and task.done() and not task.cancelled()
            ]
            activity["completed"] = sum(
                1
                for task in ended
                if task.exception() is None and is_successful_output(task.result())
            )
            activity["failed"] = len(ended) - activity["completed"]

        # Run all critiques concurrently
        try:
            if on_critique_activity is not None:
                reported = dict(activity)
                await on_critique_activity(reported)
                # Stop in the web app closes the stream, so a client only keeps
                # what it was sent before: report each outcome as it is known.
                running = set(tasks)
                while running:
                    _, running = await asyncio.wait(
                        running, return_when=asyncio.FIRST_COMPLETED
                    )
                    count_outcomes()
                    if running and activity != reported:
                        reported = dict(activity)
                        await on_critique_activity(reported)
            results = await asyncio.gather(*tasks, return_exceptions=True)
        except asyncio.CancelledError:
            # gather() cancels its tasks, but a cancellation during the
            # reports above arrives before gather() owns them.
            for task in tasks:
                task.cancel()
            await own_tracker.drain()
            count_outcomes()
            if on_agent_failed is not None:
                for agent, task in zip(agents, tasks, strict=True):
                    if not task.cancelled() and task.exception() is not None:
                        on_agent_failed(agent)
            raise
        finally:
            # No orphaned tasks: stragglers are awaited here even when this
            # task itself is cancelled (user cancel / deadline).
            await own_tracker.drain()

        # A call can also fail without raising: agents may return the error
        # placeholder, which is not a completed critique.
        activity["completed"] = sum(
            1
            for peers, result in zip(peer_outputs, results, strict=True)
            if peers
            and not isinstance(result, BaseException)
            and is_successful_output(result)
        )
        activity["failed"] = attempted - activity["completed"]

        # Before anything below can be cancelled, so no failure is lost.
        if on_agent_failed is not None:
            for agent, result in zip(agents, results, strict=True):
                if isinstance(result, Exception):
                    on_agent_failed(agent)

        # Collect valid results
        updated_outputs = []
        for i, result in enumerate(results):
            if isinstance(result, BaseException) or not is_successful_output(result):
                if isinstance(result, BaseException):
                    logger.error(
                        "Debate  │ Agent %s failed (type=%s)",
                        agents[i].agent_id,
                        type(result).__name__,
                    )
                else:
                    logger.error(
                        "Debate  │ Agent %s returned unusable output (outcome=%s)",
                        agents[i].agent_id,
                        getattr(result, "outcome", "unknown"),
                    )
                    self.last_failed_outputs.append(result)
                # Keep the agent's previous output, marked as failed
                prev = output_map.get(agents[i].agent_id)
                if prev:
                    # Mark this output as a stale carry-forward (used by consensus fix D)
                    prev.failed_round = round_number
                    updated_outputs.append(prev)
                else:
                    updated_outputs.append(
                        AgentOutput(
                            agent_id=agents[i].agent_id,
                            agent_type=agents[i].agent_type,
                            position=FAILED_POSITION,
                            reasoning_summary="Agent failed during debate round.",
                            confidence=0.1,
                            confidence_raw=0.1,
                            failed_round=round_number,
                            outcome="failed",
                        )
                    )
            else:
                updated_outputs.append(result)
                # Publish to workspace
                await workspace.publish(
                    WorkspaceEvent(
                        event_type=EventType.CRITIQUE,
                        agent_id=result.agent_id,
                        execution_id=self.execution_id,
                        round_number=round_number,
                        data=result.to_dict(),
                    )
                )

        logger.info(
            f"Debate  │ Round {round_number} complete — {len(updated_outputs)} outputs"
        )
        return updated_outputs

    def _context_tokens_for(self, agent: BaseAgent) -> int | None:
        """Recipient model context window, or None when unknown."""
        provider_name = getattr(getattr(agent, "provider", None), "provider_name", "")
        model_id = getattr(agent, "model", "")
        if self._config is None or not provider_name or not model_id:
            return None
        try:
            context = self._config.limits_of(provider_name, model_id).context_tokens
        except (KeyError, AttributeError):
            return None
        return context if isinstance(context, int) else None

    def _per_other_chars(self, agent: BaseAgent, other_count: int) -> int | None:
        """Chars allowed per other-agent output, or None for legacy caps.

        Budget = min(recipient context, MAX_DEBATE_PROMPT_TOKENS) minus
        headroom for the answer and prompt overhead — never the team
        minimum. Unknown context falls back to the fixed caps with a
        warning (never a crash).
        """
        if other_count <= 0:
            return None
        context = self._context_tokens_for(agent)
        if context is None:
            logger.warning(
                "Debate  │ unknown context window for "
                f"{getattr(getattr(agent, 'provider', None), 'provider_name', '?')}"
                f"/{getattr(agent, 'model', '?')}; using fixed compression caps"
            )
            return None
        budget_tokens = (
            min(context, self.MAX_DEBATE_PROMPT_TOKENS)
            - self.ANSWER_RESERVE_TOKENS
            - self.PROMPT_OVERHEAD_TOKENS
        )
        if budget_tokens <= 0:
            return self.MIN_PER_OTHER_CHARS
        return max(
            self.MIN_PER_OTHER_CHARS,
            (budget_tokens * self.CHARS_PER_TOKEN) // other_count,
        )

    def _compress_outputs(
        self, outputs: list[AgentOutput], per_other_chars: int | None = None
    ) -> list[AgentOutput]:
        """
        Create compressed copies of agent outputs to reduce context window usage.

        Truncates long positions, limits evidence items, and shortens reasoning.
        With per_other_chars (from the recipient's budget) the position gets
        3/4 and the reasoning 1/4; without it the legacy fixed caps apply.
        The original outputs are NOT modified — compressed copies are returned.
        """
        position_cap = (
            self.MAX_POSITION_CHARS
            if per_other_chars is None
            else per_other_chars * 3 // 4
        )
        reasoning_cap = (
            self.MAX_REASONING_CHARS
            if per_other_chars is None
            else per_other_chars // 4
        )
        compressed = []
        for o in outputs:
            # Truncate position
            position = o.position
            if len(position) > position_cap:
                position = position[:position_cap] + "... [truncated]"

            # Limit evidence items
            evidence = o.evidence[: self.MAX_EVIDENCE_ITEMS]

            # Truncate reasoning summary
            reasoning_summary = o.reasoning_summary
            if len(reasoning_summary) > reasoning_cap:
                reasoning_summary = (
                    reasoning_summary[:reasoning_cap] + "... [truncated]"
                )

            compressed.append(
                AgentOutput(
                    agent_id=o.agent_id,
                    agent_type=o.agent_type,
                    position=position,
                    reasoning_summary=reasoning_summary,
                    confidence=o.confidence,
                    confidence_raw=o.confidence_raw,
                    evidence=evidence,
                    supports=o.supports,
                    disagrees_with=o.disagrees_with,
                    remaining_uncertainty=o.remaining_uncertainty[
                        :2
                    ],  # Cap uncertainties too
                    sources=o.sources,
                    provider=o.provider,
                    model=o.model,
                    family=o.family,
                    tokens_used=o.tokens_used,
                    input_tokens=o.input_tokens,
                    output_tokens=o.output_tokens,
                    reasoning_tokens=o.reasoning_tokens,
                    latency_ms=o.latency_ms,
                    failed_round=o.failed_round,
                    raw_content="",  # Don't carry raw content into context
                )
            )
        return compressed

    async def _agent_critique(
        self,
        agent: BaseAgent,
        question: str,
        others: list[AgentOutput],
        round_number: int,
        timeout_s: float | None = None,
        attachment_context: str = "",
    ) -> AgentOutput:
        """Have a single agent critique others' work, optionally time-bounded."""
        context = (
            {
                "attachment_context": attachment_context,
            }
            if attachment_context
            else None
        )
        if timeout_s is None:
            return (
                await agent.critique(question, others, round_number, context=context)
                if context
                else await agent.critique(question, others, round_number)
            )
        return await self._within_deadline(
            agent.critique(question, others, round_number, context=context)
            if context
            else agent.critique(question, others, round_number),
            timeout_s,
        )

    @staticmethod
    async def _within_deadline(
        call: Awaitable[AgentOutput], timeout_s: float
    ) -> AgentOutput:
        """Await one agent call, telling our deadline apart from its own timeout."""
        inner_timeout = False
        try:
            async with asyncio.timeout(timeout_s):
                try:
                    return await call
                except TimeoutError:
                    inner_timeout = True
                    raise
        except TimeoutError as exc:
            if inner_timeout:
                raise
            raise RoundDeadlineExceeded("debate round deadline") from exc

    @staticmethod
    async def _timed_run(
        agent: BaseAgent,
        question: str,
        timeout_s: float | None,
        attachment_context: str = "",
    ) -> AgentOutput:
        """Solo re-run for single-agent teams, optionally time-bounded."""
        if timeout_s is None:
            return await agent.run(
                question,
                context={"attachment_context": attachment_context}
                if attachment_context
                else None,
            )
        return await DebateManager._within_deadline(
            agent.run(
                question,
                context={"attachment_context": attachment_context}
                if attachment_context
                else None,
            ),
            timeout_s,
        )
