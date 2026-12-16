"""Regression tests for per-IP and global execution counter lifecycle."""

import asyncio
from collections.abc import Coroutine, Generator
from types import SimpleNamespace
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient, Response
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

import src.api.executions as exec_mod
import src.core.rate_limit as rl
from src.core.config import settings
from src.database.base import Base, get_db
from src.database.models import Execution
from src.main import app


def _make_result(answer: str = "ok") -> SimpleNamespace:
    return SimpleNamespace(
        status="completed",
        answer=answer,
        sources=[],
        consensus_score=0.9,
        problem_type="general",
        complexity="medium",
        agent_count=1,
        debate_rounds=1,
        total_tokens=10,
        routing=[],
    )


@pytest.fixture()
def exec_env(
    monkeypatch: pytest.MonkeyPatch,
) -> Generator[sessionmaker[Session], None, None]:
    """Configure desktop execution mode with an isolated in-memory SQLite DB."""
    monkeypatch.setattr(settings, "app_mode", "dev")
    monkeypatch.setattr(settings, "app_env", "development")

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    testing_session: sessionmaker[Session] = sessionmaker(bind=engine)
    Base.metadata.create_all(bind=engine)

    def override_get_db() -> Generator[Session, None, None]:
        db = testing_session()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    monkeypatch.setattr(exec_mod, "SessionLocal", testing_session)
    try:
        yield testing_session
    finally:
        app.dependency_overrides.pop(get_db, None)
        Base.metadata.drop_all(bind=engine)


async def _post_execution(
    ip: str, question: str = "Test execution question"
) -> Response:
    async with AsyncClient(
        transport=ASGITransport(app=app, client=(ip, 50000)),
        base_url="http://test",
    ) as client:
        return await client.post(
            "/api/executions/",
            json={"question": question, "time_budget_minutes": 3},
        )


@pytest.mark.asyncio
async def test_sequential_executions_same_ip_do_not_lock_out(
    exec_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """More than MAX_RUNS_PER_IP sequential runs from the same IP succeed."""
    ip = "10.0.0.1"

    async def fake_execute(**kwargs: Any) -> SimpleNamespace:
        return _make_result()

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)

    for idx in range(4):
        res = await _post_execution(ip, f"Question {idx}")
        assert res.status_code == 200, res.text
        exec_id = res.json()["id"]
        task = exec_mod._run_tasks.get(exec_id)
        if task is not None:
            await task

        assert rl._global_executions == 0
        assert rl._ip_executions.get(ip, 0) == 0
        assert "global" not in rl._ip_executions
        assert exec_id not in exec_mod._run_tasks


@pytest.mark.asyncio
async def test_per_ip_concurrent_limit_and_ip_isolation(
    exec_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Per-IP cap stays enforced while other IPs run independently."""
    ip_a = "10.0.0.10"
    ip_b = "10.0.0.20"
    started: dict[str, asyncio.Event] = {}
    release_a = asyncio.Event()
    release_b = asyncio.Event()

    async def fake_execute(
        *, execution_id: str, question: str, **kwargs: Any
    ) -> SimpleNamespace:
        gate = started.setdefault(question, asyncio.Event())
        gate.set()
        if question.startswith("a-"):
            await release_a.wait()
        else:
            await release_b.wait()
        return _make_result(question)

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)

    res_a1 = await _post_execution(ip_a, "a-1")
    res_a2 = await _post_execution(ip_a, "a-2")
    assert res_a1.status_code == 200
    assert res_a2.status_code == 200

    await asyncio.wait_for(started["a-1"].wait(), timeout=2.0)
    await asyncio.wait_for(started["a-2"].wait(), timeout=2.0)

    assert rl._global_executions == 2
    assert rl._ip_executions[ip_a] == rl.MAX_RUNS_PER_IP

    # 3rd concurrent run from the same IP is rejected.
    res_a3 = await _post_execution(ip_a, "a-3")
    assert res_a3.status_code == 429
    assert rl._global_executions == 2
    assert rl._ip_executions[ip_a] == rl.MAX_RUNS_PER_IP

    # Another IP can still run concurrently.
    res_b1 = await _post_execution(ip_b, "b-1")
    assert res_b1.status_code == 200
    await asyncio.wait_for(started["b-1"].wait(), timeout=2.0)

    assert rl._global_executions == 3
    assert rl._ip_executions[ip_a] == 2
    assert rl._ip_executions[ip_b] == 1

    # Releasing ip_a frees only ip_a slots while ip_b remains active.
    task_a1 = exec_mod._run_tasks[res_a1.json()["id"]]
    task_a2 = exec_mod._run_tasks[res_a2.json()["id"]]
    task_b1 = exec_mod._run_tasks[res_b1.json()["id"]]

    release_a.set()
    await asyncio.gather(task_a1, task_a2)

    assert rl._ip_executions.get(ip_a, 0) == 0
    assert rl._ip_executions[ip_b] == 1
    assert rl._global_executions == 1

    # Finish ip_b and confirm all counters return to 0.
    release_b.set()
    await task_b1
    assert rl._global_executions == 0
    assert len(rl._ip_executions) == 0


@pytest.mark.asyncio
async def test_failure_timeout_and_cancellation_release_once(
    exec_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Failure, timeout, and cancellation each release the acquired slot once."""
    ip = "10.0.0.30"
    other_ip = "10.0.0.99"

    other_started = asyncio.Event()
    other_release = asyncio.Event()
    cancel_started = asyncio.Event()
    cancel_block = asyncio.Event()

    async def fake_execute(
        *, execution_id: str, question: str, **kwargs: Any
    ) -> SimpleNamespace:
        if question == "hold":
            other_started.set()
            await other_release.wait()
            return _make_result("hold")
        if question == "fail":
            raise RuntimeError("orchestrator failure")
        if question == "timeout":
            raise TimeoutError("execution timed out")
        if question == "cancel":
            cancel_started.set()
            await cancel_block.wait()
            return _make_result("unreachable")
        return _make_result(question)

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)

    # Keep one active run on another IP to verify global counter is never double-decremented.
    hold_res = await _post_execution(other_ip, "hold")
    assert hold_res.status_code == 200
    await asyncio.wait_for(other_started.wait(), timeout=2.0)
    hold_task = exec_mod._run_tasks[hold_res.json()["id"]]
    assert rl._global_executions == 1

    # 1. Failure path
    fail_res = await _post_execution(ip, "fail")
    assert fail_res.status_code == 200
    fail_id = fail_res.json()["id"]
    fail_task = exec_mod._run_tasks.get(fail_id)
    if fail_task is not None:
        await fail_task
    assert rl._ip_executions.get(ip, 0) == 0
    assert rl._global_executions == 1

    # 2. Timeout path
    timeout_res = await _post_execution(ip, "timeout")
    assert timeout_res.status_code == 200
    timeout_id = timeout_res.json()["id"]
    timeout_task = exec_mod._run_tasks.get(timeout_id)
    if timeout_task is not None:
        await timeout_task
    assert rl._ip_executions.get(ip, 0) == 0
    assert rl._global_executions == 1

    # 3. Cancellation path
    cancel_res = await _post_execution(ip, "cancel")
    assert cancel_res.status_code == 200
    cancel_id = cancel_res.json()["id"]
    cancel_task = exec_mod._run_tasks[cancel_id]
    await asyncio.wait_for(cancel_started.wait(), timeout=2.0)

    async with AsyncClient(
        transport=ASGITransport(app=app, client=(ip, 50000)),
        base_url="http://test",
    ) as client:
        cancel_resp = await client.post(f"/api/executions/{cancel_id}/cancel")
    assert cancel_resp.status_code == 200
    assert cancel_resp.json() == {"id": cancel_id, "status": "cancelling"}

    await cancel_task
    assert rl._ip_executions.get(ip, 0) == 0
    assert rl._global_executions == 1

    # 4. Subsequent normal execution from the same IP still succeeds.
    ok_res = await _post_execution(ip, "after-errors")
    assert ok_res.status_code == 200
    ok_task = exec_mod._run_tasks.get(ok_res.json()["id"])
    if ok_task is not None:
        await ok_task
    assert rl._ip_executions.get(ip, 0) == 0
    assert rl._global_executions == 1

    # Finish held run on other_ip.
    other_release.set()
    await hold_task
    assert rl._global_executions == 0
    assert len(rl._ip_executions) == 0

    db = exec_env()
    try:
        statuses = {
            row.id: row.status
            for row in db.query(Execution)
            .filter(Execution.id.in_([fail_id, timeout_id, cancel_id]))
            .all()
        }
    finally:
        db.close()
    assert statuses == {
        fail_id: "failed",
        timeout_id: "failed",
        cancel_id: "cancelled",
    }


@pytest.mark.asyncio
async def test_task_creation_failure_releases_slot_once(
    exec_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """If create_task raises before starting the background task, the slot is released."""
    ip = "10.0.0.40"
    loop = asyncio.get_running_loop()
    original_create_task = loop.create_task

    def failing_create_task(
        coro: Coroutine[Any, Any, Any], *args: Any, **kwargs: Any
    ) -> asyncio.Task[Any]:
        if getattr(getattr(coro, "cr_code", None), "co_name", None) == "_run_execution":
            raise RuntimeError("task spawn failed")
        return original_create_task(coro, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(loop, "create_task", failing_create_task)
        with pytest.raises(RuntimeError, match="task spawn failed"):
            await _post_execution(ip, "spawn-fail")

    assert rl._global_executions == 0
    assert rl._ip_executions.get(ip, 0) == 0
    assert len(exec_mod._run_tasks) == 0


@pytest.mark.asyncio
async def test_post_task_creation_error_does_not_double_release(
    exec_env: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Once create_task succeeds, request serialization errors do not double-release."""
    ip = "10.0.0.50"
    other_ip = "10.0.0.51"

    other_started = asyncio.Event()
    other_release = asyncio.Event()
    target_started = asyncio.Event()
    target_release = asyncio.Event()

    async def fake_execute(
        *, execution_id: str, question: str, **kwargs: Any
    ) -> SimpleNamespace:
        if question == "hold":
            other_started.set()
            await other_release.wait()
        elif question == "post-create-err":
            target_started.set()
            await target_release.wait()
        return _make_result(question)

    monkeypatch.setattr(exec_mod._orchestrator, "execute", fake_execute)

    hold_res = await _post_execution(other_ip, "hold")
    assert hold_res.status_code == 200
    await asyncio.wait_for(other_started.wait(), timeout=2.0)
    hold_task = exec_mod._run_tasks[hold_res.json()["id"]]

    original_validate = exec_mod.ExecutionResponse.model_validate

    def broken_validate(
        obj: Any, *args: Any, **kwargs: Any
    ) -> exec_mod.ExecutionResponse:
        if getattr(obj, "question", None) == "post-create-err":
            raise RuntimeError("response serialization failed")
        return original_validate(obj, *args, **kwargs)

    monkeypatch.setattr(exec_mod.ExecutionResponse, "model_validate", broken_validate)

    with pytest.raises(RuntimeError, match="response serialization failed"):
        await _post_execution(ip, "post-create-err")

    await asyncio.wait_for(target_started.wait(), timeout=2.0)
    assert rl._global_executions == 2
    assert rl._ip_executions[ip] == 1
    assert rl._ip_executions[other_ip] == 1
    assert len(exec_mod._run_tasks) == 2

    target_tasks = [t for t in exec_mod._run_tasks.values() if t is not hold_task]
    assert len(target_tasks) == 1
    target_release.set()
    await target_tasks[0]

    assert rl._ip_executions.get(ip, 0) == 0
    assert rl._ip_executions[other_ip] == 1
    assert rl._global_executions == 1

    other_release.set()
    await hold_task
    assert rl._global_executions == 0
    assert len(rl._ip_executions) == 0


@pytest.mark.asyncio
async def test_execution_tracker_release_guards_underflow_and_double_release() -> None:
    """Releasing an unheld key or double-releasing never underflows or corrupts global count."""
    tracker = rl.execution_tracker
    await tracker.acquire("1.1.1.1")
    await tracker.acquire("2.2.2.2")
    assert rl._global_executions == 2
    assert rl._ip_executions["1.1.1.1"] == 1
    assert rl._ip_executions["2.2.2.2"] == 1

    # Double release on 1.1.1.1 and spurious release on 9.9.9.9 must not affect 2.2.2.2.
    await tracker.release("1.1.1.1")
    await tracker.release("1.1.1.1")
    await tracker.release("9.9.9.9")

    assert rl._ip_executions.get("1.1.1.1", 0) == 0
    assert rl._ip_executions["2.2.2.2"] == 1
    assert rl._global_executions == 1

    await tracker.release("2.2.2.2")
    assert rl._global_executions == 0
    assert len(rl._ip_executions) == 0
