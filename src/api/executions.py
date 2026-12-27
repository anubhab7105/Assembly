"""Assembly — Executions API (desktop local history + open preflight).

Web mode is stateless: use POST /api/run (SSE) instead. The persisted
endpoints below serve desktop/dev local history only. No accounts, no
user_id ownership anywhere.
"""

import asyncio
import json
from datetime import datetime, timezone
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from src.api.events import event_to_wire, fetch_events, fetch_latest_seq, persist_event
from src.core.config import settings
from src.core.desktop_auth import consume_scoped_ticket, verify_desktop_token
from src.core.logging_config import logger
from src.core.rate_limit import check_rate_limit, client_ip, execution_tracker
from src.database.base import SessionLocal, get_db
from src.database.models import AgentRun, Execution
from src.database.schemas import (
    EventListResponse,
    ExecutionCancelResponse,
    ExecutionRequest,
    ExecutionResponse,
    PlannerSuggestionResponse,
    PreflightResponse,
)
from src.orchestration.capacity import KeyBudget, heuristic_suggestion, plan_capacity
from src.orchestration.orchestrator import Orchestrator
from src.research.sanitize import scan_for_injection, summarize_flags

router = APIRouter(prefix="/api/executions", tags=["executions"])

_ws_connections: dict[str, list[WebSocket]] = {}
_ws_seq: dict[int, int] = {}
# Live events held back per socket until its replay has finished.
_ws_replaying: dict[int, list[tuple[str, object]]] = {}
_run_tasks: dict[str, asyncio.Task] = {}
MAX_WS_CONNECTIONS_PER_EXEC: int = 20
# Longest wait for one event to reach one socket. Kept below the
# orchestrator's PROGRESS_SEND_SECONDS, which bounds the whole delivery.
WS_SEND_SECONDS: float = 2.0
# Longest wait to tell a stalled client to reconnect. It runs in the background,
# so it can last until the client reads again. The server's keepalive covers
# longer stalls: after about 40 seconds it queues a close of its own.
WS_CLOSE_SECONDS: float = 60.0
# Strong references: asyncio keeps only weak ones to running tasks.
_ws_close_tasks: set[asyncio.Task] = set()
_TERMINAL_EXECUTION_STATUSES = ("completed", "failed", "failed_partial", "cancelled")

_orchestrator = Orchestrator()


def reconcile_interrupted_executions() -> int:
    """Mark any active SQLite execution rows without live tasks as failed."""
    if settings.is_web:
        return 0
    db = SessionLocal()
    try:
        stale_rows = (
            db.query(Execution)
            .filter(
                (Execution.status.is_(None))
                | Execution.status.notin_(_TERMINAL_EXECUTION_STATUSES)
            )
            .all()
        )
        now = datetime.now(timezone.utc)
        reconciled = 0
        for row in stale_rows:
            if row.id in _run_tasks:
                continue
            row.status = "failed"
            if row.completed_at is None:
                row.completed_at = now
            reconciled += 1
        if reconciled:
            db.commit()
        return reconciled
    finally:
        db.close()


async def close_all_websockets(
    *, code: int = status.WS_1001_GOING_AWAY, reason: str = "Server shutting down"
) -> None:
    """Close and clear all active execution WebSocket connections on shutdown."""
    sockets: list[WebSocket] = []
    for conns in list(_ws_connections.values()):
        sockets.extend(conns)
    _ws_connections.clear()
    _ws_seq.clear()
    _ws_replaying.clear()
    for ws in sockets:
        try:
            await ws.close(code=code, reason=reason)
        except Exception:  # noqa: BLE001, S110 — shutdown cleanup must not raise
            pass
    # Dropped clients are closed by the server's own shutdown; do not outlive it.
    closing = list(_ws_close_tasks)
    for task in closing:
        task.cancel()
    await asyncio.gather(*closing, return_exceptions=True)


def _require_desktop() -> None:
    if settings.is_web:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Use POST /api/run in web mode.",
        )


def _build_preflight(
    question: str,
    tier: int,
    router_override=None,
) -> PreflightResponse:
    suggestion = heuristic_suggestion(question)
    router_obj = (
        router_override if router_override is not None else _orchestrator.router
    )
    raw_snapshot = (
        router_obj.quota_snapshot() if hasattr(router_obj, "quota_snapshot") else []
    )
    keys = [
        KeyBudget(
            provider=entry.get("provider", "unknown"),
            rpm_limit=entry.get("rpm_limit"),
            rpd_remaining=entry.get("rpd_remaining"),
            tpm_limit=entry.get("tpm_limit"),
            tpd_remaining=entry.get("tpd_remaining"),
        )
        for entry in raw_snapshot
    ]
    # The request's quota snapshot has already been reconciled by the limiter.
    # Subtracting it again here would double-count client-reported usage.
    plan = plan_capacity(keys, tier, suggestion)
    warnings = list(plan.warnings)
    for entry in raw_snapshot:
        if (entry.get("cooldown_seconds") or 0) > 0:
            warnings.append(
                f"Provider {entry.get('provider')} is cooling down "
                f"({entry.get('cooldown_seconds')}s); "
                "it may be unavailable at execution start."
            )
            break

    from src.orchestration.capacity import (
        TIER_MAX_AGENTS,
        TIER_MAX_ROUNDS,
        cost_of_plan,
    )
    from src.orchestration.core_roles import (
        ensure_core_roles,
        final_roles_with_synthesizer,
        single_family_warning,
    )
    from src.providers.router import DiversityGateResponse

    # FR-2: final team roles after the core-role guarantee (+ synthesizer).
    team_roles = list(suggestion.roles)
    team_roles, _core_adjust = ensure_core_roles(
        team_roles, TIER_MAX_AGENTS.get(tier, 3)
    )
    final_roles = final_roles_with_synthesizer(team_roles)
    families_for_warning = (
        router_obj.available_families()
        if hasattr(router_obj, "available_families")
        else []
    )
    fam_warning = single_family_warning(families_for_warning)
    if fam_warning and fam_warning not in warnings:
        warnings.append(fam_warning)

    ceiling_agents = TIER_MAX_AGENTS.get(plan.feasible_tier, plan.agents)
    ceiling_rounds = TIER_MAX_ROUNDS.get(plan.feasible_tier, plan.rounds)
    # Median = planned rounds (consensus typically stops early here);
    # worst = ceiling rounds (consensus never reached, every round runs).
    expected_calls_median = plan.estimated_calls
    expected_calls_worst = cost_of_plan(
        plan.agents, max(plan.rounds, ceiling_rounds), plan.search_budget
    )
    try:
        gate = (
            router_obj.diversity_gate()
            if hasattr(router_obj, "diversity_gate")
            else None
        )
        diversity = (
            DiversityGateResponse(**gate.to_dict())  # type: ignore[arg-type]
            if gate is not None
            else DiversityGateResponse()
        )
    except Exception:  # noqa: BLE001 — preflight must answer, never 500
        diversity = DiversityGateResponse()

    return PreflightResponse(
        question=question,
        requested_tier=tier,
        feasible_tier=plan.feasible_tier,
        feasible=plan.feasible,
        downgraded=plan.downgraded,
        agents=plan.agents,
        rounds=plan.rounds,
        search_budget=plan.search_budget,
        estimated_calls=plan.estimated_calls,
        estimated_seconds=round(plan.estimated_seconds, 1),
        affordable_calls=plan.affordable_calls,
        synth_reserve_seconds=round(plan.synth_reserve_seconds, 1),
        warnings=warnings,
        explanation=plan.explanation,
        planner_suggestion=PlannerSuggestionResponse(
            roles=list(suggestion.roles),
            complexity=suggestion.complexity,
            needs_research=suggestion.needs_research,
            estimated_rounds=suggestion.estimated_rounds,
        ),
        usable_keys=len(keys),
        providers=[k.provider for k in keys],
        families=router_obj.available_families()
        if hasattr(router_obj, "available_families")
        else [],
        ceiling_agents=ceiling_agents,
        ceiling_rounds=ceiling_rounds,
        expected_calls_median=expected_calls_median,
        expected_calls_worst=expected_calls_worst,
        expected_tokens_median=plan.estimated_tokens_median,
        expected_tokens_worst=plan.estimated_tokens_worst,
        diversity=diversity,
        final_roles=final_roles,
    )


@router.post("/", response_model=ExecutionResponse)
async def create_execution(
    req: ExecutionRequest, request: Request, db: Session = Depends(get_db)
):
    """Desktop/dev only: submit a question, track locally. Web uses /api/run."""
    _require_desktop()
    ip = client_ip(request)
    await check_rate_limit(f"ip:{ip}", "create_execution", 5, 60)
    if req.time_budget_minutes not in (3, 5, 10, 15):
        raise HTTPException(
            status_code=400, detail="Time budget must be 3, 5, 10, or 15 minutes."
        )
    if len(req.question) > settings.max_question_chars:
        raise HTTPException(status_code=422, detail="Invalid request.")

    question_flags = scan_for_injection(req.question)
    if question_flags:
        logger.warning(
            f"Exec    | Injection markers in question: {summarize_flags(question_flags)}"
        )

    execution = Execution(
        question=req.question,
        time_budget_minutes=req.time_budget_minutes,
        status="pending",
        started_at=datetime.now(timezone.utc),
    )
    db.add(execution)
    db.commit()
    db.refresh(execution)

    await execution_tracker.acquire(ip)
    coro = None
    try:
        coro = _run_execution(
            execution.id,
            req.question,
            req.time_budget_minutes,
            req.provider_keys,
            search_keys=req.search_keys,
            is_demo=req.is_demo,
            ip=ip,
        )
        task = asyncio.get_running_loop().create_task(coro)
    except Exception:
        if coro is not None:
            coro.close()
        await execution_tracker.release(ip)
        raise

    # Ownership of the acquired slot now belongs to the background task.
    _run_tasks[execution.id] = task
    return ExecutionResponse.model_validate(execution)


@router.post("/{execution_id}/cancel", response_model=ExecutionCancelResponse)
async def cancel_execution(execution_id: str, db: Session = Depends(get_db)):
    """Request cancellation of a running execution (desktop/dev)."""
    _require_desktop()
    execution = db.query(Execution).filter(Execution.id == execution_id).first()
    if not execution:
        raise HTTPException(status_code=404, detail="Execution not found.")
    if execution.status in _TERMINAL_EXECUTION_STATUSES:
        return ExecutionCancelResponse(id=execution_id, status=execution.status)
    _orchestrator.request_cancel(execution_id)
    task = _run_tasks.get(execution_id)
    if task is not None and not task.done():
        _cancel_task(task)
        logger.info(f"Exec    │ Cancel delivered to {execution_id[:8]}...")
        return ExecutionCancelResponse(id=execution_id, status="cancelling")
    execution.status = "cancelled"
    if execution.completed_at is None:
        execution.completed_at = datetime.now(timezone.utc)
    db.commit()
    return ExecutionCancelResponse(id=execution_id, status="cancelled")


@router.get("/preflight")
async def preflight() -> JSONResponse:
    """Gone: use POST /api/preflight (per-request keys in the body)."""
    return JSONResponse(
        status_code=410,
        content={
            "detail": "Gone: use POST /api/preflight.",
            "use": "POST /api/preflight",
        },
    )


@router.post("/preflight")
async def preflight_post() -> JSONResponse:
    """Gone: use POST /api/preflight (per-request keys in the body)."""
    return JSONResponse(
        status_code=410,
        content={
            "detail": "Gone: use POST /api/preflight.",
            "use": "POST /api/preflight",
        },
    )


@router.get("/{execution_id}", response_model=ExecutionResponse)
async def get_execution(execution_id: str, db: Session = Depends(get_db)):
    """Get execution status and result (desktop/dev local history)."""
    _require_desktop()
    execution = db.query(Execution).filter(Execution.id == execution_id).first()
    if not execution:
        raise HTTPException(status_code=404, detail="Execution not found.")
    return ExecutionResponse.model_validate(execution)


@router.get("/{execution_id}/events", response_model=EventListResponse)
async def list_events(
    execution_id: str,
    after_seq: int = Query(0, ge=0),
    limit: int = Query(500, ge=1, le=2000),
    db: Session = Depends(get_db),
):
    """Replayable event log (desktop/dev local history)."""
    _require_desktop()
    execution = db.query(Execution).filter(Execution.id == execution_id).first()
    if not execution:
        raise HTTPException(status_code=404, detail="Execution not found.")
    rows = fetch_events(db, execution_id, after_seq=after_seq, limit=limit)
    return EventListResponse(
        events=[event_to_wire(row) for row in rows],
        latest_seq=fetch_latest_seq(db, execution_id),
    )


# ═════════════════════════════════════════════════════════════════════
# WebSocket — Real-time Progress (local desktop/dev; web uses SSE)
# ═════════════════════════════════════════════════════════════════════


@router.websocket("/ws/{execution_id}")
async def websocket_progress(websocket: WebSocket, execution_id: str):
    """Local desktop/dev progress socket with mode-specific access checks."""
    # Persisted executions are local-only. Hosted web mode uses the
    # stateless /api/run SSE stream and must never expose this socket.
    is_local_dev = settings.app_mode == "dev" and settings.app_env == "development"
    if settings.is_web or (settings.app_mode == "dev" and not is_local_dev):
        await websocket.close(code=4004, reason="Execution WebSocket unavailable")
        return

    origin = websocket.headers.get("origin")
    allowed = settings.cors_origins
    normalized_allowed = [value.rstrip("/") for value in allowed]
    if is_local_dev:
        # The dev browser does not have the backend-generated desktop token.
        # Trust only an explicitly configured, non-wildcard frontend origin;
        # dev mode is a single-user local workflow, not a remote auth scheme.
        if not origin or "*" in allowed or origin.rstrip("/") not in normalized_allowed:
            await websocket.close(
                code=status.WS_1008_POLICY_VIOLATION, reason="Invalid Origin"
            )
            return
    elif (
        allowed
        and "*" not in allowed
        and origin
        and origin.rstrip("/") not in normalized_allowed
    ):
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION, reason="Invalid Origin"
        )
        return

    await websocket.accept()
    if not is_local_dev:
        # Desktop clients must prove possession of the sidecar token or a
        # single-use execution_ws ticket bound to this execution_id before any
        # execution lookup or event replay. Legacy hello frames are not auth.
        try:
            data = await asyncio.wait_for(websocket.receive_text(), timeout=5.0)
            msg = json.loads(data)
            candidate_token = msg.get("token") if isinstance(msg, dict) else None
            is_valid = (
                isinstance(msg, dict)
                and msg.get("type") == "auth"
                and isinstance(candidate_token, str)
                and (
                    verify_desktop_token(candidate_token)
                    or consume_scoped_ticket(
                        candidate_token,
                        scope="execution_ws",
                        execution_id=execution_id,
                    )
                )
            )
            if not is_valid:
                await websocket.close(code=4001, reason="Authentication failed")
                return
        except Exception:
            await websocket.close(code=4001, reason="Authentication failed")
            return

    db = SessionLocal()
    try:
        execution = db.query(Execution).filter(Execution.id == execution_id).first()
        if not execution:
            await websocket.close(code=4004, reason="Not found")
            return
    finally:
        db.close()

    current_conns = _ws_connections.get(execution_id, [])
    if len(current_conns) >= MAX_WS_CONNECTIONS_PER_EXEC:
        logger.warning(f"WS      | Connection cap reached for {execution_id[:8]}...")
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION, reason="Too many connections"
        )
        return

    try:
        after_seq = int(websocket.query_params.get("after_seq", "0") or "0")
    except ValueError:
        after_seq = 0
    after_seq = max(0, after_seq)

    if execution_id not in _ws_connections:
        _ws_connections[execution_id] = []
    _ws_connections[execution_id].append(websocket)
    _ws_seq[id(websocket)] = after_seq
    held: list[tuple[str, object]] = []
    _ws_replaying[id(websocket)] = held

    logger.info(f"WS      | Client connected for execution {execution_id[:8]}...")

    db = SessionLocal()
    try:
        rows = fetch_events(db, execution_id, after_seq=after_seq)
    except Exception:
        # Otherwise live events would be held for it without end.
        _cleanup_ws(execution_id, websocket)
        raise
    finally:
        db.close()
    try:
        for row in rows:
            message = json.dumps(event_to_wire(row))
            if not await _deliver_to_ws(execution_id, websocket, message, row.seq):
                return
        # Clients ignore an event older than the last one they saw, so events
        # that arrived during the replay follow it, in order.
        while held:
            if not await _deliver_to_ws(execution_id, websocket, *held.pop(0)):
                return
        # No await since the last check, so nothing can slip in between.
        _ws_replaying.pop(id(websocket), None)

        while True:
            data = await websocket.receive_text()
            if data == "ping":
                await websocket.send_text("pong")
                continue

            try:
                message = json.loads(data)
            except (json.JSONDecodeError, TypeError):
                message = None
            if data.strip().lower() == "hello" or (
                isinstance(message, dict) and message.get("type") == "hello"
            ):
                await websocket.close(
                    code=4001, reason="Legacy hello message is not supported"
                )
                return
    except WebSocketDisconnect:
        logger.info(f"WS      | Client disconnected from {execution_id[:8]}...")
    except Exception:
        pass
    finally:
        _cleanup_ws(execution_id, websocket)


def _cleanup_ws(execution_id: str, websocket: WebSocket) -> None:
    """Unregister one socket and drop its replay state."""
    conns = _ws_connections.get(execution_id)
    if conns is not None:
        remaining = [ws for ws in conns if ws != websocket]
        if remaining:
            _ws_connections[execution_id] = remaining
        else:
            _ws_connections.pop(execution_id, None)
    _ws_seq.pop(id(websocket), None)
    _ws_replaying.pop(id(websocket), None)


def _drop_stalled_ws(execution_id: str, websocket: WebSocket) -> None:
    """Unregister a socket that missed an event and close it in the background."""
    logger.warning(f"WS      | Dropping stalled client of {execution_id[:8]}...")
    _cleanup_ws(execution_id, websocket)
    # Closing can stall too, so it must not hold up the run.
    task = asyncio.create_task(_close_stalled_ws(websocket))
    _ws_close_tasks.add(task)
    task.add_done_callback(_ws_close_tasks.discard)


async def _close_stalled_ws(websocket: WebSocket) -> None:
    """Close a stalled socket so its client reconnects and replays from the log."""
    try:
        async with asyncio.timeout(WS_CLOSE_SECONDS):
            await websocket.close(
                code=status.WS_1013_TRY_AGAIN_LATER, reason="Connection stalled"
            )
    except Exception as e:  # noqa: BLE001 — the socket is already unregistered
        logger.info(f"WS      | Stalled socket did not close (type={type(e).__name__})")


async def _send_to_ws(
    execution_id: str, websocket: WebSocket, message: str, seq: object
) -> None:
    """Send one live event, or hold it while the socket is still replaying."""
    held = _ws_replaying.get(id(websocket))
    if held is not None:
        held.append((message, seq))
        return
    await _deliver_to_ws(execution_id, websocket, message, seq)


async def _deliver_to_ws(
    execution_id: str, websocket: WebSocket, message: str, seq: object
) -> bool:
    """Send one event to one socket; drop the socket if it fails or stalls.

    Returns False when the socket was dropped.
    """
    watermark = _ws_seq.get(id(websocket), 0)
    if isinstance(seq, int) and seq <= watermark:
        return True
    try:
        async with asyncio.timeout(WS_SEND_SECONDS):
            await websocket.send_text(message)
    except TimeoutError:
        _drop_stalled_ws(execution_id, websocket)
        return False
    except Exception:  # noqa: BLE001 — a dead socket must not affect the others
        _cleanup_ws(execution_id, websocket)
        return False
    if isinstance(seq, int):
        _ws_seq[id(websocket)] = max(watermark, seq)
    return True


# ═════════════════════════════════════════════════════════════════════
# Background Execution Runner (desktop/dev, persisted locally)
# ═════════════════════════════════════════════════════════════════════


def _with_outcome_evidence(
    entry: dict[str, Any], evidence: dict[str, Any]
) -> dict[str, Any]:
    """Fill a routing entry's missing provenance from its agent_outcomes item.

    Explicit routing metadata always wins. A success is attributed only when
    the item names the model that produced it: the agent id alone survives
    retries and reroutes, so it proves nothing about the listed model.
    """
    if str(entry.get("attempt_outcome") or "").strip():
        return entry
    merged = dict(entry)
    outcome = evidence.get("outcome")
    if outcome in ("failed", "not_run"):
        merged["attempt_outcome"] = outcome
    if entry.get("provenance_source") or str(entry.get("assigned_model") or "").strip():
        return merged

    assigned = (entry.get("model"), entry.get("provider_name"))
    if evidence.get("attempt_model") and evidence.get("attempt_provider_name"):
        assigned = (evidence["attempt_model"], evidence["attempt_provider_name"])
    contributor = assigned
    if evidence.get("model") and evidence.get("provider_name"):
        contributor = (evidence["model"], evidence["provider_name"])
        merged["attempt_outcome"] = outcome
        if evidence.get("latest_attempt_failed"):
            merged["attempt_outcome"] = "failed"
            merged["provenance_source"] = "historical_completed"
    merged["model"], merged["provider_name"] = contributor
    merged["assigned_model"], merged["assigned_provider_name"] = assigned
    return merged


def _persist_agent_runs(
    db: Session,
    execution_id: str,
    routing: list[dict[str, Any]],
    agent_outcomes: list[dict[str, Any]] | None = None,
) -> None:
    """Store one AgentRun row per agent: model/provider names only, never keys.

    "not_run" covers agents with no recorded attempt; an attempt that errored
    or timed out is "failed". A cancelled execution reports no routing, so it stores no agent rows.

    `model`/`provider` name the model whose output was used, `assigned_*` the
    one assigned to the latest attempt (a validation fallback does not change
    it), and `attempt_outcome` how that attempt ended. `agent_outcomes` supplies them
    for routing entries without explicit provenance.
    """
    evidence_by_id = {
        str(item["agent_id"]): item
        for item in agent_outcomes or []
        if item.get("agent_id")
    }
    for raw_entry in routing or []:
        entry = _with_outcome_evidence(
            raw_entry, evidence_by_id.get(str(raw_entry.get("agent_id") or ""), {})
        )
        provenance_source = entry.get("provenance_source")
        attempt_outcome = entry.get("attempt_outcome")
        normalized_outcome = (
            attempt_outcome.strip()
            if isinstance(attempt_outcome, str) and attempt_outcome.strip()
            else None
        )
        if provenance_source == "historical_completed":
            status = "completed_historical"
        elif provenance_source == "assigned_only":
            status = (
                normalized_outcome
                if normalized_outcome in ("failed", "not_run")
                else "not_run"
            )
        elif normalized_outcome in ("failed", "not_run"):
            status = normalized_outcome
        else:
            status = "completed"
        model = str(entry.get("model") or "")
        provider = str(entry.get("provider_name") or "")
        raw_assigned_model = entry.get("assigned_model")
        assigned_model = (
            (
                raw_assigned_model.strip()
                if isinstance(raw_assigned_model, str) and raw_assigned_model.strip()
                else None
            )
            or model
            or None
        )
        raw_assigned_provider = entry.get("assigned_provider_name")
        assigned_provider = (
            (
                raw_assigned_provider.strip()
                if isinstance(raw_assigned_provider, str)
                and raw_assigned_provider.strip()
                else None
            )
            or provider
            or None
        )
        db.add(
            AgentRun(
                execution_id=execution_id,
                agent_type=entry.get("agent_type", "unknown"),
                role_description=entry.get("role_description", ""),
                model=model,
                provider=provider,
                assigned_model=assigned_model,
                assigned_provider=assigned_provider,
                attempt_outcome=normalized_outcome,
                status=status,
            )
        )


async def _run_execution(
    execution_id: str,
    question: str,
    time_budget_minutes: int,
    provider_keys: dict[str, str] | None = None,
    search_keys: dict[str, str] | None = None,
    is_demo: bool = False,
    ip: str = "global",
):
    """Run the orchestrator in the background and stream to WS clients."""
    logger.info(f"Exec    │ Starting background execution {execution_id[:8]}...")

    async def on_progress(event: dict):
        """Forward execution updates to the event stream and persist the safe event metadata."""
        state = event.get("state") or (event.get("data") or {}).get("state")
        if state:
            _persist_state(execution_id, state)
        _persist_progress_event(execution_id, event)
        connections = list(_ws_connections.get(execution_id, []))
        message = json.dumps(event)
        sends = [
            asyncio.create_task(
                _send_to_ws(execution_id, ws, message, event.get("seq"))
            )
            for ws in connections
        ]
        try:
            # In parallel, so one slow socket cannot delay or starve the others.
            await asyncio.gather(*sends)
        except asyncio.CancelledError:
            # The orchestrator's limit covers the database writes above as well,
            # so it can expire before WS_SEND_SECONDS. Clients do not notice a
            # missed event, but they do replay it after reconnecting. A send
            # that finished has delivered the event or held it for a replay.
            for ws, send in zip(connections, sends, strict=True):
                if send.cancelled():
                    _drop_stalled_ws(execution_id, ws)
            raise

    try:
        router_override = None
        if is_demo:
            from pathlib import Path

            from src.providers.replay_provider import ReplayRouter

            demo_path = Path("recordings/demo.json")
            if not demo_path.exists():
                import glob
                import os

                recordings = glob.glob("recordings/run-*.json")
                if recordings:
                    demo_path = Path(max(recordings, key=os.path.getctime))

            if demo_path.exists():
                logger.info(f"Exec    │ Loading demo recording from {demo_path}")
                router_override = ReplayRouter.load(demo_path, delay_scale=1.0)
            else:
                logger.warning("Exec    │ Demo mode requested but no recordings found.")

        result = await _orchestrator.execute(
            execution_id=execution_id,
            question=question,
            time_budget_minutes=time_budget_minutes,
            on_progress=on_progress,
            provider_keys=provider_keys,
            search_keys=search_keys,
            router_override=router_override,
        )

        db = SessionLocal()
        try:
            execution = db.query(Execution).filter(Execution.id == execution_id).first()
            if execution:
                execution.status = result.status
                execution.final_answer = result.answer
                execution.final_sources = result.sources
                execution.consensus_score = result.consensus_score
                execution.problem_type = result.problem_type
                execution.complexity = result.complexity
                execution.agent_count = result.agent_count
                execution.debate_rounds = result.debate_rounds
                execution.total_tokens_used = result.total_tokens
                execution.completed_at = datetime.now(timezone.utc)
                _persist_agent_runs(
                    db, execution_id, result.routing, result.agent_outcomes
                )
                db.commit()
        finally:
            db.close()

    except asyncio.CancelledError:
        logger.info(f"Exec    │ Background execution {execution_id[:8]}... cancelled")
        _persist_state(execution_id, "cancelled", finished=True)
    except Exception as e:
        logger.error(
            "Exec    │ Background execution failed (type=%s)", type(e).__name__
        )
        db = SessionLocal()
        try:
            execution = db.query(Execution).filter(Execution.id == execution_id).first()
            if execution:
                execution.status = "failed"
                execution.completed_at = datetime.now(timezone.utc)
                db.commit()
        finally:
            db.close()
    finally:
        _run_tasks.pop(execution_id, None)
        await execution_tracker.release(ip)


def _cancel_task(task: asyncio.Task) -> None:
    """Request cancellation of a background task from any thread."""
    try:
        running: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    try:
        owner = task.get_loop()
    except RuntimeError:
        owner = None
    if owner is not None and running is not None and owner is not running:
        owner.call_soon_threadsafe(task.cancel)
    else:
        task.cancel()


def _persist_progress_event(execution_id: str, event: dict) -> None:
    """Append one recorder-built event to the execution_events log (desktop)."""
    if settings.is_web:
        return
    if not isinstance(event.get("event_type"), str):
        return
    db = SessionLocal()
    try:
        seq = event.get("seq")
        if not isinstance(seq, int) or seq < 1:
            seq = fetch_latest_seq(db, execution_id) + 1
            event = {**event, "seq": seq}
        persist_event(db, execution_id, event)
    finally:
        db.close()


def _persist_state(execution_id: str, state: str, finished: bool = False) -> None:
    """Write a lifecycle state to the execution row (desktop, best-effort)."""
    if settings.is_web:
        return
    db = SessionLocal()
    try:
        execution = db.query(Execution).filter(Execution.id == execution_id).first()
        if execution is None:
            return
        execution.status = state
        if finished:
            execution.completed_at = datetime.now(timezone.utc)
        db.commit()
    except Exception as e:  # noqa: BLE001 — reporting must not break execution
        logger.warning(
            f"Exec    │ State persist skipped for {execution_id[:8]}...: {e}"
        )
    finally:
        db.close()
