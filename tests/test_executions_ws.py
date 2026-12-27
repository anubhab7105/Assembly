"""Regression tests for execution WebSocket tracking and shutdown cleanup."""

import asyncio
import json
from collections.abc import Callable, Generator
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import WebSocketDisconnect, status
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

import src.api.executions as exec_mod
import src.core.rate_limit as rl
from src.core.config import settings
from src.database.base import Base
from src.database.models import Execution
from src.orchestration.orchestrator import PROGRESS_SEND_SECONDS


class _FakeWebSocket:
    """Minimal async WebSocket test double matching FastAPI/Starlette usage."""

    def __init__(self, origin: str = "http://localhost:3000") -> None:
        self.headers = {"origin": origin}
        self.query_params: dict[str, str] = {}
        self.accepted = asyncio.Event()
        self.sent_texts: list[str] = []
        self.closed = False
        self.close_code: int | None = None
        self.close_reason: str | None = None
        self._recv_queue: asyncio.Queue[str | BaseException] = asyncio.Queue()

    async def accept(self) -> None:
        self.accepted.set()

    async def send_text(self, data: str) -> None:
        if self.closed:
            raise RuntimeError("WebSocket is closed")
        self.sent_texts.append(data)

    async def receive_text(self) -> str:
        item = await self._recv_queue.get()
        if isinstance(item, BaseException):
            raise item
        return item

    async def close(
        self, code: int = status.WS_1000_NORMAL_CLOSURE, reason: str | None = None
    ) -> None:
        if not self.closed:
            self.closed = True
            self.close_code = code
            self.close_reason = reason
            await self._recv_queue.put(WebSocketDisconnect(code=code))

    async def push_client_text(self, text: str) -> None:
        await self._recv_queue.put(text)

    async def disconnect_client(
        self, code: int = status.WS_1000_NORMAL_CLOSURE
    ) -> None:
        await self._recv_queue.put(WebSocketDisconnect(code=code))


async def _wait_until(condition: Callable[[], object]) -> None:
    """Let the other tasks run until ``condition`` holds."""
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(0)


async def _skip_time(monkeypatch: pytest.MonkeyPatch, seconds: float) -> None:
    """Move the event loop's clock forward and let every timer due by then fire."""
    loop = asyncio.get_running_loop()
    now = loop.time
    timer = asyncio.create_task(asyncio.sleep(seconds))
    await asyncio.sleep(0)  # the timer has started
    monkeypatch.setattr(loop, "time", lambda: now() + seconds)
    await timer


def _make_result() -> SimpleNamespace:
    return SimpleNamespace(
        status="completed",
        answer="done",
        sources=[],
        consensus_score=0.95,
        problem_type="general",
        complexity="low",
        agent_count=1,
        debate_rounds=1,
        total_tokens=10,
        routing=[],
        agent_outcomes=[],
    )


@pytest.fixture()
def ws_env(
    monkeypatch: pytest.MonkeyPatch,
) -> Generator[sessionmaker[Session], None, None]:
    """Provide isolated SQLite DB and clean WebSocket registry state."""
    monkeypatch.setattr(settings, "app_mode", "dev")
    monkeypatch.setattr(settings, "app_env", "development")

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    testing_session: sessionmaker[Session] = sessionmaker(bind=engine)
    Base.metadata.create_all(bind=engine)
    monkeypatch.setattr(exec_mod, "SessionLocal", testing_session)

    exec_mod._ws_connections.clear()
    exec_mod._ws_seq.clear()
    exec_mod._ws_replaying.clear()
    exec_mod._run_tasks.clear()
    try:
        yield testing_session
    finally:
        exec_mod._ws_connections.clear()
        exec_mod._ws_seq.clear()
        exec_mod._ws_replaying.clear()
        exec_mod._run_tasks.clear()
        Base.metadata.drop_all(bind=engine)


def _create_execution_row(
    session_factory: sessionmaker[Session],
    execution_id: str,
    status_val: str = "running",
) -> None:
    db = session_factory()
    try:
        db.add(
            Execution(
                id=execution_id,
                question="Test WS shutdown",
                time_budget_minutes=3,
                status=status_val,
                started_at=datetime.now(timezone.utc),
            )
        )
        db.commit()
    finally:
        db.close()


@pytest.mark.asyncio
async def test_close_all_websockets_closes_sockets_after_execution_completes(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Sockets parked in receive_text after _run_execution finishes remain closable on shutdown."""
    execution_id = "exec-ws-shutdown-1"
    ip = "127.0.0.1"
    _create_execution_row(ws_env, execution_id)

    exec_started = asyncio.Event()
    exec_release = asyncio.Event()

    async def fake_execute(*, on_progress: Any, **kwargs: Any) -> SimpleNamespace:
        exec_started.set()
        await exec_release.wait()
        await on_progress(
            {"event_type": "execution.completed", "seq": 1, "state": "completed"}
        )
        return _make_result()

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)

    await rl.execution_tracker.acquire(ip)
    run_task = asyncio.create_task(
        exec_mod._run_execution(
            execution_id=execution_id,
            question="Test WS shutdown",
            time_budget_minutes=3,
            ip=ip,
        )
    )
    await asyncio.wait_for(exec_started.wait(), timeout=2.0)

    ws = _FakeWebSocket()
    ws_task = asyncio.create_task(exec_mod.websocket_progress(ws, execution_id))  # type: ignore[arg-type]
    await asyncio.wait_for(ws.accepted.wait(), timeout=2.0)
    await asyncio.sleep(0)
    assert ws in exec_mod._ws_connections.get(execution_id, [])

    # Finish _run_execution while the WebSocket handler stays open waiting for frames.
    exec_release.set()
    await asyncio.wait_for(run_task, timeout=2.0)

    assert any("execution.completed" in msg for msg in ws.sent_texts)
    assert ws in exec_mod._ws_connections.get(execution_id, [])

    # Confirm the handler is still alive and parked on receive_text().
    await ws.push_client_text("ping")
    await _wait_until(lambda: "pong" in ws.sent_texts)

    # Shutdown must still reach and close the live socket so its handler exits cleanly.
    await exec_mod.close_all_websockets(reason="Server shutting down")
    await asyncio.wait_for(ws_task, timeout=2.0)

    assert ws.closed is True
    assert ws.close_code == status.WS_1001_GOING_AWAY
    assert ws.close_reason == "Server shutting down"
    assert exec_mod._ws_connections == {}
    assert exec_mod._ws_seq == {}
    assert rl._global_executions == 0


@pytest.mark.asyncio
async def test_cleanup_ws_pops_empty_execution_entry_on_disconnect(
    ws_env: sessionmaker[Session],
) -> None:
    """Normal client disconnect removes empty execution entries from _ws_connections."""
    execution_id = "exec-ws-disconnect-1"
    _create_execution_row(ws_env, execution_id, status_val="completed")

    ws = _FakeWebSocket()
    ws_task = asyncio.create_task(exec_mod.websocket_progress(ws, execution_id))  # type: ignore[arg-type]
    await asyncio.wait_for(ws.accepted.wait(), timeout=2.0)
    await asyncio.sleep(0)

    assert ws in exec_mod._ws_connections.get(execution_id, [])
    assert id(ws) in exec_mod._ws_seq

    await ws.disconnect_client()
    await asyncio.wait_for(ws_task, timeout=2.0)

    assert execution_id not in exec_mod._ws_connections
    assert id(ws) not in exec_mod._ws_seq


class _StalledWebSocket(_FakeWebSocket):
    """A client that stopped reading: every send blocks."""

    def __init__(self) -> None:
        super().__init__()
        self.send_attempts = 0
        self.healthy: _FakeWebSocket | None = None
        self.healthy_count_when_dropped: int | None = None

    async def send_text(self, data: str) -> None:
        self.send_attempts += 1
        try:
            await asyncio.sleep(30)
        finally:
            if self.healthy is not None:
                self.healthy_count_when_dropped = len(self.healthy.sent_texts)


async def test_stalled_socket_does_not_affect_healthy_ones(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The healthy client gets every event; the stalled one is tried once, then closed."""
    execution_id = "exec-ws-stalled-1"
    _create_execution_row(ws_env, execution_id)
    monkeypatch.setattr(exec_mod, "WS_SEND_SECONDS", 0.05)
    stalled, healthy = _StalledWebSocket(), _FakeWebSocket()
    stalled.healthy = healthy
    exec_mod._ws_connections[execution_id] = [stalled, healthy]  # type: ignore[list-item]
    names = ["round.started", "synthesis.started", "execution.completed"]

    async def fake_execute(*, on_progress: Any, **kwargs: Any) -> SimpleNamespace:
        for seq, name in enumerate(names, start=1):
            await on_progress({"event_type": name, "seq": seq, "data": {}})
        return _make_result()

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)
    await rl.execution_tracker.acquire("127.0.0.1")
    await asyncio.wait_for(
        exec_mod._run_execution(
            execution_id=execution_id,
            question="Q?",
            time_budget_minutes=3,
            ip="127.0.0.1",
        ),
        timeout=5,
    )
    assert [json.loads(m)["event_type"] for m in healthy.sent_texts] == names
    assert not healthy.closed
    assert stalled.send_attempts == 1
    # Delivered in parallel: it did not wait for the stalled send to time out.
    assert stalled.healthy_count_when_dropped == 1
    await asyncio.gather(*exec_mod._ws_close_tasks)
    assert stalled.close_code == status.WS_1013_TRY_AGAIN_LATER


async def test_client_is_dropped_when_the_whole_delivery_is_cut_off(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The orchestrator's limit can expire first, e.g. after a slow database write.

    The client missed an event, so it must reconnect and replay.
    """
    execution_id = "exec-ws-cut-off"
    _create_execution_row(ws_env, execution_id)
    stalled, healthy = _StalledWebSocket(), _FakeWebSocket()
    exec_mod._ws_connections[execution_id] = [stalled, healthy]  # type: ignore[list-item]

    async def fake_execute(*, on_progress: Any, **kwargs: Any) -> SimpleNamespace:
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.05):
                await on_progress({"event_type": "timer.tick", "seq": 1, "data": {}})
        assert exec_mod._ws_connections[execution_id] == [healthy]
        await on_progress({"event_type": "execution.completed", "seq": 2, "data": {}})
        return _make_result()

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)
    await rl.execution_tracker.acquire("127.0.0.1")
    await asyncio.wait_for(
        exec_mod._run_execution(
            execution_id=execution_id,
            question="Q?",
            time_budget_minutes=3,
            ip="127.0.0.1",
        ),
        timeout=5,
    )
    await asyncio.gather(*exec_mod._ws_close_tasks)
    assert stalled.close_code == status.WS_1013_TRY_AGAIN_LATER
    assert stalled.send_attempts == 1
    assert [json.loads(m)["seq"] for m in healthy.sent_texts] == [1, 2]
    assert not healthy.closed


async def test_replaying_client_is_dropped_only_if_the_event_was_not_held(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cancel can stop the delivery before it even starts for a client."""
    execution_id = "exec-ws-not-held"
    _create_execution_row(ws_env, execution_id)
    ws = _FakeWebSocket()
    exec_mod._ws_connections[execution_id] = [ws]  # type: ignore[list-item]
    exec_mod._ws_replaying[id(ws)] = []
    # _run_execution swallows errors, so the states are checked at the end.
    seen: list[Any] = []

    async def fake_execute(*, on_progress: Any, **kwargs: Any) -> SimpleNamespace:
        def emit(seq: int) -> asyncio.Task[None]:
            return asyncio.create_task(
                on_progress({"event_type": "timer.tick", "seq": seq, "data": {}})
            )

        # Event 1 is held, then the delivery is cut off by another client.
        stalled = _StalledWebSocket()
        exec_mod._ws_connections[execution_id].append(stalled)  # type: ignore[arg-type]
        held = emit(1)
        await _wait_until(
            lambda: exec_mod._ws_replaying[id(ws)] and stalled.send_attempts
        )
        held.cancel()
        await asyncio.wait({held})
        seen.append(list(exec_mod._ws_connections[execution_id]))
        seen.append([seq for _, seq in exec_mod._ws_replaying[id(ws)]])

        # Event 2 is cancelled before its delivery starts, so it is not held.
        missed = emit(2)
        await asyncio.sleep(0)
        missed.cancel()
        await asyncio.wait({missed})
        seen.append(missed.cancelled())
        return _make_result()

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)
    await rl.execution_tracker.acquire("127.0.0.1")
    await asyncio.wait_for(
        exec_mod._run_execution(
            execution_id=execution_id,
            question="Q?",
            time_budget_minutes=3,
            ip="127.0.0.1",
        ),
        timeout=5,
    )
    await asyncio.gather(*exec_mod._ws_close_tasks)
    assert seen == [[ws], [1], True]
    assert execution_id not in exec_mod._ws_connections
    assert ws.close_code == status.WS_1013_TRY_AGAIN_LATER
    assert exec_mod._ws_replaying == {}


class _SlowWebSocket(_FakeWebSocket):
    """A client whose first send waits for ``release``; later ones yield."""

    def __init__(self) -> None:
        super().__init__()
        self.sending = asyncio.Event()
        self.release = asyncio.Event()

    async def send_text(self, data: str) -> None:
        if not self.sending.is_set():
            self.sending.set()
            await self.release.wait()
        await asyncio.sleep(0)
        await super().send_text(data)


async def test_live_events_wait_until_replay_has_finished(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A reconnecting client gets every event once, in order."""
    execution_id = "exec-ws-replay-1"
    _create_execution_row(ws_env, execution_id)
    ws = _SlowWebSocket()
    handlers: list[asyncio.Task[None]] = []

    async def fake_execute(*, on_progress: Any, **kwargs: Any) -> SimpleNamespace:
        async def emit(seq: int) -> None:
            await on_progress({"event_type": "timer.tick", "seq": seq, "data": {}})

        await emit(1)
        await emit(2)
        handlers.append(
            asyncio.create_task(exec_mod.websocket_progress(ws, execution_id))  # type: ignore[arg-type]
        )
        await asyncio.wait_for(ws.sending.wait(), timeout=2)
        await emit(3)  # while event 1 is still being replayed
        ws.release.set()
        for seq in range(4, 12):  # during and after the switch to live delivery
            await emit(seq)
            await asyncio.sleep(0)
        return _make_result()

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)
    await rl.execution_tracker.acquire("127.0.0.1")
    await asyncio.wait_for(
        exec_mod._run_execution(
            execution_id=execution_id,
            question="Q?",
            time_budget_minutes=3,
            ip="127.0.0.1",
        ),
        timeout=5,
    )
    await _wait_until(lambda: not exec_mod._ws_replaying)  # now live
    assert [json.loads(m)["seq"] for m in ws.sent_texts] == list(range(1, 12))
    await ws.disconnect_client()
    await asyncio.wait_for(handlers[0], timeout=2)


async def test_client_that_stalls_during_replay_is_dropped(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Held events must not pile up for a client that stopped reading."""
    execution_id = "exec-ws-replay-2"
    _create_execution_row(ws_env, execution_id)
    exec_mod._persist_progress_event(
        execution_id, {"event_type": "timer.tick", "seq": 1, "data": {}}
    )
    monkeypatch.setattr(exec_mod, "WS_SEND_SECONDS", 0.05)
    ws = _StalledWebSocket()
    await asyncio.wait_for(
        exec_mod.websocket_progress(ws, execution_id),  # type: ignore[arg-type]
        timeout=2,
    )
    await asyncio.gather(*exec_mod._ws_close_tasks)
    assert ws.send_attempts == 1
    assert ws.close_code == status.WS_1013_TRY_AGAIN_LATER
    assert exec_mod._ws_connections == {}
    assert exec_mod._ws_replaying == {}


async def test_failed_replay_lookup_unregisters_the_socket(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    _create_execution_row(ws_env, "exec-ws-replay-3")

    def broken(*args: Any, **kwargs: Any) -> list:
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(exec_mod, "fetch_events", broken)
    with pytest.raises(RuntimeError):
        await exec_mod.websocket_progress(_FakeWebSocket(), "exec-ws-replay-3")  # type: ignore[arg-type]
    assert exec_mod._ws_connections == {}
    assert exec_mod._ws_replaying == {}


async def test_stalled_client_is_told_to_reconnect_once_it_reads_again(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Giving up on the close would leave the client waiting for lost events."""
    monkeypatch.setattr(exec_mod, "WS_SEND_SECONDS", 0.02)
    reads_again = asyncio.Event()

    class _ClosesLate(_StalledWebSocket):
        async def close(
            self, code: int = status.WS_1000_NORMAL_CLOSURE, reason: str | None = None
        ) -> None:
            await reads_again.wait()
            await super().close(code, reason)

    ws = _ClosesLate()
    exec_mod._ws_connections["exec-ws-late"] = [ws]  # type: ignore[list-item]
    await exec_mod._send_to_ws("exec-ws-late", ws, "{}", 1)  # type: ignore[arg-type]
    (closing,) = exec_mod._ws_close_tasks
    # Far longer than a send may take, but still within the limit for a close.
    await _skip_time(monkeypatch, exec_mod.WS_CLOSE_SECONDS - 1)
    assert not closing.done()
    reads_again.set()
    await closing
    assert ws.close_code == status.WS_1013_TRY_AGAIN_LATER


async def test_shutdown_does_not_wait_for_a_stalled_close(
    ws_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(exec_mod, "WS_SEND_SECONDS", 0.02)

    class _NeverCloses(_StalledWebSocket):
        async def close(
            self, code: int = status.WS_1000_NORMAL_CLOSURE, reason: str | None = None
        ) -> None:
            await asyncio.sleep(30)

    ws = _NeverCloses()
    exec_mod._ws_connections["exec-ws-shutdown"] = [ws]  # type: ignore[list-item]
    await exec_mod._send_to_ws("exec-ws-shutdown", ws, "{}", 1)  # type: ignore[arg-type]
    (closing,) = exec_mod._ws_close_tasks
    await asyncio.wait_for(exec_mod.close_all_websockets(), timeout=2)
    assert closing.cancelled()


async def test_cancel_during_a_send_still_propagates(
    ws_env: sessionmaker[Session],
) -> None:
    """A user cancel is not mistaken for a stalled or dead socket."""
    ws = _StalledWebSocket()
    exec_mod._ws_connections["exec-ws-cancel"] = [ws]  # type: ignore[list-item]
    send = asyncio.create_task(
        exec_mod._send_to_ws("exec-ws-cancel", ws, "{}", 1)  # type: ignore[arg-type]
    )
    await asyncio.sleep(0)
    send.cancel()
    with pytest.raises(asyncio.CancelledError):
        await send
    assert exec_mod._ws_connections["exec-ws-cancel"] == [ws]


def test_socket_limit_expires_before_the_whole_delivery_limit() -> None:
    """Otherwise the outer limit would cut off healthy sockets as well."""
    assert exec_mod.WS_SEND_SECONDS < PROGRESS_SEND_SECONDS
