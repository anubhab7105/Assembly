"""
Assembly — Base Agent

Foundation class for all agents. Handles provider interaction,
strict structured-output validation, and the common agent lifecycle.

Validation pipeline (AGENTS.md section 4):
  1. Parse with the robust _extract_json extractor (preserved).
  2. Validate against the strict AgentOutput schema (unknown keys rejected).
  3. Validate agent IDs in supports/disagrees_with (Fix B: strip unknown IDs).
  4. On failure: retry ONCE with the validation error appended.
  5. Still failing: fall back to another family via the router.
  6. Still failing: raise AgentValidationError (the manager converts it
     into a low-confidence error output; debate carries forward stale output).

Independent solve (PRD Section 6.1): run() with no critique context never
sees other agents' answers — prompts are built from the question alone.
"""

import inspect
import json
import math
import re
import time
from collections.abc import Callable
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, ValidationError

from src.core.logging_config import logger
from src.providers.base import AIProvider, ChatMessage, ProviderResponse
from src.research.sanitize import UNTRUSTED_SYSTEM_NOTE, sanitize_search_results

# reasoning_summary is a short digest, never a dumped chain-of-thought.
# Longer text is truncated (not a retryable error) to avoid burning retries.
MAX_REASONING_SUMMARY_CHARS = 2000


class AgentValidationError(Exception):
    """An agent reply failed strict validation on every attempt.

    Raised after: initial parse/validate, one retry with the error
    appended, and one fallback-family attempt (when a router is attached).
    Callers (manager, debate) convert this into error/carry-forward output.
    """

    def __init__(
        self,
        *args: Any,
        output: "AgentOutput | None" = None,
    ) -> None:
        super().__init__(*args)
        self.output = output


class EvidenceItem(BaseModel):
    """One verifiable claim plus where it came from."""

    model_config = ConfigDict(extra="forbid")

    claim: str = Field(min_length=1)
    source_id: str = ""


class SourceRef(BaseModel):
    """One citable source (researcher/synthesizer use)."""

    model_config = ConfigDict(extra="forbid")

    title: str = ""
    url: str = ""
    snippet: str = ""


FAILED_POSITION = "Unable to complete analysis due to an error."


def is_successful_output(output: "AgentOutput | None") -> bool:
    """True when an AgentOutput represents a genuine contribution, not an error sentinel."""
    if output is None:
        return False
    outcome = (getattr(output, "outcome", "") or "").strip()
    if outcome in ("failed", "not_run"):
        return False
    pos = (getattr(output, "position", "") or "").strip()
    return bool(pos) and pos != FAILED_POSITION


def numbered_source_block(
    rows: list[dict[str, Any]],
) -> tuple[str, dict[int, SourceRef]]:
    """Pair the sanitized prompt block with precisely the slots it contains."""
    bundle = sanitize_search_results(rows)
    sources = {
        index: SourceRef(title=source.title, url=source.url, snippet=source.text)
        for index, source in bundle.numbered_sources.items()
    }
    return bundle.block, sources


class AgentOutput(BaseModel):
    """Strict structured output from any agent.

    The first block is the LLM contract (validated strictly: unknown keys
    are rejected). The second block is per-call provenance recorded by
    run() — never taken from the model. consensus reads confidence, which
    is always the calibrated (clamped) value; the raw model value is kept
    in confidence_raw for calibration analysis.
    """

    model_config = ConfigDict(extra="forbid")

    # Identity (filled by the agent, not the model)
    agent_id: str = ""
    agent_type: str = ""

    # Strict LLM contract
    position: str = Field(min_length=1)
    reasoning_summary: str = ""
    confidence: float = Field(ge=0.0, le=1.0)
    evidence: list[EvidenceItem] = Field(default_factory=list)
    supports: list[str] = Field(default_factory=list)
    disagrees_with: list[str] = Field(default_factory=list)
    remaining_uncertainty: list[str] = Field(default_factory=list)
    sources: list[SourceRef] = Field(default_factory=list)

    # The prompt builder owns these slots. Private attributes stay off the wire.
    _numbered_sources: dict[int, SourceRef] = PrivateAttr(default_factory=dict)

    # Per-call provenance (recorded by run(), never from the model)
    provider: str = ""
    model: str = ""
    family: str = ""
    tokens_used: int = Field(default=0, ge=0)
    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
    reasoning_tokens: int = Field(default=0, ge=0)
    latency_ms: float = Field(default=0.0, ge=0.0)
    confidence_raw: float | None = None
    raw_content: str = ""
    failed_round: int | None = None  # debate carry-forward bookkeeping (Fix D)
    # Explicit terminal outcome: primary_success | fallback_success | failed | not_run | ""
    outcome: str = ""

    @property
    def calibrated_confidence(self) -> float:
        """Confidence value the consensus engine must use (always clamped)."""
        return self.confidence

    def to_dict(self) -> dict:
        """JSON-safe view for workspace events and critique context."""
        data = self.model_dump()
        data.pop("raw_content", None)  # large debug blob; kept off the event bus
        return data

    @staticmethod
    def calibrate_confidence(raw: Any) -> tuple[float, float]:
        """Clamp a model-stated confidence into [0.0, 1.0].

        Returns (calibrated, raw_float). Rejects booleans, non-numbers,
        NaN and infinities — those indicate a broken reply, not a value.
        """
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            raise TypeError(f"confidence must be a number, got {raw!r}")
        raw_float = float(raw)
        if math.isnan(raw_float) or math.isinf(raw_float):
            raise ValueError(f"confidence must be finite, got {raw!r}")
        calibrated = min(1.0, max(0.0, raw_float))
        return calibrated, raw_float


def add_attachment_context(question: str, context: dict[str, Any] | None = None) -> str:
    """Append request-local, explicitly untrusted attachment data to a prompt.

    This helper adds no state to agents and never logs the file contents.
    """
    if not context:
        return question
    block = context.get("attachment_context")
    if not isinstance(block, str) or not block:
        return question
    # build_attachment_context already wraps the text in a labelled,
    # escaped UNTRUSTED_WEB_CONTENT block. Do not wrap or copy it again.
    return f"{question}{block}\n"


def _accepts_kwarg(target: Any, name: str, *, allow_var_keyword: bool = True) -> bool:
    """True when `target` accepts keyword argument `name` (optionally via **kwargs)."""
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
        or (allow_var_keyword and p.kind == inspect.Parameter.VAR_KEYWORD)
        for p in params
    )


def _router_supports_exclude_models(router: Any, fallback_for: Any) -> bool:
    """True only when every wrapper forwards and the inner router declares `exclude_models`.

    Wrappers such as RecordingRouter declare `exclude_models` in their signature
    even when wrapping a legacy 2-arg `fallback_for(decision, error)` and drop
    unsupported kwargs before delegating. Keeping `current` anchored when the
    inner router ignores `exclude_models` causes the fallback walker to cycle
    immediately on the first rejected candidate.
    """
    current = router
    seen_ids: set[int] = set()
    for hop in range(8):
        if current is None or id(current) in seen_ids:
            return False
        seen_ids.add(id(current))
        fn = fallback_for if hop == 0 else getattr(current, "fallback_for", None)
        if not callable(fn):
            return False
        obj_dict = getattr(current, "__dict__", None)
        is_override = isinstance(obj_dict, dict) and "fallback_for" in obj_dict
        next_inner = None
        if not is_override and isinstance(obj_dict, dict):
            if "_inner" in obj_dict:
                next_inner = obj_dict["_inner"]
            elif "_w" in obj_dict:
                next_inner = obj_dict["_w"]
        if next_inner is not None:
            if not _accepts_kwarg(fn, "exclude_models", allow_var_keyword=True):
                return False
            current = next_inner
            continue
        return _accepts_kwarg(fn, "exclude_models", allow_var_keyword=False)
    return False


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
    if forbid or exclude_models or allowed_families is not None:
        try:
            params = list(inspect.signature(fallback_for).parameters.values())
        except (TypeError, ValueError):
            pass
        else:
            has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params)
            kw_names = {
                p.name
                for p in params
                if p.kind
                in (
                    inspect.Parameter.POSITIONAL_OR_KEYWORD,
                    inspect.Parameter.KEYWORD_ONLY,
                )
            }
            if allowed_families is not None and (
                has_var_kw or "allowed_families" in kw_names
            ):
                kwargs["allowed_families"] = allowed_families
            if forbid and (has_var_kw or "forbid_families" in kw_names):
                kwargs["forbid_families"] = forbid
            if exclude_models and (has_var_kw or "exclude_models" in kw_names):
                kwargs["exclude_models"] = exclude_models
    return fallback_for(current, error, **kwargs)


class BaseAgent:
    """
    Abstract base for all Assembly agents.

    Subclasses override build_system_prompt() and build_user_prompt()
    to customize behavior. The solve/critique/synthesize lifecycle
    is handled by the orchestrator.
    """

    agent_type: str = "base"

    def __init__(
        self,
        agent_id: str,
        provider: AIProvider,
        model: str,
        role_description: str = "",
        router: Any = None,
        routing: Any = None,
        family: str = "",
        allowed_families: list[str] | tuple[str, ...] | set[str] | None = None,
        forbid_families: list[str] | tuple[str, ...] | set[str] | None = None,
        max_tokens: int | None = None,
        on_fallback_selected: Callable[[str, str], None] | None = None,
    ):
        self.agent_id = agent_id
        self.provider = provider
        self.model = model
        self.role_description = role_description
        self.search_results: list[dict] = []
        # Routing context for family fallback (set by AgentManager).
        self._router = router
        self._routing = routing
        self.family = family
        self.max_tokens: int = (
            max_tokens if (max_tokens is not None and max_tokens > 0) else 2048
        )
        # Bench family pins: validation-error retries never leave these
        # families (None = unconstrained). Kept local (not imported from
        # the router module) so this leaf module stays import-cycle free.
        if allowed_families is None:
            self._allowed_families: list[str] | None = None
        else:
            cleaned = sorted(
                {str(f).strip() for f in allowed_families if str(f).strip()}
            )
            self._allowed_families = cleaned or None
        self._forbid_families: set[str] = {
            str(f).strip() for f in (forbid_families or ()) if str(f).strip()
        }
        self._on_fallback_selected = on_fallback_selected
        self._last_attempted_model: str = model
        self._last_attempted_provider: str = str(
            getattr(provider, "provider_name", "") or ""
        )
        self.last_output_provenance: dict[str, str] | None = None
        self.last_usage = self._zero_usage()

    @staticmethod
    def _zero_usage() -> dict[str, int]:
        return {
            "input_tokens": 0,
            "output_tokens": 0,
            "reasoning_tokens": 0,
            "total_tokens": 0,
        }

    def _record_usage(self, response: ProviderResponse) -> None:
        self.last_usage["input_tokens"] += int(
            getattr(response, "input_tokens", 0) or 0
        )
        self.last_usage["output_tokens"] += int(
            getattr(response, "output_tokens", 0) or 0
        )
        self.last_usage["reasoning_tokens"] += int(
            getattr(response, "reasoning_tokens", 0) or 0
        )
        self.last_usage["total_tokens"] += int(
            getattr(response, "total_tokens", 0) or 0
        )

    def _record_exception_usage(self, exc: Exception) -> None:
        total = int(
            getattr(exc, "total_tokens", 0) or getattr(exc, "tokens_used", 0) or 0
        )
        inp = int(getattr(exc, "input_tokens", 0) or 0)
        out = int(getattr(exc, "output_tokens", 0) or 0)
        reason = int(getattr(exc, "reasoning_tokens", 0) or 0)
        if total or inp or out or reason:
            self.last_usage["input_tokens"] += inp
            self.last_usage["output_tokens"] += out
            self.last_usage["reasoning_tokens"] += reason
            self.last_usage["total_tokens"] += total

    def build_system_prompt(self) -> str:
        """Build the system prompt for this agent type. Override in subclasses."""
        return "You are a helpful AI assistant.\n\n" + UNTRUSTED_SYSTEM_NOTE

    def build_user_prompt(
        self, question: str, context: dict[str, Any] | None = None
    ) -> str:
        """Build the user prompt. Override in subclasses."""
        return question

    def _prepare_user_prompt(
        self, question: str, context: dict[str, Any] | None
    ) -> tuple[str, dict[int, SourceRef]]:
        return self.build_user_prompt(question, context), {}

    async def run(
        self,
        question: str,
        context: dict[str, Any] | None = None,
        temperature: float = 0.2,
    ) -> AgentOutput:
        """Execute this agent: call the provider and strictly validate.

        Independent solve: with no critique context the prompt contains
        only the question (plus web search results for the researcher) —
        never other agents' answers.

        Raises AgentValidationError after initial + retry + family-fallback
        attempts all fail validation. Transport errors propagate untouched
        so AgentManager can retry them on a fallback model.
        """
        system_prompt = self.build_system_prompt()
        user_prompt, numbered_sources = self._prepare_user_prompt(question, context)

        messages = [
            ChatMessage(role="system", content=system_prompt),
            ChatMessage(role="user", content=user_prompt),
        ]

        logger.info(
            f"Agent   │ {self.agent_id} ({self.agent_type}) → running on {self.model}"
        )

        self.last_usage = self._zero_usage()
        provider_obj, model, family = self.provider, self.model, self.family
        provider_name = provider_obj.provider_name
        self._last_attempted_model = model
        self._last_attempted_provider = str(provider_name or "")
        started = time.perf_counter()
        try:
            response = await provider_obj.generate(
                messages=messages,
                model=model,
                temperature=temperature,
                max_tokens=self.max_tokens,
            )
        except Exception as exc:
            self._record_exception_usage(exc)
            raise
        latency_ms = (time.perf_counter() - started) * 1000.0
        self._record_usage(response)

        valid_ids = self._valid_ids_from_context(context)
        extra_forbid = self._peer_forbid_families_from_context(self.agent_type, context)
        try:
            output = self._parse_and_validate(response.content, valid_ids=valid_ids)
            output.outcome = "primary_success"
        except AgentValidationError as first_error:
            logger.warning(
                "Agent   │ %s — validation failed (type=%s); retrying once",
                self.agent_id,
                type(first_error).__name__,
            )
            retry_messages = [
                *messages,
                ChatMessage(
                    role="user",
                    content=(
                        "Your previous reply was invalid: "
                        f"{first_error}. Reply with JSON only, "
                        "exactly matching the requested format."
                    ),
                ),
            ]
            started = time.perf_counter()
            try:
                response = await provider_obj.generate(
                    messages=retry_messages,
                    model=model,
                    temperature=temperature,
                    max_tokens=self.max_tokens,
                )
            except Exception as exc:
                self._record_exception_usage(exc)
                raise
            latency_ms = (time.perf_counter() - started) * 1000.0
            self._record_usage(response)
            try:
                output = self._parse_and_validate(response.content, valid_ids=valid_ids)
            except AgentValidationError as second_error:
                output, response, latency_ms = await self._fallback_attempt(
                    second_error,
                    messages,
                    temperature,
                    valid_ids,
                    extra_forbid_families=extra_forbid,
                )
                provider_name = output.provider
                model = output.model
                family = output.family
                provider_obj = None
            else:
                provider_name = provider_obj.provider_name
                output.outcome = "primary_success"

        if provider_obj is not None:
            output.provider = provider_name
            output.model = response.model or model
            output.family = family
        output.tokens_used = response.total_tokens
        output.input_tokens = response.input_tokens
        output.output_tokens = response.output_tokens
        output.reasoning_tokens = getattr(response, "reasoning_tokens", 0) or 0
        output.latency_ms = latency_ms
        output._numbered_sources = numbered_sources
        output.raw_content = response.content
        if not is_successful_output(output):
            output.outcome = "failed"
            if provider_obj is None and callable(self._on_fallback_selected):
                self._on_fallback_selected(self.agent_id, "")
        self.last_output_provenance = {
            "provider_name": output.provider,
            "model": output.model,
            "family": output.family,
            "outcome": output.outcome,
        }
        logger.info(
            f"Agent   │ {self.agent_id} → confidence: {output.confidence:.0%} "
            f"(raw {output.confidence_raw}), tokens: {output.tokens_used} "
            f"(in={output.input_tokens} out={output.output_tokens} "
            f"reason={output.reasoning_tokens})"
        )
        return output

    async def _fallback_attempt(
        self,
        error: AgentValidationError,
        messages: list[ChatMessage],
        temperature: float,
        valid_ids: list[str] | None,
        extra_forbid_families: set[str] | None = None,
    ) -> tuple[AgentOutput, ProviderResponse, float]:
        """One attempt on another family via the router (or raise).

        Returns (output, response, latency_ms) with provenance pre-filled
        from the fallback decision.
        """
        fallback = self._fallback_decision(
            error, extra_forbid_families=extra_forbid_families
        )
        if fallback is None:
            raise error
        if callable(self._on_fallback_selected):
            self._on_fallback_selected(
                self.agent_id, str(getattr(fallback, "family", "") or "").strip()
            )
        logger.info(
            f"Agent   │ {self.agent_id} → falling back to "
            f"{fallback.provider_name}/{fallback.model} "
            f"({getattr(fallback, 'family', '')})"
        )
        try:
            self._last_attempted_model = fallback.model
            self._last_attempted_provider = str(
                getattr(fallback, "provider_name", "") or ""
            )
            started = time.perf_counter()
            try:
                response = await fallback.provider.generate(
                    messages=messages,  # original messages: no error text leaks across families
                    model=fallback.model,
                    temperature=temperature,
                    max_tokens=self.max_tokens,
                )
            except Exception as exc:
                self._record_exception_usage(exc)
                raise
            latency_ms = (time.perf_counter() - started) * 1000.0
            self._record_usage(response)
            output = self._parse_and_validate(response.content, valid_ids=valid_ids)
        except BaseException:
            if callable(self._on_fallback_selected):
                self._on_fallback_selected(self.agent_id, "")
            raise
        output.provider = fallback.provider_name
        output.model = response.model or fallback.model
        output.family = getattr(fallback, "family", "")
        output.outcome = "fallback_success"
        return output, response, latency_ms

    def _fallback_decision(
        self,
        error: Exception,
        extra_forbid_families: set[str] | None = None,
    ) -> Any:
        """Ask the router for another family, or None if unavailable.

        Fail-open: routers without fallback_for (e.g. test doubles) simply
        yield no fallback and the validation error propagates. Under bench
        family pins, outside-pin candidates are walked past (bounded chain)
        so the retry never selects an out-of-pin model in the first place;
        None means "stay on this model or degrade", never "substitute".
        """
        router = self._router
        routing = self._routing
        fallback_for = getattr(router, "fallback_for", None)
        if router is None or routing is None or not callable(fallback_for):
            return None
        allowed = self._allowed_families
        forbid = (
            set(self._forbid_families)
            | {
                str(f).strip()
                for f in (getattr(routing, "forbid_families", ()) or ())
                if str(f).strip()
            }
            | {str(f).strip() for f in (extra_forbid_families or ()) if str(f).strip()}
        )
        current = routing
        seen: set[tuple[str, str]] = {
            (
                str(getattr(routing, "provider_name", "")),
                str(getattr(routing, "model", "")),
            )
        }
        supports_exclude_models = _router_supports_exclude_models(router, fallback_for)
        for _ in range(8):
            try:
                candidate = _call_fallback_for(
                    fallback_for,
                    current,
                    error,
                    forbid,
                    exclude_models=seen,
                    allowed_families=allowed,
                )
            except Exception as e:  # noqa: BLE001 — fallback routing must not kill the run
                logger.warning(
                    "Agent   │ %s — fallback routing failed (type=%s)",
                    self.agent_id,
                    type(e).__name__,
                )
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
            candidate_family = str(getattr(candidate, "family", ""))
            if forbid and candidate_family in forbid:
                logger.info(
                    f"Agent   │ {self.agent_id} — fallback family in forbidden "
                    f"set ({', '.join(sorted(forbid))}); trying the next fallback"
                )
                if not supports_exclude_models:
                    current = candidate
                continue
            if allowed is not None and candidate_family not in allowed:
                logger.info(
                    f"Agent   │ {self.agent_id} — fallback family outside "
                    f"pins ({', '.join(allowed)}); trying the next fallback"
                )
                if not supports_exclude_models:
                    current = candidate
                continue
            return candidate
        return None

    @staticmethod
    def _valid_ids_from_context(
        context: dict[str, Any] | None,
    ) -> list[str] | None:
        """Agent IDs the reply may reference (critique mode only)."""
        if context and isinstance(context.get("valid_agent_ids"), list):
            return [str(aid) for aid in context["valid_agent_ids"]]
        return None

    @staticmethod
    def _peer_forbid_families_from_context(
        agent_type: str,
        context: dict[str, Any] | None,
    ) -> set[str]:
        """Families of peer outputs a critic is attacking (critique/adversarial)."""
        if agent_type != "critic" or not context:
            return set()
        if context.get("mode") not in ("critique", "adversarial"):
            return set()
        other_outputs = context.get("other_outputs")
        if not isinstance(other_outputs, list):
            return set()
        families: set[str] = set()
        for item in other_outputs:
            fam = (
                item.get("family", "")
                if isinstance(item, dict)
                else getattr(item, "family", "")
            )
            cleaned = str(fam or "").strip()
            if cleaned:
                families.add(cleaned)
        return families

    def _parse_and_validate(
        self, content: str, valid_ids: list[str] | None = None
    ) -> AgentOutput:
        """Extract JSON and validate the strict AgentOutput schema.

        Raises AgentValidationError on: no JSON found, bad JSON, schema
        violations (missing/extra keys, wrong types, empty position), or
        non-numeric/non-finite confidence. Unknown agent IDs in
        supports/disagrees_with are stripped (Fix B), not rejected.
        """
        text = (content or "").strip()
        json_str = self._extract_json(text)
        if json_str is None:
            raise AgentValidationError("no JSON object found in agent reply")
        try:
            data = json.loads(json_str)
        except json.JSONDecodeError as e:
            raise AgentValidationError(f"agent reply is not JSON: {e}") from e
        if not isinstance(data, dict):
            raise AgentValidationError("agent reply JSON is not an object")

        data = dict(data)
        if "outcome" in data:
            raise AgentValidationError("agent reply must not specify 'outcome'")
        if "confidence" not in data:
            raise AgentValidationError("agent reply is missing 'confidence'")
        try:
            calibrated, raw = AgentOutput.calibrate_confidence(data["confidence"])
        except (TypeError, ValueError) as e:
            raise AgentValidationError(str(e)) from e
        data["confidence"] = calibrated
        data["confidence_raw"] = raw

        summary = data.get("reasoning_summary", "")
        if isinstance(summary, str) and len(summary) > MAX_REASONING_SUMMARY_CHARS:
            data["reasoning_summary"] = (
                summary[:MAX_REASONING_SUMMARY_CHARS] + "... [truncated]"
            )

        try:
            output = AgentOutput.model_validate(data)
        except ValidationError as e:
            raise AgentValidationError(f"agent reply failed schema: {e}") from e

        if valid_ids is not None:
            allowed = set(valid_ids + [self.agent_id])
            stripped_supports = [aid for aid in output.supports if aid in allowed]
            stripped_disagrees = [
                aid for aid in output.disagrees_with if aid in allowed
            ]
            if len(stripped_supports) != len(output.supports) or len(
                stripped_disagrees
            ) != len(output.disagrees_with):
                logger.warning(
                    f"Agent   │ {self.agent_id} — stripped hallucinated agent IDs "
                    "(Fix B: supports/disagrees_with must reference known agents)"
                )
            output.supports = stripped_supports
            output.disagrees_with = stripped_disagrees

        output.agent_id = self.agent_id
        output.agent_type = self.agent_type
        return output

    @staticmethod
    def _extract_json(text: str) -> str | None:
        """
        Robustly extract a JSON object string from LLM output.

        Strategy:
        1. Strip markdown code fences of any language (```json, ```python, etc.)
        2. Find the first '{' character
        3. Walk forward, tracking brace depth, to find the matching '}'
        4. Return the substring as the candidate JSON

        Returns None if no valid JSON object structure is found.
        """
        # Step 1: Strip markdown code fences (handles ```json, ```javascript, etc.)
        stripped = re.sub(r"```\w*\s*", "", text)
        stripped = stripped.replace("```", "").strip()

        # Step 2: Find the first '{' — start of JSON object
        start = stripped.find("{")
        if start == -1:
            return None

        # Step 3: Walk forward tracking brace depth to find the matching '}'
        depth = 0
        in_string = False
        escape_next = False

        for i in range(start, len(stripped)):
            char = stripped[i]

            if escape_next:
                escape_next = False
                continue

            if char == "\\" and in_string:
                escape_next = True
                continue

            if char == '"' and not escape_next:
                in_string = not in_string
                continue

            if in_string:
                continue

            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
                if depth == 0:
                    return stripped[start : i + 1]

        return None

    # ── Convenience for debate rounds ────────────────────────────────

    async def critique(
        self,
        question: str,
        other_outputs: list[AgentOutput],
        round_number: int,
        *,
        context: dict[str, Any] | None = None,
    ) -> AgentOutput:
        """Review peer outputs while retaining optional run-local context."""
        valid_agent_ids = [o.agent_id for o in other_outputs]
        critique_context: dict[str, Any] = {
            "round_number": round_number,
            "other_outputs": [o.to_dict() for o in other_outputs],
            "valid_agent_ids": valid_agent_ids,
            "mode": "critique",
        }
        if context:
            attachment_context = context.get("attachment_context")
            if isinstance(attachment_context, str) and attachment_context:
                critique_context["attachment_context"] = attachment_context
        output = await self.run(question, context=critique_context)

        # Validate referential integrity: strip hallucinated agent IDs.
        all_valid = set(valid_agent_ids + [self.agent_id])
        output.supports = [aid for aid in output.supports if aid in all_valid]
        output.disagrees_with = [
            aid for aid in output.disagrees_with if aid in all_valid
        ]
        return output
