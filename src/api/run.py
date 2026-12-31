"""Assembly — stateless web run (POST /api/run, SSE).

Web mode stores nothing: no database file, no disk writes. Runs live in
a process-local in-memory registry (single-worker topology) with a TTL and
global + per-IP concurrency caps. Keys,
questions and answers are held in memory for the run only and never
stored; logs carry metadata (run prefix, tier, timings, counts) only.
"""

import asyncio
import json
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from src.api.request_context import (
    StaleQuotaOverrideError,
    _diversity_is_blocked,
    _filtered_router,
    accepted_stale_quota,
    build_request_context,
    diversity_payload,
    stale_quota_payload,
    stale_quota_warning,
    verify_run_provider_keys,
)
from src.core.config import settings
from src.core.logging_config import logger
from src.core.rate_limit import (
    MAX_RUNS_PER_IP,
    check_rate_limit,
    client_ip,
    count_invalid_request,
)
from src.database.schemas import RunRequest
from src.orchestration.capacity import KeyBudget, heuristic_suggestion, plan_capacity
from src.providers.quota import get_limiter
from src.providers.router import MIN_FAMILIES_TO_START
from src.research.attachments import (
    Attachment,
    AttachmentContext,
    AttachmentValidationError,
    build_attachment_context,
    validate_attachments,
)

router = APIRouter(prefix="/api/run", tags=["run"])

#: Machine-readable code for "no usable model family" rejections.
BLOCKED_CODE = "blocked_no_usable_keys"

#: Minimum distinct model families for a healthy team (mirrors catalog).
MINIMUM_FAMILIES = MIN_FAMILIES_TO_START

#: The events with a run's warnings (src/api/events.py). run.finished has none.
_EVENTS_WITH_WARNINGS = frozenset({"execution.completed", "execution.failed_partial"})


def _sanitized_code(name: str) -> str:
    """Lowercase alphanumeric failure code (safe for logs and SSE)."""
    code = re.sub(r"[^a-z0-9]+", "_", (name or "").lower()).strip("_")
    return code[:64] or "internal_error"


def _failure_code_for(exc: BaseException) -> str:
    """Map an exception to a safe, low-cardinality failure code.

    Only the exception *type* (and a few well-known safe substrings)
    influence the code. The raw message is never logged or emitted, since
    provider errors can echo credentials or request bodies.
    """
    from src.providers.router import PinViolationError

    if isinstance(exc, PinViolationError):
        return "pin_violation"
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError)):
        return "timeout"
    if isinstance(exc, RuntimeError):
        try:
            msg = str(exc).lower()
        except Exception:  # noqa: BLE001 — str() must never break classification
            msg = ""
        if "usable model" in msg or "model family" in msg or "family" in msg:
            return "no_usable_models"
        return "runtime_error"
    if isinstance(exc, ValueError):
        return "invalid_state"
    if isinstance(exc, ConnectionError):
        return "provider_unavailable"
    return _sanitized_code(type(exc).__name__)


def _safe_failure_message(stage: str, code: str) -> str:
    """Actionable client message with no secrets, bodies, or raw errors."""
    if code == "pin_violation":
        return (
            "A role model pin conflicts with the active selection, provider keys, "
            "or team family-isolation rules. Choose an available model in the selected "
            "set; the critic must use a different family from the solvers."
        )
    return (
        f"Run failed during {stage} ({code}). "
        "Check your provider keys and quota, then try again."
    )


#: Bound for a cancelled run task to finish provider teardown. A stalled
#: provider close must not hold request credentials or registry entries forever.
RUN_TEARDOWN_TIMEOUT_SECONDS = 5.0
#: Extra grace after re-cancelling a task that missed the teardown bound.
RUN_TEARDOWN_GRACE_SECONDS = 1.0


@dataclass
class _RunEntry:
    run_id: str
    created_at: float
    task: asyncio.Task | None = None
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    done: bool = False
    usage: list[dict] = field(default_factory=list)
    #: Peer IP owning the run (per-IP concurrency cap; names only, no keys).
    ip: str = ""
    cancelling: bool = False
    #: Mutable request key maps owned by this run; cleared on forced teardown.
    secret_maps: list[dict[str, str]] = field(default_factory=list)
    #: Watchdog task that bounds provider teardown after cancellation.
    teardown_task: asyncio.Task | None = None


def _clear_run_secrets(entry: _RunEntry) -> None:
    """Wipe request key maps that a stalled run task still references."""
    for secret_map in entry.secret_maps:
        secret_map.clear()


def _cancel_unfinished_run(entry: _RunEntry) -> None:
    """Cancel a live task when its SSE consumer disconnects before completion."""
    if entry.task is not None and not entry.done and not entry.task.done():
        entry.task.cancel()


def _abandon_run_task(task: asyncio.Task, ip: str = "") -> None:
    """Track a run task that survived cancellation past teardown bounds."""
    if task in _abandoned_run_tasks:
        return
    _abandoned_run_tasks[task] = ip
    task.add_done_callback(lambda done_task: _abandoned_run_tasks.pop(done_task, None))


async def _bound_teardown(entry: _RunEntry) -> None:
    """Keep cancelled-run teardown bounded without waiting for another event."""
    task = entry.task
    if task is None:
        return
    try:
        done, _ = await asyncio.wait({task}, timeout=RUN_TEARDOWN_TIMEOUT_SECONDS)
        if done:
            return
        # Provider close is still stalled: drop request credentials now, then
        # interrupt an interruptible close await and bound the final grace.
        _clear_run_secrets(entry)
        task.cancel()
        done, _ = await asyncio.wait({task}, timeout=RUN_TEARDOWN_GRACE_SECONDS)
        if not done:
            # Keep the survivor visible to the shutdown check and to admission
            # limits before the registry entry is dropped.
            _abandon_run_task(task, entry.ip)
            if _runs.get(entry.run_id) is entry:
                _runs.pop(entry.run_id, None)
    except asyncio.CancelledError:
        raise


def _ensure_teardown_bound(entry: _RunEntry) -> None:
    """Start the teardown watchdog once per cancelling entry."""
    if entry.teardown_task is not None and not entry.teardown_task.done():
        return
    entry.teardown_task = asyncio.create_task(_bound_teardown(entry))


def _finish_stream_entry(entry: _RunEntry) -> None:
    """Cancel an unfinished run and remove it once its task settles.

    A cancelled task can still be closing provider transports. Keep the
    registry entry until it finishes so a concurrent shutdown sweep can
    await that cleanup instead of seeing an empty registry. A watchdog bounds
    teardown independently of later requests or stream disconnects.
    """
    task = entry.task
    if task is not None and not task.done():
        if not entry.cancelling:
            entry.cancelling = True
            task.cancel()
            task.add_done_callback(lambda _task: _runs.pop(entry.run_id, None))
        _ensure_teardown_bound(entry)
    else:
        _runs.pop(entry.run_id, None)


_runs: dict[str, _RunEntry] = {}
_runs_lock = asyncio.Lock()

#: Run tasks that outlived the teardown bounds, recorded by the watchdog or
#: by shutdown. Values are the owning peer IP so survivors still count
#: against the per-IP admission cap until they finish.
_abandoned_run_tasks: dict[asyncio.Task, str] = {}


def pending_run_tasks() -> list[asyncio.Task]:
    """Return run tasks that ignored cancellation past the teardown bounds."""
    for task in list(_abandoned_run_tasks):
        if task.done():
            _abandoned_run_tasks.pop(task, None)
    return list(_abandoned_run_tasks)


async def cancel_all_runs() -> int:
    """Cancel every in-flight web run and clear the process-local registry.

    Called during graceful shutdown and by restart-behavior tests. A backend
    restart discards active runs: SSE clients lose the stream and must start a
    new run because web mode has no re-attach or resume endpoint.
    """
    async with _runs_lock:
        entries = list(_runs.values())
        _runs.clear()
    tasks: list[asyncio.Task] = []
    task_ips: dict[asyncio.Task, str] = {}
    for entry in entries:
        if entry.task is not None and not entry.task.done():
            if not entry.cancelling:
                entry.cancelling = True
                entry.task.cancel()
            _ensure_teardown_bound(entry)
            tasks.append(entry.task)
            task_ips[entry.task] = entry.ip
    if tasks:
        try:
            # asyncio.wait returns at the deadline even when a task suppresses
            # cancellation. wait_for would keep waiting for child cancellation.
            await asyncio.wait(
                tasks,
                timeout=RUN_TEARDOWN_TIMEOUT_SECONDS + RUN_TEARDOWN_GRACE_SECONDS,
            )
        finally:
            pending = [task for task in tasks if not task.done()]
            if pending:
                for entry in entries:
                    _clear_run_secrets(entry)
                for task in pending:
                    _abandon_run_task(task, task_ips.get(task, ""))
    return len(tasks)


MAX_CONCURRENT_ATTACHMENT_VALIDATIONS = 4
MAX_ATTACHMENT_VALIDATION_WAITERS = 8


class AttachmentValidationQueueFull(Exception):
    """Raised when the attachment validation waiter queue threshold is reached."""


class AttachmentValidationGate:
    """Limits concurrent CPU-intensive attachment validations and bounds waiting requests."""

    def __init__(self, max_concurrent: int = 4, max_waiters: int = 8) -> None:
        self.max_concurrent = max_concurrent
        self.max_waiters = max_waiters
        self._semaphore = asyncio.Semaphore(max_concurrent)
        self._waiters = 0
        self._lock = asyncio.Lock()

    @property
    def waiters(self) -> int:
        return self._waiters

    async def __aenter__(self) -> None:
        async with self._lock:
            if self._semaphore.locked() and self._waiters >= self.max_waiters:
                raise AttachmentValidationQueueFull()
            self._waiters += 1

        try:
            await self._semaphore.acquire()
        finally:
            async with self._lock:
                self._waiters = max(0, self._waiters - 1)

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: Any,
    ) -> None:
        self._semaphore.release()


_ATTACHMENT_VALIDATION_GATE = AttachmentValidationGate(
    max_concurrent=MAX_CONCURRENT_ATTACHMENT_VALIDATIONS,
    max_waiters=MAX_ATTACHMENT_VALIDATION_WAITERS,
)
_ATTACHMENT_VALIDATION_SEMAPHORE = _ATTACHMENT_VALIDATION_GATE._semaphore


def _process_attachments_worker(
    raw_items: list[dict],
) -> tuple[list[Attachment], AttachmentContext]:
    """CPU-bound worker executing attachment decoding and parsing off the event loop."""
    attachments = validate_attachments(raw_items)
    attachment_data = build_attachment_context(attachments)
    return attachments, attachment_data


def _now() -> float:
    return time.monotonic()


async def _sweep_expired() -> None:
    ttl = settings.run_ttl_seconds
    now = _now()
    expired = [rid for rid, e in _runs.items() if now - e.created_at > ttl]
    for rid in expired:
        entry = _runs.get(rid)
        if entry is not None:
            _finish_stream_entry(entry)


async def _count_invalid_or_429(ip: str) -> JSONResponse | None:
    """Record a validation failure, or 429 JSON when its budget is spent."""
    try:
        await count_invalid_request(ip)
    except HTTPException as exc:
        if exc.status_code == 429:
            return JSONResponse(
                status_code=429,
                content={"detail": "Too many invalid requests; try again later."},
            )
        raise
    return None


async def _execute_run(
    run_id: str,
    question: str,
    tier: int,
    provider_keys: dict[str, str],
    allowed: set[str],
    pins: dict[str, str],
    usage_snapshot: list[dict],
    entry: _RunEntry,
    search_keys: dict[str, str] | None = None,
    router_override=None,
    attachment_context: str = "",
    request_warning: str = "",
) -> None:
    """Run the orchestrator, forwarding recorder events into the SSE queue.

    ``request_warning`` comes from the request rather than the orchestration.
    It is added to the warnings of execution.completed or execution.failed_partial.

    All initialization (import, limiter, router, orchestrator) runs inside
    the protected block so every failure — not just execute() errors —
    ends the run with a ``run.finished`` event and terminates the stream
    instead of leaving the client on heartbeats.
    """
    stage_holder = {"stage": "run_init", "events": 0}

    async def on_progress(event: dict) -> None:
        """Track the lifecycle stage and queue each orchestrator progress event."""
        # Track the last lifecycle stage for failure diagnostics (envelope
        # `state` when present, else the event name). Names only, no content.
        if isinstance(event, dict):
            state = event.get("state") or event.get("event_type")
            if isinstance(state, str) and state:
                stage_holder["stage"] = state[:64]
            stage_holder["events"] += 1
        item = dict(event)
        if request_warning and item.get("event_type") in _EVENTS_WITH_WARNINGS:
            data = dict(item.get("data") or {})
            data["warnings"] = [request_warning, *(data.get("warnings") or [])]
            item["data"] = data
        await entry.queue.put(item)

    result_status = "failed"
    usage: list[dict] = []
    limiter = None
    snapshot_token = None
    try:
        from src.orchestration.orchestrator import Orchestrator

        stage_holder["stage"] = "limiter_init"
        limiter = get_limiter()
        from src.providers.quota import fingerprint_key

        key_ids = {
            provider: fingerprint_key(key)
            for provider, key in provider_keys.items()
            if key
        }
        snapshot_token = limiter.set_usage_snapshot(
            usage_snapshot or [], owner_key_ids=key_ids
        )
        if router_override is None:
            stage_holder["stage"] = "router_init"
            router_override = _filtered_router(provider_keys, allowed, pins)
        stage_holder["stage"] = "orchestrator_init"
        orch = Orchestrator()
        # Use the per-run router (keys + selection) instead of the shared one.
        orch.router = router_override  # type: ignore[assignment]
        stage_holder["stage"] = "orchestrator_start"
        result = await orch.execute(
            execution_id=run_id,
            question=question,
            time_budget_minutes=tier,
            on_progress=on_progress,
            provider_keys=provider_keys or None,
            search_keys=search_keys,
            router_override=router_override,
            attachment_context=attachment_context,
        )
        result_status = result.status
        # Updated usage counters (counts only, never keys).
        usage = [
            {
                "provider": str(u.get("provider", "")),
                "model": str(u.get("model", "")),
                "count": int(u.get("count", 0) or 0),
                "tokens": int(u.get("tokens", 0) or 0),
            }
            for u in (usage_snapshot or [])
        ]
        usage.append(
            {
                "provider": "run",
                "model": "",
                "count": 1,
                "tokens": int(result.total_tokens or 0),
            }
        )
        entry.usage = usage
        if result_status == "completed":
            await entry.queue.put(
                {
                    "event_type": "run.finished",
                    "run_id": run_id,
                    "status": result_status,
                    "usage": usage,
                }
            )
        elif result_status == "cancelled":
            # Stopped by the user, so there is no failure to explain.
            await entry.queue.put(
                {
                    "event_type": "run.finished",
                    "run_id": run_id,
                    "status": result_status,
                    "usage": usage,
                    "stage": stage_holder["stage"],
                }
            )
        else:
            # The orchestrator settled without an exception but did not
            # complete (e.g. status "failed"): emit safe diagnostics so the
            # client can show a failure state instead of a blank team.
            stage = stage_holder["stage"]
            code = "execution_failed"
            logger.error(
                f"Run     │ {run_id[:8]}... failed stage={stage} code={code} "
                f"events={stage_holder['events']} status={result_status}"
            )
            await entry.queue.put(
                {
                    "event_type": "run.finished",
                    "run_id": run_id,
                    "status": result_status,
                    "usage": usage,
                    "stage": stage,
                    "error_code": code,
                    "error_class": "ExecutionResult",
                    "message": _safe_failure_message(stage, code),
                }
            )
    except asyncio.CancelledError:
        await entry.queue.put(
            {
                "event_type": "run.finished",
                "run_id": run_id,
                "status": "cancelled",
                "stage": stage_holder["stage"],
            }
        )
    except Exception as exc:  # noqa: BLE001 — run must finish as an event, not a crash
        # Safe diagnostics only: start of the run ID, stage, exception class, sanitized
        # code. Never log keys, bodies, auth headers, or the raw message.
        stage = stage_holder["stage"]
        error_class = type(exc).__name__[:64]
        code = _failure_code_for(exc)
        logger.error(
            f"Run     │ {run_id[:8]}... failed stage={stage} "
            f"error={error_class} code={code} events={stage_holder['events']}"
        )
        await entry.queue.put(
            {
                "event_type": "run.finished",
                "run_id": run_id,
                "status": "failed",
                "stage": stage,
                "error_code": code,
                "error_class": error_class,
                "message": _safe_failure_message(stage, code),
            }
        )
    finally:
        entry.done = True
        await entry.queue.put(None)  # type: ignore[arg-type] — SSE terminator
        if limiter is not None and snapshot_token is not None:
            try:
                limiter.reset_usage_snapshot(snapshot_token)
            except Exception:  # noqa: BLE001, S110 — cleanup must not raise
                pass
        # Request material is owned by this task only. Drop references even
        # on initialization, provider, timeout, and cancellation failures.
        provider_keys.clear()
        if search_keys is not None:
            search_keys.clear()


@router.post("/{run_id}/cancel")
async def cancel_run(run_id: str, request: Request) -> JSONResponse:
    """Cancel a run but leave its stream open, so the last events still arrive.

    Closing the stream also cancels the run, but loses what was not sent yet,
    such as the outcome of a critique that had just ended. The ID is only known
    to the client that started the run.
    """
    ip = client_ip(request)
    # Before the lookup, so that a right guess after too many wrong ones fails
    # too. If this refuses a real Stop, the browser closes the stream instead.
    await check_rate_limit(
        f"ip:{ip}", "stop_run", settings.rate_limit_invalid_per_min_per_ip, 60
    )
    entry = _runs.get(run_id)
    if entry is None or entry.ip != ip:
        return JSONResponse(status_code=404, content={"detail": "Run not found."})
    if entry.task is not None and not entry.task.done():
        _finish_stream_entry(entry)
    return JSONResponse(status_code=202, content={"status": "cancelling"})


@router.post("", response_class=StreamingResponse)
async def start_run(req: RunRequest, request: Request):
    """Stream a full run as SSE. Cancels on disconnect. Stateless."""
    ip = client_ip(request)
    # Validation first: a request that fails validation counts against
    # the looser invalid budget, never against the 5/min run budget.
    question = (req.question or "").strip()
    if not question:
        limited = await _count_invalid_or_429(ip)
        return (
            limited
            if limited is not None
            else JSONResponse(status_code=422, content={"detail": "Invalid request."})
        )
    if len(question) > settings.max_question_chars:
        limited = await _count_invalid_or_429(ip)
        return (
            limited
            if limited is not None
            else JSONResponse(status_code=422, content={"detail": "Invalid request."})
        )
    if req.time_budget_minutes not in (3, 5, 10, 15):
        limited = await _count_invalid_or_429(ip)
        return (
            limited
            if limited is not None
            else JSONResponse(status_code=422, content={"detail": "Invalid request."})
        )
    if len(req.provider_keys or {}) > 20:
        limited = await _count_invalid_or_429(ip)
        return (
            limited
            if limited is not None
            else JSONResponse(status_code=422, content={"detail": "Invalid request."})
        )

    if req.attachments:
        await check_rate_limit(
            f"ip:{ip}",
            "attachment_validation",
            settings.rate_limit_invalid_per_min_per_ip,
            60,
        )

    raw_items = [item.model_dump() for item in (req.attachments or [])]
    try:
        if raw_items:
            async with _ATTACHMENT_VALIDATION_GATE:
                _attachments, attachment_data = await asyncio.to_thread(
                    _process_attachments_worker, raw_items
                )
        else:
            attachment_data = build_attachment_context([])
    except AttachmentValidationQueueFull:
        return JSONResponse(
            status_code=503,
            content={
                "detail": "Server is busy. Too many attachment validations in progress. Please retry shortly."
            },
            headers={"Retry-After": "5"},
        )
    except AttachmentValidationError as exc:
        limited = await _count_invalid_or_429(ip)
        if limited is not None:
            return limited
        return JSONResponse(status_code=422, content={"detail": str(exc)})

    await check_rate_limit(
        f"ip:{ip}", "run", settings.rate_limit_run_per_min_per_ip, 60
    )
    await _sweep_expired()

    # One shared per-request context for keys, selection, and quota, so
    # the diversity verdict here and the router used below cannot diverge.
    from src.providers.router import PinViolationError

    try:
        # Checked again here: a browser's preflight or catalog is never trusted.
        stale_quota = accepted_stale_quota(req.stale_quota_override_provider_ids)
        (
            verified_keys,
            verified_models,
            provider_issues,
        ) = await verify_run_provider_keys(
            dict(req.provider_keys or {}),
            list(req.model_selection.selected or []),
            accept_stale_quota=stale_quota,
        )
        ctx = build_request_context(
            verified_keys,
            dict(req.search_keys) if req.search_keys is not None else None,
            verified_models,
            dict(req.model_selection.pins or {}),
            [u.model_dump() for u in (req.usage_snapshot or [])],
            provider_issues,
            stale_quota=stale_quota,
        )
    except StaleQuotaOverrideError as exc:
        return JSONResponse(
            status_code=422,
            content={"code": "stale_quota_override_invalid", "detail": str(exc)},
        )
    except PinViolationError as exc:
        return JSONResponse(
            status_code=422,
            content={"code": "pin_violation", "detail": str(exc)},
        )
    allowed, pins = ctx.allowed, ctx.pins

    # Compute the diversity snapshot once so the gate verdict, 400 detail,
    # and run.started payload cannot diverge.
    has_diversity_gate = callable(getattr(ctx.router, "diversity_gate", None))
    run_diversity = diversity_payload(ctx.router, allowed)
    if has_diversity_gate:
        raw_count = run_diversity.get("families_count", 0)
        fam_count = (
            raw_count
            if isinstance(raw_count, int) and not isinstance(raw_count, bool)
            else 0
        )
        blocked = (
            run_diversity.get("level") == "BLOCKED" or fam_count < MINIMUM_FAMILIES
        )
    else:
        blocked = _diversity_is_blocked(ctx.router, allowed)

    # No usable model family: refuse before streaming or spending quota.
    if blocked:
        if ctx.quota_snapshot_token is not None:
            get_limiter().reset_usage_snapshot(ctx.quota_snapshot_token)
            ctx.quota_snapshot_token = None
        await ctx.aclose()
        gate_reasons = run_diversity.get("reasons")
        gate_detail = (
            str(gate_reasons[0])
            if isinstance(gate_reasons, list) and gate_reasons and gate_reasons[0]
            else ""
        )
        detail = (
            "Not enough usable solver/critic model families. Add tested keys with fresh quota configuration "
            + f"for at least {MINIMUM_FAMILIES} distinct families; three are recommended."
        )
        if gate_detail:
            detail += f" {gate_detail}"
        if ctx.provider_issues:
            detail += " Provider readiness: " + "; ".join(ctx.provider_issues[:4])
        return JSONResponse(
            status_code=400,
            content={
                "code": BLOCKED_CODE,
                "detail": detail,
                "minimum_families": MINIMUM_FAMILIES,
            },
        )

    # The request snapshot is already reconciled into limiter counters; don't
    # subtract client-reported usage a second time. Recompute capacity on this
    # exact request and fail closed: a browser's preflight verdict is never trusted.
    limiter = get_limiter()
    keys = [
        KeyBudget(
            provider=e.get("provider", "unknown"),
            rpm_limit=e.get("rpm_limit"),
            rpd_remaining=e.get("rpd_remaining"),
            tpm_limit=e.get("tpm_limit"),
            tpd_remaining=e.get("tpd_remaining"),
        )
        for e in (ctx.quota_snapshot or [])
    ]
    try:
        plan = plan_capacity(
            keys,
            req.time_budget_minutes,
            heuristic_suggestion(question),
        )
    except Exception as exc:  # noqa: BLE001 — capacity validation must fail closed
        logger.warning(
            "Run     │ capacity check rejected (type=%s)", type(exc).__name__
        )
        plan = None
    if plan is None or not plan.feasible:
        if ctx.quota_snapshot_token is not None:
            limiter.reset_usage_snapshot(ctx.quota_snapshot_token)
            ctx.quota_snapshot_token = None
        await ctx.aclose()
        return JSONResponse(
            status_code=429,
            content={
                "code": "capacity_infeasible",
                "detail": "No execution plan fits the current provider capacity.",
            },
        )

    confirmed_tier = (
        req.confirmed_tier
        if req.confirmed_tier is not None
        else req.time_budget_minutes
    )
    if plan.feasible_tier != confirmed_tier:
        if ctx.quota_snapshot_token is not None:
            limiter.reset_usage_snapshot(ctx.quota_snapshot_token)
            ctx.quota_snapshot_token = None
        await ctx.aclose()
        return JSONResponse(
            status_code=409,
            content={
                "code": "capacity_confirmation_required",
                "requested_tier": req.time_budget_minutes,
                "feasible_tier": plan.feasible_tier,
                "detail": (
                    "Provider capacity changed or the selected tier was not confirmed. "
                    "Run preflight again and confirm the currently feasible tier."
                ),
            },
        )

    effective_tier = plan.feasible_tier

    rejection: JSONResponse | None = None
    async with _runs_lock:
        # Count both registered runs and abandoned survivors so a run that
        # is still closing providers cannot be bypassed by its own timeout.
        active = sum(1 for e in _runs.values() if not e.done)
        active += sum(1 for t in _abandoned_run_tasks if not t.done())
        if active >= settings.max_concurrent_runs:
            if ctx.quota_snapshot_token is not None:
                get_limiter().reset_usage_snapshot(ctx.quota_snapshot_token)
                ctx.quota_snapshot_token = None
            rejection = JSONResponse(
                status_code=429, content={"detail": "Server busy, try again later."}
            )
        else:
            ip_active = sum(1 for e in _runs.values() if not e.done and e.ip == ip)
            ip_active += sum(
                1
                for t, tip in _abandoned_run_tasks.items()
                if not t.done() and tip == ip
            )
            if ip_active >= MAX_RUNS_PER_IP:
                if ctx.quota_snapshot_token is not None:
                    get_limiter().reset_usage_snapshot(ctx.quota_snapshot_token)
                    ctx.quota_snapshot_token = None
                rejection = JSONResponse(
                    status_code=429,
                    content={
                        "detail": (
                            f"Concurrent execution limit reached ({MAX_RUNS_PER_IP}). "
                            "Wait for your current run to finish."
                        )
                    },
                )
            else:
                run_id = f"run-{uuid.uuid4().hex[:12]}"
                search_keys = (
                    dict(req.search_keys) if req.search_keys is not None else None
                )
                entry = _RunEntry(
                    run_id=run_id,
                    created_at=_now(),
                    ip=ip,
                    secret_maps=[verified_keys]
                    + ([search_keys] if search_keys is not None else []),
                )
                _runs[run_id] = entry
    if rejection is not None:
        # Release the lock before potentially slow provider cleanup so a
        # stalled close cannot block cancel_all_runs() during shutdown.
        await ctx.aclose()
        return rejection

    # Reuse the diversity snapshot computed above for run.started (metadata only).

    await entry.queue.put(
        {
            "event_type": "run.started",
            "run_id": run_id,
            "time_budget_minutes": effective_tier,
            "diversity": run_diversity,
            "stale_quota": stale_quota_payload(ctx.stale_quota),
            "attachment_truncated": attachment_data.truncated,
            "attachment_included_count": len(attachment_data.filenames),
        }
    )

    logger.info(
        f"Run     │ start tier={effective_tier} models={len(allowed) or 'auto'}"
    )
    if ctx.stale_quota:
        logger.warning(f"Run     │ {stale_quota_warning(ctx.stale_quota)}")
    if ctx.quota_snapshot_token is not None:
        get_limiter().reset_usage_snapshot(ctx.quota_snapshot_token)
        ctx.quota_snapshot_token = None

    entry.task = asyncio.create_task(
        _execute_run(
            run_id,
            question,
            effective_tier,
            verified_keys,
            allowed,
            pins,
            [u.model_dump() for u in (req.usage_snapshot or [])],
            entry,
            search_keys=search_keys,
            router_override=ctx.router,
            attachment_context=attachment_data.block,
            request_warning=(
                stale_quota_warning(ctx.stale_quota) if ctx.stale_quota else ""
            ),
        )
    )

    heartbeat = max(5, settings.sse_heartbeat_seconds)

    async def event_stream():  # type: ignore[no-untyped-def]
        try:
            while True:
                try:
                    item = await asyncio.wait_for(entry.queue.get(), timeout=heartbeat)
                except TimeoutError:
                    yield ":heartbeat\n\n"
                    continue
                if item is None:
                    break
                yield f"data: {json.dumps(item)}\n\n"
                if isinstance(item, dict) and item.get("event_type") == "run.finished":
                    # Drain terminator then close.
                    try:
                        term = await asyncio.wait_for(entry.queue.get(), timeout=2.0)
                        _ = term
                    except TimeoutError:
                        pass
                    break
        except asyncio.CancelledError:
            # Client disconnect cleanup is handled in finally for every exit path.
            raise
        finally:
            _finish_stream_entry(entry)
            logger.info("Run     │ finished")

    return StreamingResponse(event_stream(), media_type="text/event-stream")
