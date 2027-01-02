"""
Assembly — Agent Manager

Creates and manages agent instances. Maps roles to agent classes.
Runs agents concurrently using asyncio.
"""

import asyncio
import dataclasses
import inspect
from typing import Any

from src.agents.base_agent import (
    AgentOutput,
    BaseAgent,
    _router_supports_exclude_models,
    is_successful_output,
)
from src.agents.critic import CriticAgent
from src.agents.researcher import ResearcherAgent
from src.agents.solver import SolverAgent
from src.agents.synthesizer import SynthesizerAgent
from src.core.logging_config import logger
from src.orchestration.circuit_breaker import CircuitBreaker, cross_run_health
from src.orchestration.time_controller import TaskTracker
from src.orchestration.workspace import EventType, WorkspaceEvent, workspace
from src.providers.errors import ProviderDown, RateLimited, ToolCallError
from src.providers.quota import QuotaExhausted
from src.providers.router import ModelRouter, normalize_allowed_families

# Failures worth one retry on a fallback model: transient by nature
# (rate limit, quota, outage) plus tool-capability mismatches (a model
# that insists on native tool calls fails over to another family instead
# of retrying itself). Plain BadResponse stays non-retryable: a malformed
# payload says nothing about model health.
RETRYABLE_ERRORS = (
    RateLimited,
    QuotaExhausted,
    ProviderDown,
    TimeoutError,
    ToolCallError,
)


# Agent type → class mapping
AGENT_CLASSES = {
    "solver": SolverAgent,
    "researcher": ResearcherAgent,
    "critic": CriticAgent,
    "synthesizer": SynthesizerAgent,
}

# Scale output token reservations by task complexity so simple questions do not
# over-reserve 4,796 TPM on tight free-tier buckets (e.g. 8,000 TPM Groq models).
_COMPLEXITY_MAX_TOKENS: dict[str, int] = {
    "low": 1536,
    "medium": 2048,
    "high": 3072,
}


def _accepts_kwarg(target: Any, name: str) -> bool:
    """True when `target` explicitly accepts keyword argument `name` or **kwargs."""
    try:
        params = inspect.signature(target).parameters.values()
    except (TypeError, ValueError):
        return False
    return any(
        (
            p.name == name
            and p.kind
            in (
                inspect.Parameter.POSITIONAL_OR_KEYWORD,
                inspect.Parameter.KEYWORD_ONLY,
            )
        )
        or p.kind == inspect.Parameter.VAR_KEYWORD
        for p in params
    )


def _call_fallback_for(
    fallback_for: Any,
    current: Any,
    error: Exception,
    forbid: set[str],
    exclude_models: set[tuple[str, str]] | None = None,
    allowed_families: list[str] | None = None,
) -> Any:
    """Invoke router.fallback_for, passing optional kwargs when supported."""
    kwargs: dict[str, Any] = {}
    if allowed_families is not None and _accepts_kwarg(
        fallback_for, "allowed_families"
    ):
        kwargs["allowed_families"] = allowed_families
    if forbid and _accepts_kwarg(fallback_for, "forbid_families"):
        kwargs["forbid_families"] = forbid
    if exclude_models and _accepts_kwarg(fallback_for, "exclude_models"):
        kwargs["exclude_models"] = exclude_models
    return fallback_for(current, error, **kwargs)


def _max_tokens_for_complexity(complexity: str) -> int:
    return _COMPLEXITY_MAX_TOKENS.get((complexity or "").strip().lower(), 2048)


class AgentManager:
    """
    Creates, manages, and runs agent instances.

    Handles:
    - Agent instantiation with appropriate models
    - Parallel execution via asyncio
    - Workspace event publishing
    """

    def __init__(self, router: ModelRouter, execution_id: str):
        self.router = router
        self.execution_id = execution_id
        self.agents: dict[str, BaseAgent] = {}
        self._decisions: dict[str, object] = {}
        self.last_routing: object = None
        self._agent_counter = 0
        # Bench family pins for this execution (None = unconstrained).
        # Set via create_team()/create_agent(); honored by routing and
        # fallback selection so pinned runs never substitute silently.
        self._allowed_families: list[str] | None = None
        # Per-run health: trips never leak across executions because the
        # orchestrator builds a fresh AgentManager per execute().
        self.breaker = CircuitBreaker()
        # Actual producing family when a solver's or critic's output came from
        # a different family than its active agent assignment (e.g. BaseAgent
        # validation fallback, or a pre-reroute output still active in debate).
        self._produced_solver_families: dict[str, str] = {}
        self._produced_critic_families: dict[str, str] = {}
        # Last synchronized live-output family per agent, retained independently
        # of agent.last_output_provenance["outcome"] so reroutes after a
        # carry-forward keep excluding the live output's family.
        self._live_output_families: dict[str, str] = {}
        # In-flight BaseAgent validation-fallback families selected while an
        # agent is still awaiting the fallback provider call.
        self._inflight_solver_families: dict[str, str] = {}
        self._inflight_critic_families: dict[str, str] = {}
        # Completed output provenance kept separate from the active agent
        # assignment so reroutes/collision repairs preserve the original
        # contribution's provenance until a subsequent output succeeds.
        self._completed_output_provenance: dict[str, dict[str, str]] = {}
        # Latest execution attempt outcome per agent ("not_run", "primary_success",
        # "fallback_success", "failed"), tracked separately from historical
        # completed-output provenance. "not_run" covers both never-completed and
        # user-cancelled (asyncio.CancelledError) attempts.
        self._latest_attempt_outcome: dict[str, str] = {}
        self._explicit_not_run: set[str] = set()

    def create_agent(
        self,
        agent_type: str,
        role_description: str = "",
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int = 5,
        prefer_provider: str | None = None,
        allowed_families: list[str] | None = None,
    ) -> BaseAgent:
        """
        Create a new agent with the appropriate model.

        The Model Router selects the best provider/model for this
        agent type and task requirements. `allowed_families` (bench pins)
        constrains the choice; it is remembered for fallback selection.
        """
        self._agent_counter += 1
        agent_id = f"agent_{self._agent_counter:02d}"

        if allowed_families is not None:
            self._allowed_families = normalize_allowed_families(allowed_families)

        # Route to the best model
        assignment = self.router.route(
            agent_type=agent_type,
            problem_type=problem_type,
            complexity=complexity,
            time_budget_minutes=time_budget_minutes,
            prefer_provider=prefer_provider,
            allowed_families=self._allowed_families,
        )

        return self._instantiate(
            {"agent_type": agent_type, "role_description": role_description},
            assignment,
            agent_id=agent_id,
            max_tokens=_max_tokens_for_complexity(complexity),
        )

    def _instantiate(
        self,
        spec: dict[str, str],
        decision: Any,
        agent_id: str | None = None,
        max_tokens: int = 2048,
        forbid_families: list[str] | tuple[str, ...] | set[str] | None = None,
    ) -> BaseAgent:
        """Build one agent from a routing decision, keeping the agent id stable."""
        if agent_id is None:
            self._agent_counter += 1
            agent_id = f"agent_{self._agent_counter:02d}"

        effective_forbid = (
            forbid_families
            if forbid_families is not None
            else (getattr(decision, "forbid_families", ()) or None)
        )
        agent_cls = AGENT_CLASSES.get(spec["agent_type"], SolverAgent)
        init_kwargs: dict[str, Any] = {
            "agent_id": agent_id,
            "provider": decision.provider,
            "model": decision.model,
            "role_description": spec.get("role_description", ""),
            "router": self.router,
            "routing": decision,
            "family": getattr(decision, "family", ""),
            "allowed_families": self._allowed_families,
            "forbid_families": effective_forbid,
            "max_tokens": max_tokens,
        }
        if _accepts_kwarg(agent_cls.__init__, "on_fallback_selected"):
            role = spec["agent_type"]
            init_kwargs["on_fallback_selected"] = (
                lambda aid, fam, r=role: self._record_inflight_fallback(r, aid, fam)
            )
        agent = agent_cls(**init_kwargs)

        self.agents[agent_id] = agent
        self._decisions[agent_id] = decision
        self._latest_attempt_outcome[agent_id] = "not_run"
        self._explicit_not_run.discard(agent_id)
        logger.info(
            f"AgentMgr │ Created {agent_id}: {spec['agent_type']} → "
            f"{decision.provider_name}/{decision.model}"
        )
        return agent

    def create_team(
        self,
        team_composition: list[dict[str, str]],
        problem_type: str = "general",
        complexity: str = "medium",
        time_budget_minutes: int = 5,
        allowed_families: list[str] | None = None,
    ) -> list[BaseAgent]:
        """
        Create an entire team from a composition plan.

        Uses family-aware team routing when the router offers route_team();
        otherwise falls back to per-agent routing with provider rotation.

        Args:
            team_composition: List of {agent_type, role_description} dicts.
            allowed_families: Bench family pins — every assignment stays
                inside these families (PinViolationError when impossible).

        Returns:
            List of created agent instances.
        """
        if allowed_families is not None:
            self._allowed_families = normalize_allowed_families(allowed_families)
        specs = [
            {
                "agent_type": spec["agent_type"],
                "role_description": spec.get("role_description", ""),
            }
            for spec in team_composition
        ]
        route_team = getattr(self.router, "route_team", None)
        if route_team is None:
            return self._create_team_legacy(
                specs, problem_type, complexity, time_budget_minutes
            )

        routing = route_team(
            specs,
            problem_type,
            complexity,
            time_budget_minutes,
            allowed_families=self._allowed_families,
        )
        self.last_routing = routing
        agent_max_tokens = _max_tokens_for_complexity(complexity)
        agents = [
            self._instantiate(spec, decision, max_tokens=agent_max_tokens)
            for spec, decision in zip(specs, routing.decisions)
        ]
        self._sync_family_exclusions()
        return agents

    def _create_team_legacy(
        self,
        specs: list[dict[str, str]],
        problem_type: str,
        complexity: str,
        time_budget_minutes: int,
    ) -> list[BaseAgent]:
        """Per-agent routing with provider rotation (routers without route_team)."""
        agents = []
        available_providers = self.router.get_available_providers()

        for i, spec in enumerate(specs):
            # Rotate providers for diversity (prevent echo chamber)
            prefer_provider = (
                available_providers[i % len(available_providers)]
                if available_providers
                else None
            )

            agent = self.create_agent(
                agent_type=spec["agent_type"],
                role_description=spec.get("role_description", ""),
                problem_type=problem_type,
                complexity=complexity,
                time_budget_minutes=time_budget_minutes,
                prefer_provider=prefer_provider,
            )
            agents.append(agent)

        self._sync_family_exclusions()
        return agents

    async def run_all_independent(
        self,
        agents: list[BaseAgent],
        question: str,
        timeout_s: float | None = None,
        tracker: TaskTracker | None = None,
    ) -> list[AgentOutput]:
        """
        Run all agents independently in parallel (Stage 1).

        Each agent works independently and cannot see others' answers yet,
        reducing early groupthink (PRD Section 6.1).

        Args:
            timeout_s: per-agent wall-clock bound (stragglers time out into
                low-confidence fallback outputs instead of hanging the run).
            tracker: task registry for bulk cancel + leak detection. A local
                one is used when omitted; either way no task outlives this
                call — the finally-drain awaits every straggler.
        """
        logger.info(f"AgentMgr │ Running {len(agents)} agents independently")

        own_tracker = (
            tracker
            if tracker is not None
            else TaskTracker(owner=f"{self.execution_id}:solve")
        )
        tasks = [
            own_tracker.create(
                self._run_one(agent, question, timeout_s),
                name=f"assembly:{self.execution_id}:{agent.agent_id}",
            )
            for agent in agents
        ]
        try:
            results = await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            # Stragglers (timed-out or cancelled) are awaited here so none
            # leak past this phase, even when this task itself is cancelled.
            await own_tracker.drain()

        # Reconcile caller's agent list with any manager-level retry
        # replacements so downstream debate/adversarial rounds execute the
        # active agent instances rather than stale pre-retry ones.
        for idx, agent in enumerate(agents):
            current = self.agents.get(agent.agent_id)
            if current is not None and current is not agent:
                agents[idx] = current

        outputs = []
        for i, result in enumerate(results):
            if isinstance(result, Exception):
                self._latest_attempt_outcome[agents[i].agent_id] = "failed"
                logger.error(
                    "AgentMgr │ %s failed (type=%s)",
                    agents[i].agent_id,
                    type(result).__name__,
                )
                # Create a low-confidence fallback output
                outputs.append(
                    AgentOutput(
                        agent_id=agents[i].agent_id,
                        agent_type=agents[i].agent_type,
                        position="Unable to complete analysis due to an error.",
                        reasoning_summary="Agent run failed; see server logs.",
                        confidence=0.1,
                        confidence_raw=0.1,
                        outcome="failed",
                    )
                )
            else:
                outputs.append(result)
                # Publish to workspace
                await workspace.publish(
                    WorkspaceEvent(
                        event_type=EventType.SOLUTION,
                        agent_id=result.agent_id,
                        execution_id=self.execution_id,
                        round_number=0,
                        data=result.to_dict(),
                    )
                )

        return outputs

    async def _run_one(
        self, agent: BaseAgent, question: str, timeout_s: float | None
    ) -> AgentOutput:
        """One agent run, bounded by the per-call timeout when given.

        asyncio.timeout converts the expiry to TimeoutError (never
        CancelledError), so user cancellation still propagates distinctly
        and the manager's error-output path handles the timeout.
        """
        if timeout_s is None:
            return await self._run_with_retry(agent, question)
        inner_timeout = False
        try:
            async with asyncio.timeout(timeout_s):
                try:
                    return await self._run_with_retry(
                        agent, question, timeout_s=timeout_s
                    )
                except TimeoutError:
                    inner_timeout = True
                    raise
        except TimeoutError:
            if not inner_timeout:
                active = self.agents.get(agent.agent_id, agent)
                timed_out_model = (
                    getattr(active, "_last_attempted_model", None) or active.model
                )
                self._latest_attempt_outcome[agent.agent_id] = "failed"
                self.breaker.record_failure(timed_out_model, active.agent_type)
            raise

    async def _run_with_retry(
        self, agent: BaseAgent, question: str, timeout_s: float | None = None
    ) -> AgentOutput:
        """Run one agent, retrying once on a fallback model after transient
        provider failures (rate limit, quota, outage) or tool-capability
        mismatches. The agent id stays stable so supports/disagrees_with
        references keep working. Failures feed the per-run circuit breaker;
        models it has opened for this role are skipped when picking the
        fallback (bounded: at most two fallback candidates are examined)."""
        decision = self._decisions.get(agent.agent_id)
        has_fallback = (
            decision is not None
            and timeout_s is not None
            and timeout_s > 20.0
            and self._fallback_skipping_open(
                decision, TimeoutError("probe"), agent.agent_type
            )
            is not None
        )
        attempt_cap = (
            min(
                10.0 if getattr(agent, "max_tokens", 2048) <= 1536 else 18.0,
                timeout_s * 0.45,
            )
            if has_fallback and timeout_s is not None
            else None
        )
        cap_timed_out = False
        try:
            try:
                if attempt_cap is None:
                    out = await agent.run(question)
                else:
                    inner_timeout = False
                    try:
                        async with asyncio.timeout(attempt_cap):
                            try:
                                out = await agent.run(question)
                            except TimeoutError:
                                inner_timeout = True
                                raise
                    except TimeoutError:
                        if not inner_timeout:
                            cap_timed_out = True
                        raise
                if not getattr(out, "outcome", ""):
                    out.outcome = "primary_success"
                self._record_output_family(agent, out)
                self._record_completed_provenance(agent, out)
                self._latest_attempt_outcome[agent.agent_id] = (
                    out.outcome if is_successful_output(out) else "failed"
                )
                return out
            finally:
                self._clear_inflight_fallback(agent.agent_type, agent.agent_id)
        except RETRYABLE_ERRORS as e:
            failed_model = getattr(agent, "_last_attempted_model", None) or agent.model
            failed_provider = str(getattr(agent, "_last_attempted_provider", "") or "")
            decision = self._decisions.get(agent.agent_id)
            primary_provider = str(
                getattr(getattr(agent, "provider", None), "provider_name", "")
                or getattr(decision, "provider_name", "")
                or ""
            )
            self.breaker.record_failure(failed_model, agent.agent_type)
            interrupted_fallback = cap_timed_out and (
                failed_model != agent.model
                or (
                    bool(failed_provider)
                    and (failed_provider, failed_model)
                    != (primary_provider, agent.model)
                )
            )
            if not interrupted_fallback:
                cross_run_health().record_failure(failed_model, agent.agent_type)
            extra_exclude_pairs = (
                {(failed_provider, failed_model)}
                if failed_provider
                and (failed_provider, failed_model) != (primary_provider, agent.model)
                else None
            )
            extra_exclude_names = (
                {failed_model}
                if not failed_provider and failed_model != agent.model
                else None
            )
            fallback = self._fallback_skipping_open(
                decision,
                e,
                agent.agent_type,
                exclude_models=extra_exclude_pairs,
                exclude_model_names=extra_exclude_names,
            )
            if fallback is None:
                self._latest_attempt_outcome[agent.agent_id] = "failed"
                raise
            logger.info(
                f"AgentMgr │ {agent.agent_id} retrying on "
                f"{fallback.provider_name}/{fallback.model} after {type(e).__name__}"
            )
            retry_kwargs: dict[str, Any] = {
                "agent_id": agent.agent_id,
                "provider": fallback.provider,
                "model": fallback.model,
                "role_description": agent.role_description,
                "router": self.router,
                "routing": fallback,
                "family": getattr(fallback, "family", ""),
                "allowed_families": self._allowed_families,
                "max_tokens": getattr(agent, "max_tokens", 2048),
            }
            retry_forbid = self._forbid_families_for(fallback, agent.agent_type)
            if _accepts_kwarg(type(agent).__init__, "forbid_families"):
                retry_kwargs["forbid_families"] = retry_forbid or None
            if _accepts_kwarg(type(agent).__init__, "on_fallback_selected"):
                role = agent.agent_type
                retry_kwargs["on_fallback_selected"] = (
                    lambda aid, fam, r=role: self._record_inflight_fallback(r, aid, fam)
                )
            retry_agent = type(agent)(**retry_kwargs)
            if hasattr(agent, "search_results"):
                retry_agent.search_results = agent.search_results
            self.agents[agent.agent_id] = retry_agent
            self._decisions[agent.agent_id] = fallback
            self._latest_attempt_outcome[agent.agent_id] = "not_run"
            if agent.agent_type == "solver":
                self._produced_solver_families.pop(agent.agent_id, None)
                self._live_output_families.pop(agent.agent_id, None)
                self._sync_family_exclusions()
            elif agent.agent_type == "critic":
                self._produced_critic_families.pop(agent.agent_id, None)
                self._live_output_families.pop(agent.agent_id, None)
                self._sync_family_exclusions()
            try:
                out = await retry_agent.run(question)
                out.outcome = (
                    "fallback_success" if is_successful_output(out) else "failed"
                )
                self._record_output_family(retry_agent, out)
                self._record_completed_provenance(retry_agent, out)
                self._latest_attempt_outcome[agent.agent_id] = out.outcome
                return out
            except RETRYABLE_ERRORS as retry_error:
                self._latest_attempt_outcome[agent.agent_id] = "failed"
                failed_model = (
                    getattr(retry_agent, "_last_attempted_model", None)
                    or fallback.model
                )
                self.breaker.record_failure(failed_model, agent.agent_type)
                cross_run_health().record_failure(failed_model, agent.agent_type)
                raise retry_error from e
            except Exception:
                self._latest_attempt_outcome[agent.agent_id] = "failed"
                raise
            finally:
                self._clear_inflight_fallback(agent.agent_type, agent.agent_id)
        except Exception:
            # asyncio.CancelledError is a BaseException and propagates uncaught, leaving "not_run".
            self._latest_attempt_outcome[agent.agent_id] = "failed"
            raise

    def should_avoid(self, model: str, role: str) -> bool:
        """True when (model, role) is unhealthy this run or recently.

        Disjunction of the per-run breaker and the cross-run memory, so
        mid-run reroutes also respect failures from earlier executions.
        """
        return self.breaker.is_open(model, role) or cross_run_health().is_avoided(
            model, role
        )

    def _record_output_family(self, agent: BaseAgent, out: AgentOutput) -> None:
        """Track the producing family when BaseAgent fell back internally."""
        if agent.agent_type == "solver":
            produced = self._produced_solver_families
        elif agent.agent_type == "critic":
            produced = self._produced_critic_families
        else:
            return
        out_family = str(getattr(out, "family", "") or "").strip()
        agent_family = str(getattr(agent, "family", "") or "").strip()
        prev = produced.get(agent.agent_id)
        if is_successful_output(out) and out_family:
            self._live_output_families[agent.agent_id] = out_family
        elif not is_successful_output(out):
            self._live_output_families.pop(agent.agent_id, None)
        if is_successful_output(out) and out_family and out_family != agent_family:
            produced[agent.agent_id] = out_family
        else:
            produced.pop(agent.agent_id, None)
        if produced.get(agent.agent_id) != prev:
            self._sync_family_exclusions()

    def _record_solver_output_family(self, agent: BaseAgent, out: AgentOutput) -> None:
        """Backwards-compatible alias for _record_output_family."""
        self._record_output_family(agent, out)

    def _output_from_active_agent(
        self, agent: BaseAgent | None, out: AgentOutput
    ) -> bool:
        """True when `out` could have been produced by the currently assigned agent."""
        if agent is None:
            return False
        out_provider = str(getattr(out, "provider", "") or "").strip()
        out_model = str(getattr(out, "model", "") or "").strip()
        out_family = str(getattr(out, "family", "") or "").strip()
        raw_prov = getattr(agent, "last_output_provenance", None)
        if isinstance(raw_prov, dict) and str(
            raw_prov.get("outcome") or ""
        ).strip() not in ("failed", "not_run"):
            prov_provider = str(raw_prov.get("provider_name") or "").strip()
            prov_model = str(raw_prov.get("model") or "").strip()
            prov_family = str(raw_prov.get("family") or "").strip()
            if (
                any((prov_provider, prov_model, prov_family))
                and (not out_family or not prov_family or out_family == prov_family)
                and (not out_model or not prov_model or out_model == prov_model)
                and (
                    not out_provider
                    or not prov_provider
                    or out_provider == prov_provider
                )
            ):
                return True
        active_provider = str(
            getattr(getattr(agent, "provider", None), "provider_name", "") or ""
        ).strip()
        active_model = str(getattr(agent, "model", "") or "").strip()
        active_family = str(getattr(agent, "family", "") or "").strip()
        return (
            (not out_family or not active_family or out_family == active_family)
            and (not out_model or not active_model or out_model == active_model)
            and (
                not out_provider
                or not active_provider
                or out_provider == active_provider
            )
        )

    def _record_completed_provenance(
        self, agent: BaseAgent | None, out: AgentOutput
    ) -> None:
        """Record provenance for a successful output without losing prior history."""
        if not is_successful_output(out):
            return
        if (
            getattr(out, "failed_round", None) is not None
            and out.agent_id in self._completed_output_provenance
        ):
            return
        if (
            out.agent_id in self._completed_output_provenance
            and not self._output_from_active_agent(agent, out)
        ):
            return
        raw_prov = getattr(agent, "last_output_provenance", None) if agent else None
        out_provider = str(getattr(out, "provider", "") or "").strip()
        out_model = str(getattr(out, "model", "") or "").strip()
        out_family = str(getattr(out, "family", "") or "").strip()
        out_outcome = str(getattr(out, "outcome", "") or "").strip()

        agent_prov: dict[str, Any] | None = None
        if isinstance(raw_prov, dict) and str(
            raw_prov.get("outcome") or ""
        ).strip() not in ("failed", "not_run"):
            prov_family = str(raw_prov.get("family") or "").strip()
            prov_model = str(raw_prov.get("model") or "").strip()
            prov_provider = str(raw_prov.get("provider_name") or "").strip()
            if (
                any((prov_provider, prov_model, prov_family))
                and (not out_family or not prov_family or out_family == prov_family)
                and (not out_model or not prov_model or out_model == prov_model)
                and (
                    not out_provider
                    or not prov_provider
                    or out_provider == prov_provider
                )
            ):
                agent_prov = raw_prov

        active_provider = (
            str(
                getattr(getattr(agent, "provider", None), "provider_name", "") or ""
            ).strip()
            if agent is not None
            else ""
        )
        active_model = str(getattr(agent, "model", "") or "").strip() if agent else ""
        active_family = str(getattr(agent, "family", "") or "").strip() if agent else ""

        provider_name = out_provider or (
            str(agent_prov.get("provider_name") or "").strip() if agent_prov else ""
        )
        model = out_model or (
            str(agent_prov.get("model") or "").strip() if agent_prov else ""
        )
        family = out_family or (
            str(agent_prov.get("family") or "").strip() if agent_prov else ""
        )

        # Synthetic AgentOutput (e.g. unit tests) may omit provider/model.
        if (
            (not provider_name or not model)
            and agent is not None
            and (not family or family == active_family)
        ):
            provider_name = provider_name or active_provider
            model = model or active_model
            family = family or active_family

        # Preserve BaseAgent validation-fallback vs AgentManager transport retry:
        # _run_with_retry sets out.outcome="fallback_success" even when
        # retry_agent's primary model succeeded.
        agent_outcome = (
            str(agent_prov.get("outcome") or "").strip() if agent_prov else ""
        )
        if agent_outcome == "fallback_success":
            outcome = "fallback_success"
        elif (
            out_outcome == "fallback_success"
            and agent is not None
            and (
                (model and active_model and model != active_model)
                or (
                    provider_name
                    and active_provider
                    and provider_name != active_provider
                )
            )
        ):
            outcome = "fallback_success"
        elif out_outcome == "fallback_success" and agent_outcome:
            outcome = agent_outcome
        elif out_outcome == "fallback_success":
            outcome = "primary_success"
        else:
            outcome = out_outcome or agent_outcome or "primary_success"

        if provider_name and model:
            decision = self._decisions.get(out.agent_id)
            self._completed_output_provenance[out.agent_id] = {
                "provider_name": provider_name,
                "model": model,
                "family": family,
                "outcome": outcome,
                "reason": str(getattr(decision, "reason", "") or ""),
            }

    def sync_round_outputs(self, outputs: list[AgentOutput]) -> None:
        """Sync produced solver/critic families from the latest round outputs.

        Retains fallback producing families while those outputs remain active
        and releases superseded ones once a subsequent round replaces them.
        """
        for out in outputs:
            agent = self.agents.get(out.agent_id)
            if not is_successful_output(out):
                self._latest_attempt_outcome[out.agent_id] = "failed"
                self._explicit_not_run.discard(out.agent_id)
            elif getattr(out, "failed_round", None) is not None:
                self._latest_attempt_outcome[out.agent_id] = "failed"
                self._explicit_not_run.discard(out.agent_id)
                self._record_completed_provenance(agent, out)
            else:
                self._record_completed_provenance(agent, out)
                if self._output_from_active_agent(agent, out):
                    raw_outcome = str(getattr(out, "outcome", "") or "").strip()
                    if not raw_outcome and agent is not None:
                        raw_prov = getattr(agent, "last_output_provenance", None)
                        if isinstance(raw_prov, dict) and str(
                            raw_prov.get("outcome") or ""
                        ).strip() not in ("failed", "not_run"):
                            raw_outcome = str(raw_prov.get("outcome") or "").strip()
                    self._latest_attempt_outcome[out.agent_id] = (
                        raw_outcome or "primary_success"
                    )
                    self._explicit_not_run.discard(out.agent_id)
            role = out.agent_type or (agent.agent_type if agent is not None else "")
            if role == "solver":
                produced = self._produced_solver_families
            elif role == "critic":
                produced = self._produced_critic_families
            else:
                continue
            if is_successful_output(out):
                out_family = str(getattr(out, "family", "") or "").strip()
                active_family = (
                    str(getattr(agent, "family", "") or "").strip()
                    if agent is not None
                    else ""
                )
                if out_family:
                    self._live_output_families[out.agent_id] = out_family
                else:
                    self._live_output_families.pop(out.agent_id, None)
                if out_family and out_family != active_family:
                    produced[out.agent_id] = out_family
                else:
                    produced.pop(out.agent_id, None)
            else:
                self._live_output_families.pop(out.agent_id, None)
                produced.pop(out.agent_id, None)
                if agent is not None:
                    agent.last_output_provenance = None
            inflight = self._inflight_for_role(role)
            if inflight is not None:
                inflight.pop(out.agent_id, None)
        self._sync_family_exclusions()

    def _inflight_for_role(self, role: str) -> dict[str, str] | None:
        if role == "solver":
            return self._inflight_solver_families
        if role == "critic":
            return self._inflight_critic_families
        return None

    def _record_inflight_fallback(self, role: str, agent_id: str, family: str) -> None:
        """Reserve a validation-fallback family before its provider call starts."""
        inflight = self._inflight_for_role(role)
        if inflight is None:
            return
        cleaned = str(family or "").strip()
        if not cleaned:
            self._clear_inflight_fallback(role, agent_id)
            return
        inflight[agent_id] = cleaned
        self._sync_family_exclusions()

    def _clear_inflight_fallback(self, role: str, agent_id: str) -> None:
        """Release an in-flight validation-fallback family reservation."""
        inflight = self._inflight_for_role(role)
        if inflight is not None and inflight.pop(agent_id, None) is not None:
            self._sync_family_exclusions()

    def _role_families(
        self,
        role: str,
        produced: dict[str, str],
        inflight: dict[str, str] | None = None,
    ) -> set[str]:
        """Collect active assignment, live produced, and in-flight fallback families."""
        families: set[str] = set()
        for agent_id, agent in self.agents.items():
            if agent.agent_type != role:
                continue
            active_fam = str(getattr(agent, "family", "") or "").strip()
            if not active_fam:
                decision = self._decisions.get(agent_id)
                if getattr(decision, "role", "") == role:
                    active_fam = str(getattr(decision, "family", "") or "").strip()
            if active_fam:
                families.add(active_fam)
        for fam in produced.values():
            cleaned = str(fam or "").strip()
            if cleaned:
                families.add(cleaned)
        if inflight:
            for fam in inflight.values():
                cleaned = str(fam or "").strip()
                if cleaned:
                    families.add(cleaned)
        return families

    def _solver_families(self) -> set[str]:
        """Collect model families of active solvers, live outputs, and in-flight fallbacks."""
        return self._role_families(
            "solver",
            self._produced_solver_families,
            self._inflight_solver_families,
        )

    def _critic_families(self) -> set[str]:
        """Collect model families of active critics, live outputs, and in-flight fallbacks."""
        return self._role_families(
            "critic",
            self._produced_critic_families,
            self._inflight_critic_families,
        )

    def _forbid_families_for(self, decision: object | None, role: str) -> set[str]:
        """Forbidden families for a role's retries (critics <-> solvers)."""
        if role == "critic":
            solver_fams = self._solver_families()
            if solver_fams:
                return solver_fams
        elif role == "solver":
            critic_fams = self._critic_families()
            if critic_fams:
                return critic_fams
        return {
            str(fam).strip()
            for fam in (getattr(decision, "forbid_families", ()) or ())
            if str(fam).strip()
        }

    def _sync_family_exclusions(self) -> None:
        """Keep critic and solver agents/decisions synced to opposing families."""
        solver_families = self._solver_families()
        critic_families = self._critic_families()
        role_targets = {
            "critic": (solver_families, tuple(sorted(solver_families))),
            "solver": (critic_families, tuple(sorted(critic_families))),
        }
        for agent_id, agent in self.agents.items():
            target = role_targets.get(agent.agent_type)
            if target is None:
                continue
            forbid_set, synced = target
            existing = getattr(agent, "_forbid_families", None)
            if isinstance(existing, set):
                existing.clear()
                existing.update(forbid_set)
            decision = self._decisions.get(agent_id)
            if (
                decision is not None
                and dataclasses.is_dataclass(decision)
                and not isinstance(decision, type)
                and hasattr(decision, "forbid_families")
            ):
                self._decisions[agent_id] = dataclasses.replace(
                    decision, forbid_families=synced
                )
                if getattr(agent, "_routing", None) is decision:
                    agent._routing = self._decisions[agent_id]

    def _sync_critic_forbid_families(self) -> None:
        """Backwards-compatible alias for _sync_family_exclusions."""
        self._sync_family_exclusions()

    def _fallback_skipping_open(
        self,
        decision: object | None,
        error: Exception,
        role: str,
        *,
        exclude_models: set[tuple[str, str]] | None = None,
        exclude_model_names: set[str] | None = None,
    ) -> object | None:
        """First fallback whose (model, role) is healthy here and recently.

        Skips models the per-run breaker opened AND models the cross-run
        memory avoids (logged: cross-run skips name the model, role, and
        window). Under bench family pins (`self._allowed_families`),
        candidates outside the pins are skipped the same way, so a
        quota-starved run degrades on pinned models instead of
        substituting an outside family silently. Critics also skip every
        solver family so retries never break critic independence. Walks the
        router's fallback chain (each step excludes the previous pair, so it
        terminates) and returns the first healthy candidate. None when
        routing is unavailable, no candidate exists, every candidate is
        unhealthy, or the chain cycles.
        """
        router_fallback = getattr(self.router, "fallback_for", None)
        if decision is None or not callable(router_fallback):
            return None
        memory = cross_run_health()
        allowed = self._allowed_families
        forbid = self._forbid_families_for(decision, role)
        current = decision
        excluded_pairs: set[tuple[str, str]] = {
            (str(p), str(m)) for p, m in (exclude_models or ())
        }
        excluded_names: set[str] = {
            str(m) for m in (exclude_model_names or ()) if str(m)
        }
        seen: set[tuple[str, str]] = {
            (
                str(getattr(decision, "provider_name", "")),
                str(getattr(decision, "model", "")),
            )
        }
        supports_exclude_models = _router_supports_exclude_models(
            self.router, router_fallback
        )
        for _ in range(8):
            try:
                candidate = _call_fallback_for(
                    router_fallback,
                    current,
                    error,
                    forbid,
                    exclude_models=seen | excluded_pairs,
                    allowed_families=allowed,
                )
            except Exception:  # noqa: BLE001 — fall through to the error path
                return None
            if candidate is None:
                return None
            pair = (
                str(getattr(candidate, "provider_name", "")),
                str(getattr(candidate, "model", "")),
            )
            if pair in seen:
                return None
            seen.add(pair)
            candidate_model = str(getattr(candidate, "model", ""))
            candidate_family = str(getattr(candidate, "family", ""))
            if pair in excluded_pairs or candidate_model in excluded_names:
                if not supports_exclude_models:
                    current = candidate
                continue
            if forbid and candidate_family in forbid:
                logger.info(
                    f"AgentMgr │ Skipping {candidate_family} for {role}: "
                    "family is forbidden for independence "
                    f"({', '.join(sorted(forbid))}); trying the next fallback."
                )
                if not supports_exclude_models:
                    current = candidate
                continue
            if allowed is not None and candidate_family not in allowed:
                logger.info(
                    f"AgentMgr │ Skipping {candidate_family} for {role}: "
                    "outside pinned families "
                    f"({', '.join(allowed)}); trying the next fallback."
                )
                if not supports_exclude_models:
                    current = candidate
                continue
            if self.breaker.is_open(candidate_model, role):
                if not supports_exclude_models:
                    current = candidate
                continue
            if memory.is_avoided(candidate_model, role):
                logger.warning(
                    f"AgentMgr │ Skipping {candidate_model} for {role}: "
                    "cross-run health memory holds recent failures "
                    "(30-minute window)."
                )
                if not supports_exclude_models:
                    current = candidate
                continue
            return candidate
        return None

    def _reroute_agent(
        self, agent: BaseAgent, reason_error: Exception, reason_label: str
    ) -> str | None:
        """Swap an agent onto a healthy independent model, keeping agent_id."""
        decision = self._decisions.get(agent.agent_id)
        fallback = self._fallback_skipping_open(
            decision, reason_error, agent.agent_type
        )
        if fallback is None:
            return None
        spec = {
            "agent_type": agent.agent_type,
            "role_description": agent.role_description,
        }
        pending_results = (
            agent.search_results if hasattr(agent, "search_results") else []
        )
        produced = (
            self._produced_solver_families
            if agent.agent_type == "solver"
            else self._produced_critic_families
            if agent.agent_type == "critic"
            else None
        )
        provenance = getattr(agent, "last_output_provenance", None)
        prior_valid = False
        if isinstance(provenance, dict):
            prior_outcome = str(provenance.get("outcome") or "").strip()
            prior_provider = str(provenance.get("provider_name") or "").strip()
            prior_model = str(provenance.get("model") or "").strip()
            prior_family = str(provenance.get("family") or "").strip()
            if prior_outcome not in ("failed", "not_run"):
                prior_valid = True
                if produced is not None and prior_family:
                    produced[agent.agent_id] = prior_family
                    self._live_output_families[agent.agent_id] = prior_family
                if prior_provider and prior_model:
                    self._completed_output_provenance[agent.agent_id] = {
                        "provider_name": prior_provider,
                        "model": prior_model,
                        "family": prior_family,
                        "outcome": prior_outcome,
                        "reason": str(getattr(decision, "reason", "") or ""),
                    }
        if not prior_valid and produced is not None:
            live_family = self._live_output_families.get(agent.agent_id, "")
            if live_family:
                produced[agent.agent_id] = live_family
        fresh = self._instantiate(
            spec,
            fallback,
            agent_id=agent.agent_id,
            max_tokens=getattr(agent, "max_tokens", 2048),
            forbid_families=self._forbid_families_for(fallback, agent.agent_type)
            or None,
        )
        if pending_results:
            fresh.search_results = pending_results
        if agent.agent_type in ("solver", "critic"):
            self._sync_family_exclusions()
        label = f"{fallback.provider_name}/{fallback.model}"
        logger.info(
            f"AgentMgr │ {agent.agent_id} rerouted to {label} "
            f"({reason_label} for {agent.model} on {agent.agent_type})"
        )
        return label

    def reroute_open_circuit(self, agent: BaseAgent) -> str | None:
        """Swap an open-circuited agent onto a healthy model, same agent_id.

        Returns the new "provider/model" label, or None when no closed
        fallback exists (the caller keeps the original agent and logs it).
        """
        return self._reroute_agent(
            agent, RuntimeError("circuit breaker open"), "circuit breaker open"
        )

    def reroute_critic_family_collisions(
        self, agents: list[BaseAgent]
    ) -> list[tuple[str, str]]:
        """Reroute healthy critics whose active family collides with any solver family."""
        solver_families = self._solver_families()
        reroutes: list[tuple[str, str]] = []
        for idx, agent in enumerate(agents):
            if agent.agent_type != "critic":
                continue
            critic_family = str(getattr(agent, "family", "") or "").strip()
            if critic_family and critic_family in solver_families:
                label = self._reroute_agent(
                    agent,
                    RuntimeError("critic family collision"),
                    "family collision with solver",
                )
                if label is not None:
                    agents[idx] = self.agents[agent.agent_id]
                    reroutes.append((agent.agent_id, label))
        return reroutes

    def record_attempt_outcome(self, agent_id: str, outcome: str) -> None:
        """Record the latest attempt outcome for an agent."""
        self._latest_attempt_outcome[agent_id] = outcome
        if outcome == "not_run":
            self._explicit_not_run.add(agent_id)
        else:
            self._explicit_not_run.discard(agent_id)

    def _attempt_outcome_for(self, agent: BaseAgent) -> str:
        """Return latest attempt outcome for an agent."""
        outcome = self._latest_attempt_outcome.get(agent.agent_id, "not_run")
        if outcome == "not_run" and agent.agent_id not in self._explicit_not_run:
            provenance = getattr(agent, "last_output_provenance", None)
            if isinstance(provenance, dict):
                prov_outcome = str(provenance.get("outcome") or "").strip()
                if prov_outcome:
                    return prov_outcome
        return outcome

    def get_active_assignments(self) -> list[dict]:
        """Get the latest active routing assignment and attempt outcome per agent."""
        assignments = []
        for agent in self.agents.values():
            decision = getattr(agent, "_routing", None) or self._decisions.get(
                agent.agent_id
            )
            assignments.append(
                {
                    "agent_id": agent.agent_id,
                    "agent_type": agent.agent_type,
                    "role_description": agent.role_description,
                    "provider_name": agent.provider.provider_name,
                    "model": agent.model,
                    "family": getattr(agent, "family", "")
                    or getattr(decision, "family", ""),
                    "role": getattr(decision, "role", "") or agent.agent_type,
                    "reason": getattr(decision, "reason", ""),
                    "attempt_outcome": self._attempt_outcome_for(agent),
                }
            )
        return assignments

    def get_agent_info(self) -> list[dict]:
        """Get summary info about all created agents, incl. routing provenance."""
        info = []
        for agent in self.agents.values():
            decision = getattr(agent, "_routing", None) or self._decisions.get(
                agent.agent_id
            )
            active_model = agent.model
            active_provider_name = agent.provider.provider_name
            active_family = getattr(agent, "family", "") or getattr(
                decision, "family", ""
            )
            active_reason = getattr(decision, "reason", "")
            attempt_outcome = self._attempt_outcome_for(agent)
            model = active_model
            provider_name = active_provider_name
            family = active_family
            reason = active_reason
            provenance = getattr(agent, "last_output_provenance", None)
            selected: dict[str, str] | None = None
            from_completed_history = False
            if (
                isinstance(provenance, dict)
                and provenance.get("model")
                and provenance.get("provider_name")
                and str(provenance.get("outcome") or "").strip()
                not in ("failed", "not_run")
            ):
                selected = {
                    "model": str(provenance["model"]),
                    "provider_name": str(provenance["provider_name"]),
                    "family": str(provenance.get("family") or active_family),
                    "reason": active_reason,
                    "outcome": str(provenance.get("outcome") or ""),
                }
            else:
                completed = self._completed_output_provenance.get(agent.agent_id)
                if (
                    isinstance(completed, dict)
                    and completed.get("model")
                    and completed.get("provider_name")
                ):
                    from_completed_history = True
                    selected = {
                        "model": str(completed["model"]),
                        "provider_name": str(completed["provider_name"]),
                        "family": str(completed.get("family") or active_family),
                        "reason": str(completed.get("reason") or active_reason),
                        "outcome": str(completed.get("outcome") or ""),
                    }
            if selected is not None:
                model = selected["model"]
                provider_name = selected["provider_name"]
                family = selected["family"]
                reason = selected["reason"]
                if selected["outcome"] == "fallback_success":
                    if "validation fallback" not in reason:
                        reason = (
                            f"{reason} (validation fallback)".strip()
                            if reason
                            else "validation fallback"
                        )
            if selected is None:
                provenance_source = "assigned_only"
            elif from_completed_history and (
                attempt_outcome in ("failed", "not_run")
                or model != active_model
                or provider_name != active_provider_name
                or family != active_family
            ):
                provenance_source = "historical_completed"
            elif attempt_outcome in ("failed", "not_run"):
                provenance_source = "historical_completed"
            else:
                provenance_source = "latest_attempt"
            attempted_model = ""
            attempted_provider_name = ""
            if attempt_outcome == "failed":
                if (
                    isinstance(provenance, dict)
                    and str(provenance.get("outcome") or "").strip() == "failed"
                    and (provenance.get("model") or provenance.get("provider_name"))
                ):
                    attempted_model = str(provenance.get("model") or "").strip()
                    attempted_provider_name = str(
                        provenance.get("provider_name") or ""
                    ).strip()
                else:
                    last_model = str(
                        getattr(agent, "_last_attempted_model", "") or ""
                    ).strip()
                    last_provider = str(
                        getattr(agent, "_last_attempted_provider", "") or ""
                    ).strip()
                    if last_model or last_provider:
                        attempted_model = last_model
                        attempted_provider_name = last_provider
            entry = {
                "agent_id": agent.agent_id,
                "agent_type": agent.agent_type,
                "model": model,
                "provider_name": provider_name,
                "role_description": agent.role_description,
                "family": family,
                "role": getattr(decision, "role", "") or agent.agent_type,
                "reason": reason,
                "assigned_model": active_model,
                "assigned_provider_name": active_provider_name,
                "assigned_family": active_family,
                "assigned_reason": active_reason,
                "attempt_outcome": attempt_outcome,
                "provenance_source": provenance_source,
            }
            if attempted_model or attempted_provider_name:
                entry["attempted_model"] = attempted_model
                entry["attempted_provider_name"] = attempted_provider_name
            info.append(entry)
        return info
