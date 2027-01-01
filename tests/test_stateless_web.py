"""Stateless web tests (feat/stateless-web).

- Canary key + canary question never appear in logs or any file.
- Web mode creates no database file and performs no disk writes.
- Stateless run end to end (SSE, mock router, no DB).
- usage_snapshot changes the capacity plan.
- Cancel on disconnect cancels the background run.
"""

import asyncio
import json
import logging
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, Self

import pytest
from fastapi.testclient import TestClient

CANARY_KEY = "sk-CANARY-STATLESS-9f8e7d6c5b4a"
CANARY_SEARCH_KEY = "tvly-CANARY-STATLESS-6d3a1b"
CANARY_QUESTION = "Canary question ZULU-UNIQUE-42: why do hummingbirds hum?"


@pytest.fixture()
def web_mode(isolated_web_database):
    """Run stateless web checks with an isolated guard database path."""
    from src.core.config import settings

    yield settings


def _mock_filtered_router(monkeypatch):
    """Use mock providers while retaining the real request-context builder."""
    import src.api.request_context as context_mod
    from src.providers.mock_provider import MockProvider
    from tests.conftest import MockRouter

    def _fake_filtered_router(
        provider_keys: dict[str, str],
        allowed: set[str],
        pins: dict[str, str],
        *_: object,
    ) -> MockRouter:
        """Return offline providers with a deterministic synthetic quota snapshot."""
        router = MockRouter(
            [MockProvider(provider_name="mock-a"), MockProvider(provider_name="mock-b")]
        )
        router.quota_snapshot = lambda: [
            {
                "provider": "mock-a",
                "rpm_limit": 60,
                "rpd_remaining": 1000,
                "tpm_limit": 10000,
                "tpd_remaining": 100000,
            }
        ]
        return router

    monkeypatch.setattr(context_mod, "_filtered_router", _fake_filtered_router)

    async def _fake_verify(
        provider_keys: dict[str, str] | None, selected: list[str] | None, **_: object
    ) -> tuple[dict[str, str], list[str], list[str]]:
        return dict(provider_keys or {}), list(selected or []), []

    import src.api.run as run_mod
    import src.api.preflight as preflight_mod

    monkeypatch.setattr(run_mod, "verify_run_provider_keys", _fake_verify)
    monkeypatch.setattr(preflight_mod, "verify_run_provider_keys", _fake_verify)


def test_web_mode_creates_no_database_file(
    web_mode, isolated_web_database, tmp_path
) -> None:
    """Verify web-mode database setup remains a no-op."""
    from src.core.config import settings
    from src.database.base import init_db

    with pytest.raises(RuntimeError, match="stateless"):
        _ = settings.effective_database_url
    init_db()  # no-op, must not raise or write
    assert list(tmp_path.glob("*.db")) == []
    assert list(tmp_path.glob("assembly.db")) == []
    assert not isolated_web_database.exists()

    from src.main import app

    client = TestClient(app)
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["status"] == "healthy"
    assert list(tmp_path.glob("*.db")) == []


def test_catalog_returns_providers_models_families(
    web_mode, monkeypatch, tmp_path
) -> None:
    from src.main import app
    from tests.conftest import make_models_yaml

    path = make_models_yaml(
        tmp_path,
        {
            "groq": [
                {
                    "id": "openai/gpt-oss-20b",
                    "family": "gpt-oss",
                    "roles": ["solver", "critic", "planner"],
                }
            ],
            "openrouter": [
                {
                    "id": "google/gemma-4-26b-a4b-it:free",
                    "family": "gemma",
                    "roles": ["solver", "critic", "planner"],
                }
            ],
        },
    )
    monkeypatch.setattr("src.providers.config.default_catalog_path", lambda: path)
    client = TestClient(app)
    res = client.get("/api/catalog")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["providers"] != []
    assert body["families"] != []
    ids = [m["id"] for p in body["providers"] for m in p["models"]]
    assert any(ids)


def test_stateless_run_end_to_end_no_leak(
    web_mode, isolated_web_database, monkeypatch, caplog, tmp_path
) -> None:
    """Run SSE with the real request-context builder and exclude secret canaries."""
    from src.main import app

    _mock_filtered_router(monkeypatch)
    client = TestClient(app)
    with (
        caplog.at_level(logging.INFO, logger="assembly"),
        client.stream(
            "POST",
            "/api/run",
            json={
                "question": CANARY_QUESTION,
                "time_budget_minutes": 3,
                "provider_keys": {"groq": CANARY_KEY},
                "search_keys": {"tavily": CANARY_SEARCH_KEY},
                "model_selection": {"selected": [], "pins": {}},
                "usage_snapshot": [],
            },
        ) as res,
    ):
        assert res.status_code == 200, res.text
        events = []
        for line in res.iter_lines():
            if not line or line.startswith(":"):
                continue
            assert line.startswith("data: ")
            events.append(json.loads(line[len("data: ") :]))
    assert events, "expected SSE events"
    assert events[-1].get("event_type") == "run.finished"
    assert events[-1].get("status") in ("completed", "failed", "failed_partial")
    assert events[-1].get("usage") != []
    blob = json.dumps(events)
    assert CANARY_KEY not in blob
    assert CANARY_SEARCH_KEY not in blob
    assert CANARY_KEY not in caplog.text
    assert CANARY_SEARCH_KEY not in caplog.text
    assert CANARY_QUESTION not in caplog.text
    assert list(tmp_path.rglob("*.db")) == []
    assert not isolated_web_database.exists()


def test_canary_question_never_in_422(web_mode) -> None:
    from src.main import app

    client = TestClient(app)
    res = client.post(
        "/api/run",
        json={
            "question": "",
            "time_budget_minutes": 3,
            "provider_keys": {"groq": CANARY_KEY},
        },
    )
    assert res.status_code == 422
    assert CANARY_KEY not in res.text


def test_usage_snapshot_changes_plan() -> None:
    from src.orchestration.capacity import (
        KeyBudget,
        heuristic_suggestion,
        plan_capacity,
    )

    keys = [KeyBudget(provider="p", rpm_limit=30, rpd_remaining=10)]
    suggestion = heuristic_suggestion("Is React better than Vue for a large team?")
    base = plan_capacity(keys, 5, suggestion)
    snap = plan_capacity(
        keys,
        5,
        suggestion,
        usage_snapshot=[{"provider": "p", "model": "m", "count": 9, "tokens": 0}],
    )
    assert snap.affordable_calls is not None and base.affordable_calls is not None
    assert snap.affordable_calls < base.affordable_calls


def test_quota_snapshot_is_key_scoped_and_request_owned() -> None:
    from src.providers.quota import QuotaLimiter

    limiter = QuotaLimiter(config=None, session_factory=None)
    provider = next(iter(limiter._config.providers))
    model = limiter._config.providers[provider].models[0]
    fp_a, fp_b = "key-fingerprint-a", "key-fingerprint-b"
    token_a = limiter.set_usage_snapshot(
        [{"provider": provider, "model": model.id, "count": 7, "tokens": 100}],
        owner_key_ids={provider: fp_a},
    )
    assert limiter._today_counters(provider, fp_a, model.id) == (7, 100)
    assert limiter._today_counters(provider, fp_b, model.id) == (0, 0)

    token_b = limiter.set_usage_snapshot(
        [{"provider": provider, "model": model.id, "count": 2, "tokens": 25}],
        owner_key_ids={provider: fp_b},
    )
    assert limiter._today_counters(provider, fp_b, model.id) == (2, 25)
    limiter.reset_usage_snapshot(token_b)
    assert limiter._today_counters(provider, fp_a, model.id) == (7, 100)
    limiter.reset_usage_snapshot(token_a)
    assert limiter._today_counters(provider, fp_a, model.id) == (0, 0)


def test_quota_snapshot_extreme_counts_are_bounded() -> None:
    from src.providers.quota import QuotaLimiter

    limiter = QuotaLimiter(config=None, session_factory=None)
    provider = next(iter(limiter._config.providers))
    model = limiter._config.providers[provider].models[0]
    fp = "bounded-fingerprint"
    token = limiter.set_usage_snapshot(
        [{"provider": provider, "model": model.id, "count": 10**30, "tokens": 10**40}],
        owner_key_ids={provider: fp},
    )
    calls, tokens = limiter._today_counters(provider, fp, model.id)
    assert calls <= (model.limits.rpd if isinstance(model.limits.rpd, int) else 100_000)
    assert tokens <= (
        model.limits.tpd if isinstance(model.limits.tpd, int) else 100_000_000
    )
    limiter.reset_usage_snapshot(token)


def test_cancel_on_disconnect(web_mode, monkeypatch) -> None:
    """Disconnect path: cancelling the run task settles it as cancelled."""
    import src.api.run as run_mod

    async def _scenario() -> str:
        entry = run_mod._RunEntry(run_id="run-test", created_at=run_mod._now())

        async def _work() -> None:
            """Simulate a cancellable run task and publish its terminal event."""
            try:
                await asyncio.sleep(30.0)
            except asyncio.CancelledError:
                await entry.queue.put(
                    {
                        "event_type": "run.finished",
                        "run_id": "run-test",
                        "status": "cancelled",
                    }
                )
                raise
            finally:
                entry.done = True
                await entry.queue.put(None)

        entry.task = asyncio.create_task(_work())
        await asyncio.sleep(0.05)
        assert not entry.task.done()
        # Simulate the cleanup path used by the SSE generator.
        run_mod._cancel_unfinished_run(entry)
        try:
            await entry.task
        except asyncio.CancelledError:
            pass
        assert entry.done
        first = await asyncio.wait_for(entry.queue.get(), timeout=5.0)
        assert first["status"] == "cancelled"
        return first["status"]

    assert asyncio.run(_scenario()) == "cancelled"


def test_completed_run_is_not_cancelled_during_sse_cleanup(web_mode) -> None:
    """The generator cleanup must not cancel a task that has already completed."""
    import src.api.run as run_mod

    async def _scenario() -> None:
        entry = run_mod._RunEntry(run_id="run-complete", created_at=run_mod._now())

        async def _work() -> str:
            return "completed"

        entry.task = asyncio.create_task(_work())
        assert await entry.task == "completed"
        entry.done = True

        run_mod._cancel_unfinished_run(entry)

        assert entry.task.done()
        assert not entry.task.cancelled()

    asyncio.run(_scenario())


def test_invalid_failures_do_not_consume_run_budget(web_mode) -> None:
    """Validation failures hit the loose invalid budget, never run starts."""
    from src.core.rate_limit import _rate_limit_history
    from src.main import app

    client = TestClient(app)
    for _ in range(3):
        res = client.post(
            "/api/run",
            json={"question": "", "time_budget_minutes": 3},
        )
        assert res.status_code == 422
    invalid_keys = [k for k in _rate_limit_history if k[1] == "invalid"]
    assert invalid_keys, "invalid attempts must be counted"
    run_keys = [k for k in _rate_limit_history if k[1] == "run"]
    assert run_keys == [], "rejected requests must not spend the run budget"


def test_per_ip_concurrency_cap(web_mode, monkeypatch) -> None:
    """One IP holding MAX_RUNS_PER_IP slots gets 429; freed slots run."""
    import src.api.run as run_mod
    from src.core.rate_limit import MAX_RUNS_PER_IP
    from src.main import app

    _mock_filtered_router(monkeypatch)
    peer = "testclient"
    held = []
    try:
        for i in range(MAX_RUNS_PER_IP):
            entry = run_mod._RunEntry(
                run_id=f"run-held-{i}", created_at=run_mod._now(), ip=peer
            )
            run_mod._runs[entry.run_id] = entry
            held.append(entry.run_id)
        client = TestClient(app)
        res = client.post(
            "/api/run",
            json={
                "question": "Canary question concurrency: why do hummingbirds hum?",
                "time_budget_minutes": 3,
                "provider_keys": {"groq": CANARY_KEY},
                "model_selection": {"selected": [], "pins": {}},
                "usage_snapshot": [],
            },
        )
        assert res.status_code == 429
        assert "Concurrent execution limit" in res.json()["detail"]
    finally:
        for rid in held:
            run_mod._runs.pop(rid, None)

    client = TestClient(app)
    with client.stream(
        "POST",
        "/api/run",
        json={
            "question": CANARY_QUESTION,
            "time_budget_minutes": 3,
            "provider_keys": {"groq": CANARY_KEY},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
        },
    ) as res:
        assert res.status_code == 200, res.text
        blob_lines = []
        for line in res.iter_lines():
            blob_lines.append(line)
            if line.startswith("data: ") and '"run.finished"' in line:
                break
    assert CANARY_KEY not in "\n".join(blob_lines)


def test_cancelling_run_still_counts_toward_concurrency_limit(
    web_mode, monkeypatch
) -> None:
    """A run still closing providers must hold its concurrency slot."""
    import src.api.run as run_mod
    from src.core.config import settings
    from src.main import app

    _mock_filtered_router(monkeypatch)
    monkeypatch.setattr(settings, "max_concurrent_runs", 1)
    entry = run_mod._RunEntry(
        run_id="run-cancelling-slot",
        created_at=run_mod._now(),
        ip="10.0.0.9",
        cancelling=True,
    )
    run_mod._runs[entry.run_id] = entry
    try:
        res = TestClient(app).post(
            "/api/run",
            json={
                "question": "Canary question concurrency: why do hummingbirds hum?",
                "time_budget_minutes": 3,
                "provider_keys": {"groq": CANARY_KEY},
                "model_selection": {"selected": [], "pins": {}},
                "usage_snapshot": [],
            },
        )
        assert res.status_code == 429
        assert "Server busy" in res.json()["detail"]
    finally:
        run_mod._runs.pop(entry.run_id, None)


@pytest.mark.asyncio()
async def test_failed_web_run_wipes_request_keys_and_quota_snapshot(
    monkeypatch, caplog
):
    """Request secrets and client quota snapshots are cleared on every terminal path.

    The orchestrator stub deliberately raises an exception containing the
    fake key. Only safe failure diagnostics may reach logs/SSE, and both the
    request-key store and shared limiter snapshot must be empty afterwards.
    """
    import src.api.run as run_mod
    import src.orchestration.orchestrator as orch_mod
    from src.providers.quota import get_limiter

    fake_key = "TEST-ONLY-WEB-KEY-CLEANUP-CANARY"
    fake_search_key = "TEST-ONLY-TAVILY-KEY-CLEANUP-CANARY"
    search_keys = {"tavily": fake_search_key}
    entry = run_mod._RunEntry(run_id="run-cleanup-canary", created_at=run_mod._now())
    limiter = get_limiter()
    token = limiter.set_usage_snapshot(
        [{"provider": "groq", "model": "m", "count": 2, "tokens": 100}],
        owner_key_ids={"groq": "cleanup-fingerprint"},
    )

    class StubOrch:
        def __init__(self):
            self.router = None

        async def execute(self, **kwargs):
            """Capture transient request keys, then simulate a provider failure."""
            # Record exactly what the handler passed to the run, then fail
            # with a secret-shaped payload to test safe diagnostic behavior.
            assert kwargs["provider_keys"] == {"groq": fake_key}
            raise RuntimeError(f"upstream error unexpectedly included {fake_key}")

    monkeypatch.setattr(orch_mod, "Orchestrator", StubOrch)
    with caplog.at_level(logging.INFO, logger="assembly"):
        await run_mod._execute_run(
            "run-cleanup-canary",
            "synthetic cleanup test question",
            3,
            {"groq": fake_key},
            set(),
            {},
            [{"provider": "groq", "model": "m", "count": 2, "tokens": 100}],
            entry,
            search_keys=search_keys,
            router_override=object(),
        )

    events = []
    while True:
        item = await entry.queue.get()
        if item is None:
            break
        events.append(item)

    rendered = json.dumps(events)
    assert entry.done is True
    assert len([e for e in events if e.get("event_type") == "run.finished"]) == 1
    finished = next(e for e in events if e.get("event_type") == "run.finished")
    assert finished["status"] == "failed"
    assert finished["error_code"] == "runtime_error"
    assert fake_key not in rendered
    assert fake_search_key not in rendered
    assert fake_key not in caplog.text
    assert fake_search_key not in caplog.text
    assert "upstream error unexpectedly included" not in caplog.text
    assert search_keys == {}
    # The run cleans up only its nested snapshot; this caller resets its own.
    limiter.reset_usage_snapshot(token)
    assert limiter._snapshot.get() == {}


def test_run_rejects_unsupported_attachment_without_echoing_content(
    web_mode, monkeypatch
):
    """Unsupported attachments are rejected before any run or provider call."""
    from src.main import app

    client = TestClient(app)
    secret_marker = "ATTACHMENT-MUST-NOT-ECHO-UNSUPPORTED-BINARY"
    res = client.post(
        "/api/run",
        json={
            "question": "Summarize this",
            "time_budget_minutes": 3,
            "provider_keys": {"groq": CANARY_KEY},
            "attachments": [
                {
                    "filename": "../../bad.exe",
                    "media_type": "application/octet-stream",
                    "content": secret_marker,
                }
            ],
        },
    )
    assert res.status_code == 422
    assert "unsupported file type" in res.json()["detail"].lower()
    assert secret_marker not in res.text
    assert CANARY_KEY not in res.text


def test_run_rejects_oversized_attachment_before_creating_run(web_mode):
    import src.api.run as run_mod
    from src.main import app
    from src.research.attachments import MAX_FILE_BYTES

    run_count = len(run_mod._runs)
    res = TestClient(app).post(
        "/api/run",
        json={
            "question": "Analyze file",
            "time_budget_minutes": 3,
            "attachments": [
                {
                    "filename": "big.txt",
                    "media_type": "text/plain",
                    "content": "x" * (MAX_FILE_BYTES + 1),
                }
            ],
        },
    )
    assert res.status_code == 422
    assert "per-file limit" in res.json()["detail"].lower()
    assert len(run_mod._runs) == run_count


def test_run_rejects_combined_over_50_mib_before_creating_run(web_mode):
    import src.api.run as run_mod
    from src.main import app

    run_count = len(run_mod._runs)
    nine_mib = "x" * (9 * 1024 * 1024)
    attachments = [
        {"filename": f"chunk-{i}.txt", "media_type": "text/plain", "content": nine_mib}
        for i in range(6)
    ]
    res = TestClient(app).post(
        "/api/run",
        json={
            "question": "Analyze combined attachments",
            "time_budget_minutes": 3,
            "attachments": attachments,
        },
    )
    assert res.status_code == 422
    assert "combined limit" in res.json()["detail"].lower()
    assert len(run_mod._runs) == run_count


def test_run_accepts_empty_and_more_than_five_attachments_within_50_mib(
    web_mode, monkeypatch
):
    import src.orchestration.orchestrator as orch_mod
    from src.main import app
    from src.orchestration.orchestrator import ExecutionResult

    captured = {}

    class StubOrch:
        def __init__(self):
            self.router = None

        async def execute(self, **kwargs):
            captured["attachment_context"] = kwargs["attachment_context"]
            return ExecutionResult(
                answer="Mock answer.",
                sources=[],
                consensus_score=0.8,
                problem_type="general",
                complexity="simple",
                agent_count=1,
                debate_rounds=0,
                total_tokens=0,
                status="completed",
            )

    _mock_filtered_router(monkeypatch)
    monkeypatch.setattr(orch_mod, "Orchestrator", StubOrch)
    attachments = [
        {"filename": "empty.txt", "media_type": "text/plain", "content": ""},
        *[
            {
                "filename": f"batch-{i}.txt",
                "media_type": "text/plain",
                "content": "a" * (8 * 1024 * 1024) if i < 6 else "small tail",
            }
            for i in range(6)
        ],
    ]
    with TestClient(app).stream(
        "POST",
        "/api/run",
        json={
            "question": "Analyze seven files under 50 MiB",
            "time_budget_minutes": 3,
            "provider_keys": {"groq": CANARY_KEY},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
            "attachments": attachments,
        },
    ) as res:
        assert res.status_code == 200, res.text
        for line in res.iter_lines():
            if line.startswith("data: ") and '"run.finished"' in line:
                break

    assert "empty.txt" in captured["attachment_context"]
    assert "batch-0.txt" in captured["attachment_context"]


def test_run_rejects_excessive_request_body_over_max_run_body_bytes(
    web_mode: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from src.api.run import _runs
    from src.core.config import settings
    from src.main import app

    monkeypatch.setattr(settings, "max_run_body_bytes", 128)
    monkeypatch.setattr(settings, "max_body_bytes", 64)
    client = TestClient(app)

    # 1. Declared Content-Length exceeding the route limit is rejected with 413.
    res_declared = client.post(
        "/api/run",
        content=b"x" * 200,
        headers={"content-type": "application/json", "content-length": "200"},
    )
    assert res_declared.status_code == 413
    assert res_declared.json() == {"detail": "Request body too large."}
    assert len(_runs) == 0

    # 2. Streamed request body without Content-Length exceeding the limit returns 413.
    def stream_oversized_chunks() -> Iterator[bytes]:
        for _ in range(4):
            yield b"x" * 50

    res_streamed = client.post(
        "/api/run",
        content=stream_oversized_chunks(),
        headers={"content-type": "application/json"},
    )
    assert res_streamed.status_code == 413
    assert res_streamed.json() == {"detail": "Request body too large."}
    assert len(_runs) == 0

    # 3. Streamed request body with understated Content-Length returns 413.
    res_understated = client.post(
        "/api/run",
        content=stream_oversized_chunks(),
        headers={"content-type": "application/json", "content-length": "50"},
    )
    assert res_understated.status_code == 413
    assert res_understated.json() == {"detail": "Request body too large."}
    assert len(_runs) == 0


def test_attachment_content_reaches_orchestrator_but_not_sse_or_logs(
    web_mode: Any, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The uploaded text becomes prompt context, not response/log metadata."""
    import src.orchestration.orchestrator as orch_mod
    from src.main import app
    from src.orchestration.orchestrator import ExecutionResult

    source_marker = "ATTACHMENT-CONTENT-CANARY-7F3C"
    captured: dict[str, Any] = {}

    class StubOrch:
        router: Any

        def __init__(self) -> None:
            self.router = None

        async def execute(self, **kwargs: Any) -> ExecutionResult:
            captured["question"] = kwargs["question"]
            captured["attachment_context"] = kwargs["attachment_context"]
            return ExecutionResult(
                answer="Mock answer.",
                sources=[],
                consensus_score=0.8,
                problem_type="general",
                complexity="simple",
                agent_count=1,
                debate_rounds=0,
                total_tokens=0,
                status="completed",
            )

    _mock_filtered_router(monkeypatch)
    monkeypatch.setattr(orch_mod, "Orchestrator", StubOrch)
    client = TestClient(app)
    with (
        caplog.at_level(logging.INFO, logger="assembly"),
        client.stream(
            "POST",
            "/api/run",
            json={
                "question": "Summarize the attached component",
                "time_budget_minutes": 3,
                "provider_keys": {"groq": CANARY_KEY},
                "model_selection": {"selected": [], "pins": {}},
                "usage_snapshot": [],
                "attachments": [
                    {
                        "filename": "component.tsx",
                        "media_type": "text/plain",
                        "content": f"<div>hello</div>\\n{source_marker}",
                    }
                ],
            },
        ) as res,
    ):
        assert res.status_code == 200, res.text
        lines = []
        for line in res.iter_lines():
            lines.append(line)
            if line.startswith("data: ") and '"run.finished"' in line:
                break

    assert source_marker in captured["attachment_context"]
    assert "component.tsx" in captured["attachment_context"]
    assert captured["question"] == "Summarize the attached component"
    assert source_marker not in "\\n".join(lines)
    assert source_marker not in caplog.text
    assert CANARY_KEY not in "\\n".join(lines)
    assert CANARY_KEY not in caplog.text


def test_run_reports_attachment_truncation_and_bounds_pre_validation_cost(
    web_mode: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SSE run.started reports truncation, and invalid attachments don't spend run quota."""
    import src.orchestration.orchestrator as orch_mod
    from src.core.config import settings
    from src.core.rate_limit import _rate_limit_history
    from src.main import app
    from src.orchestration.orchestrator import ExecutionResult
    from src.research.attachments import MAX_ATTACHMENT_CONTEXT_CHARS

    _rate_limit_history.clear()

    class StubOrch:
        def __init__(self) -> None:
            self.router = None

        async def execute(self, **kwargs: object) -> ExecutionResult:
            return ExecutionResult(
                answer="Mock answer.",
                sources=[],
                consensus_score=0.8,
                problem_type="general",
                complexity="simple",
                agent_count=1,
                debate_rounds=0,
                total_tokens=0,
                status="completed",
            )

    _mock_filtered_router(monkeypatch)
    monkeypatch.setattr(orch_mod, "Orchestrator", StubOrch)
    client = TestClient(app)

    # Rejected attachments must count against invalid/pre-validation limits, not run quota.
    monkeypatch.setattr(settings, "rate_limit_invalid_per_min_per_ip", 2)
    monkeypatch.setattr(settings, "rate_limit_run_per_min_per_ip", 5)
    bad_payload = {
        "question": "Check attachment",
        "time_budget_minutes": 3,
        "provider_keys": {"groq": CANARY_KEY},
        "model_selection": {"selected": [], "pins": {}},
        "usage_snapshot": [],
        "attachments": [
            {"filename": "bad.exe", "media_type": "text/plain", "content": "x"}
        ],
    }
    first = client.post("/api/run", json=bad_payload)
    assert first.status_code == 422
    second = client.post("/api/run", json=bad_payload)
    assert second.status_code == 422
    # Third request hits pre-validation 429 before parse/validation, while run budget stays empty.
    third = client.post("/api/run", json=bad_payload)
    assert third.status_code == 429
    assert not any(action == "run" for _, action in _rate_limit_history)

    # Clear pre-validation & invalid counters; verify run budget was untouched (still 0 used)
    # and run.started signals attachment_truncated when content exceeds 24k chars.
    _rate_limit_history.clear()
    with client.stream(
        "POST",
        "/api/run",
        json={
            "question": "Check truncation reporting",
            "time_budget_minutes": 3,
            "provider_keys": {"groq": CANARY_KEY},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
            "attachments": [
                {
                    "filename": "long.txt",
                    "media_type": "text/plain",
                    "content": "a" * (MAX_ATTACHMENT_CONTEXT_CHARS + 500),
                }
            ],
        },
    ) as res:
        assert res.status_code == 200, res.text
        started_line = next(
            line
            for line in res.iter_lines()
            if line.startswith("data: ") and '"run.started"' in line
        )
    started_event = json.loads(started_line.removeprefix("data: "))
    assert started_event["attachment_truncated"] is True
    assert started_event["attachment_included_count"] == 1


async def test_attachment_validation_gate_bounds_concurrency_and_waiters() -> None:
    """AttachmentValidationGate limits concurrent executions and rejects excess waiters."""
    from src.api.run import AttachmentValidationGate, AttachmentValidationQueueFull

    gate = AttachmentValidationGate(max_concurrent=2, max_waiters=2)
    started_active: list[int] = []
    started_waiters: list[int] = []
    release_active = asyncio.Event()

    async def active_task(idx: int) -> None:
        async with gate:
            started_active.append(idx)
            await release_active.wait()

    async def waiter_task(idx: int) -> None:
        started_waiters.append(idx)
        async with gate:
            pass

    # Launch 2 active tasks that acquire the 2 semaphore slots
    t1 = asyncio.create_task(active_task(1))
    t2 = asyncio.create_task(active_task(2))
    await asyncio.sleep(0.01)
    assert len(started_active) == 2
    assert gate.waiters == 0

    # Launch 2 waiter tasks that wait for slots (reaching max_waiters=2)
    t3 = asyncio.create_task(waiter_task(3))
    t4 = asyncio.create_task(waiter_task(4))
    await asyncio.sleep(0.01)
    assert gate.waiters == 2

    # A 5th task must fail immediately with AttachmentValidationQueueFull
    with pytest.raises(AttachmentValidationQueueFull):
        async with gate:
            pass

    # Release active tasks so waiters can proceed
    release_active.set()
    await asyncio.gather(t1, t2, t3, t4)
    assert gate.waiters == 0


def test_run_rejects_with_503_when_attachment_validation_queue_full(
    web_mode: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the attachment validation queue is full, /api/run returns 503 with Retry-After."""
    import src.api.run as run_mod
    from src.api.run import AttachmentValidationQueueFull
    from src.core.rate_limit import _rate_limit_history
    from src.main import app

    _mock_filtered_router(monkeypatch)

    class FullGate:
        async def __aenter__(self) -> None:
            raise AttachmentValidationQueueFull()

        async def __aexit__(self, *args: object) -> None:
            pass

    monkeypatch.setattr(run_mod, "_ATTACHMENT_VALIDATION_GATE", FullGate())
    _rate_limit_history.clear()

    client = TestClient(app)
    resp = client.post(
        "/api/run",
        json={
            "question": "Test waiter threshold",
            "time_budget_minutes": 3,
            "provider_keys": {"groq": CANARY_KEY},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
            "attachments": [
                {
                    "filename": "test.txt",
                    "media_type": "text/plain",
                    "content": "valid content",
                }
            ],
        },
    )

    assert resp.status_code == 503
    assert resp.headers.get("Retry-After") == "5"
    assert "Server is busy" in resp.json()["detail"]
    # Rejection at the gate must not consume run rate limit quota
    assert not any(action == "run" for _, action in _rate_limit_history)


def test_execution_websocket_is_disabled_in_web_mode(
    web_mode: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hosted mode rejects the local-only socket before auth or DB access."""
    from src.main import app
    from starlette.websockets import WebSocketDisconnect

    monkeypatch.setattr(
        "src.api.executions.SessionLocal",
        lambda: pytest.fail("DB must not be queried"),
    )
    client = TestClient(app)
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/api/executions/ws/unknown-execution"):
            pass
    assert exc_info.value.code == 4004


def test_execution_websocket_is_disabled_for_non_development_dev_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A dev-mode configuration outside development cannot expose local history."""
    from src.core.config import settings
    from src.main import app

    monkeypatch.setattr(settings, "app_mode", "dev")
    monkeypatch.setattr(settings, "app_env", "staging")
    monkeypatch.setattr(
        "src.api.executions.SessionLocal",
        lambda: pytest.fail("DB must not be queried"),
    )
    from starlette.websockets import WebSocketDisconnect

    client = TestClient(app)
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/api/executions/ws/unknown-execution"):
            pass
    assert exc_info.value.code == 4004


@pytest.mark.parametrize("origin", [None, "https://untrusted.example"])
def test_execution_websocket_rejects_dev_clients_without_an_allowed_origin(
    origin: str | None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dev-mode sockets require an explicit, non-wildcard frontend origin."""
    from src.core.config import settings
    from src.main import app
    from starlette.websockets import WebSocketDisconnect

    monkeypatch.setattr(settings, "app_mode", "dev")
    monkeypatch.setattr(settings, "app_env", "development")
    monkeypatch.setattr(settings, "frontend_url", "")
    monkeypatch.setattr(settings, "cors_allow_list", "")
    monkeypatch.setattr(
        "src.api.executions.SessionLocal",
        lambda: pytest.fail("DB must not be queried for an untrusted dev origin"),
    )
    client = TestClient(app)
    headers = {"origin": origin} if origin else {}
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(
            "/api/executions/ws/unknown-execution",
            headers=headers,
        ):
            pass
    assert exc_info.value.code == 1008


@pytest.mark.parametrize("legacy_message", ["hello", '{"type":"hello"}'])
def test_execution_websocket_rejects_legacy_hello_before_desktop_lookup(
    legacy_message: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A legacy hello frame is never accepted as desktop authentication."""
    from src.core.config import settings
    from src.main import app
    from starlette.websockets import WebSocketDisconnect

    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(settings, "desktop_token", "test-desktop-token")
    monkeypatch.setattr(
        "src.api.executions.SessionLocal",
        lambda: pytest.fail("DB must not be queried before desktop auth"),
    )
    client = TestClient(app)
    with client.websocket_connect(
        "/api/executions/ws/unknown-execution",
        headers={"origin": "tauri://localhost"},
    ) as websocket:
        websocket.send_text(legacy_message)
        with pytest.raises(WebSocketDisconnect) as exc_info:
            websocket.receive_text()
    assert exc_info.value.code == 4001


def test_execution_websocket_rejects_missing_and_invalid_desktop_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Desktop sockets reject absent or incorrect first-message credentials."""
    from src.core.config import settings
    from src.main import app

    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(settings, "desktop_token", "test-desktop-token")
    monkeypatch.setattr(
        "src.api.executions.SessionLocal",
        lambda: pytest.fail("DB must not be queried before token validation"),
    )
    client = TestClient(app)

    from starlette.websockets import WebSocketDisconnect

    with client.websocket_connect("/api/executions/ws/unknown-execution") as websocket:
        websocket.send_text(json.dumps({"type": "auth"}))
        with pytest.raises(WebSocketDisconnect):
            websocket.receive_text()

    with client.websocket_connect("/api/executions/ws/unknown-execution") as websocket:
        websocket.send_text(json.dumps({"type": "auth", "token": "wrong-token"}))
        with pytest.raises(WebSocketDisconnect):
            websocket.receive_text()


def test_execution_websocket_rejects_unknown_execution_after_valid_auth(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An authenticated desktop client receives no content for an unknown ID."""
    from src.core.config import settings
    from src.main import app

    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(settings, "desktop_token", "test-desktop-token")
    monkeypatch.setattr(
        "src.api.executions.SessionLocal",
        lambda: _UnknownExecutionSession(),
    )
    from starlette.websockets import WebSocketDisconnect

    client = TestClient(app)
    with client.websocket_connect("/api/executions/ws/unknown-execution") as websocket:
        websocket.send_text(json.dumps({"type": "auth", "token": "test-desktop-token"}))
        with pytest.raises(WebSocketDisconnect) as exc_info:
            websocket.receive_text()
    assert exc_info.value.code == 4004


class _UnknownExecutionQuery:
    def filter(self, *_args: object, **_kwargs: object) -> Self:
        return self

    def first(self) -> None:
        return None


class _UnknownExecutionSession:
    def query(self, *_args: object, **_kwargs: object) -> _UnknownExecutionQuery:
        return _UnknownExecutionQuery()

    def close(self) -> None:
        pass


@pytest.mark.parametrize("app_mode", ["desktop", "dev"])
def test_execution_websocket_streams_progress_for_local_clients(
    app_mode: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Desktop token auth and the allowlisted local dev browser both stream progress."""
    from src.core.config import settings
    from src.main import app

    monkeypatch.setattr(settings, "app_mode", app_mode)
    monkeypatch.setattr(settings, "app_env", "development")
    monkeypatch.setattr(settings, "desktop_token", "test-desktop-token")
    monkeypatch.setattr(settings, "frontend_url", "")
    monkeypatch.setattr(settings, "cors_allow_list", "")

    class FoundExecutionQuery:
        def filter(self, *_args: object, **_kwargs: object) -> Self:
            return self

        def first(self) -> object:
            return object()

    class FoundExecutionSession:
        def query(self, *_args: object, **_kwargs: object) -> FoundExecutionQuery:
            return FoundExecutionQuery()

        def close(self) -> None:
            pass

    @dataclass(frozen=True)
    class ReplayEventRow:
        seq: int

    replayed_event: dict[str, Any] = {
        "seq": 1,
        "event_type": "execution.progress",
        "message": "safe progress",
    }
    replay_row = ReplayEventRow(seq=1)
    monkeypatch.setattr("src.api.executions.SessionLocal", FoundExecutionSession)
    monkeypatch.setattr(
        "src.api.executions.fetch_events",
        lambda *_args, **_kwargs: [replay_row],
    )
    monkeypatch.setattr(
        "src.api.executions.event_to_wire",
        lambda _row: replayed_event,
    )

    client = TestClient(app)
    headers = (
        {"origin": "tauri://localhost"}
        if app_mode == "desktop"
        else {"origin": "http://localhost:3000"}
    )
    with client.websocket_connect(
        "/api/executions/ws/existing-execution",
        headers=headers,
    ) as websocket:
        if app_mode == "desktop":
            websocket.send_text(
                json.dumps({"type": "auth", "token": "test-desktop-token"})
            )
        # Development browser clients connect without the backend-only token.
        assert json.loads(websocket.receive_text()) == replayed_event
        websocket.send_text("ping")
        assert websocket.receive_text() == "pong"
        if app_mode == "dev":
            websocket.send_text(json.dumps({"type": "hello"}))
            from starlette.websockets import WebSocketDisconnect

            with pytest.raises(WebSocketDisconnect) as exc_info:
                websocket.receive_text()
            assert exc_info.value.code == 4001
