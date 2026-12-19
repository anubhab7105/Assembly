"""Offline regression tests for the single-worker backend topology (Issue #191)."""

from __future__ import annotations

import asyncio
import importlib.util
from collections.abc import Generator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import yaml

from src.core.config import settings
from src.core.worker_topology import (
    SUPPORTED_WORKERS,
    _uvicorn_configured_workers,
    install_uvicorn_topology_guard,
    validate_single_worker_topology,
    validate_single_worker_topology_on_import,
)

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def _clear_run_registry() -> Generator[None, None, None]:
    import src.api.run as run_mod

    run_mod._runs.clear()
    run_mod._abandoned_run_tasks.clear()
    yield
    run_mod._runs.clear()
    run_mod._abandoned_run_tasks.clear()


def _load_gunicorn_config() -> Any:
    spec = importlib.util.spec_from_file_location(
        "assembly_gunicorn_config", ROOT / "gunicorn.conf.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_supported_topology_is_one_worker() -> None:
    assert SUPPORTED_WORKERS == 1


@pytest.mark.parametrize(
    ("environ", "argv"),
    [
        ({}, []),
        ({}, ["--workers", "1"]),
        ({}, ["--workers=1"]),
        ({}, ["-w", "1"]),
        ({"WEB_CONCURRENCY": "1"}, []),
        ({"GUNICORN_WORKERS": "1"}, []),
        ({"UVICORN_WORKERS": "1"}, []),
        ({"GUNICORN_CMD_ARGS": "--bind 0.0.0.0:8000 --workers 1"}, []),
    ],
)
def test_single_worker_configuration_is_accepted(
    environ: dict[str, str], argv: list[str]
) -> None:
    validate_single_worker_topology(environ=environ, argv=argv)


@pytest.mark.parametrize(
    ("environ", "argv"),
    [
        ({"WEB_CONCURRENCY": "2"}, []),
        ({"GUNICORN_WORKERS": "2"}, []),
        ({"UVICORN_WORKERS": "2"}, []),
        ({}, ["--workers", "2"]),
        ({}, ["--workers=2"]),
        ({}, ["-w", "2"]),
        ({}, ["-w2"]),
        ({"GUNICORN_CMD_ARGS": "--workers 2"}, []),
    ],
)
def test_multi_worker_configuration_is_rejected(
    environ: dict[str, str], argv: list[str]
) -> None:
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        validate_single_worker_topology(environ=environ, argv=argv)


@pytest.mark.parametrize(
    ("environ", "argv", "match"),
    [
        ({"WEB_CONCURRENCY": "0"}, [], "Invalid worker count"),
        ({"GUNICORN_WORKERS": "two"}, [], "Invalid worker count"),
        ({}, ["--workers"], "Missing worker count"),
        ({"GUNICORN_CMD_ARGS": "--workers '2"}, [], "Invalid GUNICORN_CMD_ARGS"),
    ],
)
def test_invalid_worker_configuration_fails_closed(
    environ: dict[str, str], argv: list[str], match: str
) -> None:
    with pytest.raises(RuntimeError, match=match):
        validate_single_worker_topology(environ=environ, argv=argv)


def test_uvicorn_python_api_worker_count_is_accepted() -> None:
    validate_single_worker_topology(environ={}, argv=[], uvicorn_workers=1)


def test_uvicorn_python_api_multi_worker_is_rejected() -> None:
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        validate_single_worker_topology(environ={}, argv=[], uvicorn_workers=2)


def test_uvicorn_python_api_resolved_worker_count_is_detected() -> None:
    from uvicorn.config import Config

    class _UvicornHolder:
        def __init__(self) -> None:
            self.config = Config(app=None, workers=2)

        def read_workers(self) -> int | None:
            return _uvicorn_configured_workers()

    assert _UvicornHolder().read_workers() == 2


def test_uvicorn_spawned_worker_config_is_detected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import multiprocessing

    from uvicorn.config import Config

    config = Config(app=None, workers=2)
    monkeypatch.setattr(
        multiprocessing,
        "current_process",
        lambda: SimpleNamespace(_kwargs={"config": config}),
    )

    assert _uvicorn_configured_workers() == 2
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        validate_single_worker_topology(environ={}, argv=[])


def test_uvicorn_spawned_single_worker_config_is_accepted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import multiprocessing

    from uvicorn.config import Config

    config = Config(app=None, workers=1)
    monkeypatch.setattr(
        multiprocessing,
        "current_process",
        lambda: SimpleNamespace(_kwargs={"config": config}),
    )

    validate_single_worker_topology(environ={}, argv=[])


def test_uvicorn_config_load_rejects_multi_worker_before_serving() -> None:
    from uvicorn.config import Config

    install_uvicorn_topology_guard()
    config = Config(app="src.main:app", workers=2, lifespan="off")

    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        config.load()


def test_spawned_import_time_topology_rejection_uses_startup_failure_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import src.core.worker_topology as worker_topology
    from uvicorn.config import STARTUP_FAILURE, Config

    config = Config(app="src.main:app", workers=2, lifespan="off")
    monkeypatch.setattr(worker_topology, "_spawned_process_config", lambda: config)

    with pytest.raises(SystemExit) as exc_info:
        validate_single_worker_topology_on_import()

    assert exc_info.value.code == STARTUP_FAILURE


def test_non_spawned_import_time_topology_rejection_still_raises_runtime_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import src.core.worker_topology as worker_topology
    from uvicorn.config import Config

    config = Config(app="src.main:app", workers=2, lifespan="off")
    monkeypatch.setattr(worker_topology, "_uvicorn_configured_workers", lambda: 2)
    monkeypatch.setattr(worker_topology, "_spawned_process_config", lambda: None)

    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        validate_single_worker_topology_on_import()

    assert config.workers == 2


def test_uvicorn_config_load_still_loads_single_worker_app() -> None:
    from uvicorn.config import Config

    install_uvicorn_topology_guard()
    config = Config(app=object(), workers=1, lifespan="off")

    config.load()

    assert config.loaded


def test_uvicorn_spawned_config_load_fails_startup_even_without_lifespan(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import src.core.worker_topology as worker_topology
    from uvicorn.config import STARTUP_FAILURE, Config

    install_uvicorn_topology_guard()
    config = Config(app="src.main:app", workers=2, lifespan="off")
    monkeypatch.setattr(worker_topology, "_spawned_process_config", lambda: config)

    with pytest.raises(SystemExit) as exc_info:
        config.load()

    assert exc_info.value.code == STARTUP_FAILURE


def test_render_procfile_and_dockerfile_start_one_worker() -> None:
    render = yaml.safe_load((ROOT / "render.yaml").read_text(encoding="utf-8"))
    start_command = render["services"][0]["startCommand"]
    procfile = (ROOT / "Procfile").read_text(encoding="utf-8").strip()
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")

    assert start_command == "gunicorn -c gunicorn.conf.py src.main:app"
    assert procfile == "web: gunicorn -c gunicorn.conf.py src.main:app"
    assert "gunicorn.conf.py" in procfile
    assert "--workers" not in start_command
    assert "--workers" not in procfile
    assert '"--workers", "1"' in dockerfile
    assert '"--workers", "2"' not in dockerfile


def test_gunicorn_config_enforces_one_worker() -> None:
    config = _load_gunicorn_config()

    assert config.workers == 1
    assert config.worker_class == "uvicorn.workers.UvicornWorker"
    assert 0 < config.GRACEFUL_SHUTDOWN_TIMEOUT < config.graceful_timeout

    config.on_starting(SimpleNamespace(cfg=SimpleNamespace(workers=1), num_workers=1))
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        config.on_starting(SimpleNamespace(cfg=SimpleNamespace(workers=2)))
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        config.on_starting(
            SimpleNamespace(cfg=SimpleNamespace(workers=1), num_workers=2)
        )

    config.nworkers_changed(
        SimpleNamespace(cfg=SimpleNamespace(workers=1), num_workers=1), 1, 1
    )
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        config.nworkers_changed(
            SimpleNamespace(cfg=SimpleNamespace(workers=1), num_workers=0), 0, 1
        )
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        config.nworkers_changed(
            SimpleNamespace(cfg=SimpleNamespace(workers=1), num_workers=2), 2, 1
        )
    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        config.pre_fork(
            SimpleNamespace(cfg=SimpleNamespace(workers=1), num_workers=2), None
        )

    worker = SimpleNamespace(config=SimpleNamespace(timeout_graceful_shutdown=None))
    config.post_fork(None, worker)
    assert worker.config.timeout_graceful_shutdown == config.GRACEFUL_SHUTDOWN_TIMEOUT


def test_launch_paths_set_graceful_shutdown_timeout() -> None:
    config = _load_gunicorn_config()
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    main_py = (ROOT / "src/main.py").read_text(encoding="utf-8")
    dev_web = (ROOT / "scripts/dev_web.py").read_text(encoding="utf-8")
    makefile = (ROOT / "Makefile").read_text(encoding="utf-8")
    agents = (ROOT / "AGENTS.md").read_text(encoding="utf-8")

    assert '"--timeout-graceful-shutdown", "5"' in dockerfile
    assert "timeout_graceful_shutdown=5" in main_py
    assert '"--timeout-graceful-shutdown"' in dev_web
    assert (
        "python -m uvicorn src.main:app --reload --timeout-graceful-shutdown 5"
        in makefile
    )
    assert "uvicorn src.main:app --reload --timeout-graceful-shutdown 5" in agents
    assert config.GRACEFUL_SHUTDOWN_TIMEOUT == 5


def test_stream_finalizer_keeps_unsettled_run_visible_to_shutdown_sweep() -> None:
    import src.api.run as run_mod

    async def _scenario() -> None:
        released = asyncio.Event()

        async def _work() -> None:
            try:
                await released.wait()
            except asyncio.CancelledError:
                await asyncio.sleep(0)
                raise

        entry = run_mod._RunEntry(
            run_id="run-finalizer", created_at=run_mod._now(), ip="10.0.0.2"
        )
        entry.task = asyncio.create_task(_work())
        run_mod._runs[entry.run_id] = entry
        await asyncio.sleep(0)

        run_mod._finish_stream_entry(entry)
        assert entry.run_id in run_mod._runs

        assert await run_mod.cancel_all_runs() == 1
        with pytest.raises(asyncio.CancelledError):
            await entry.task
        await asyncio.sleep(0)
        assert entry.run_id not in run_mod._runs

    asyncio.run(_scenario())


def test_cancel_all_runs_stops_waiting_at_deadline_when_task_suppresses_cancel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import src.api.run as run_mod

    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_TIMEOUT_SECONDS", 0.02)
    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_GRACE_SECONDS", 0.02)

    async def _scenario() -> None:
        release = asyncio.Event()
        secret = {"groq": "TEST-ONLY-CANCEL-ALL-KEY"}

        async def _stubborn() -> None:
            while not release.is_set():
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    continue

        entry = run_mod._RunEntry(
            run_id="run-stubborn",
            created_at=run_mod._now(),
            ip="10.0.0.5",
            secret_maps=[secret],
        )
        entry.task = asyncio.create_task(_stubborn())
        run_mod._runs[entry.run_id] = entry
        await asyncio.sleep(0)

        try:
            cancelled = await asyncio.wait_for(run_mod.cancel_all_runs(), timeout=1.0)
            assert cancelled == 1
            assert secret == {}
            assert run_mod._runs == {}
        finally:
            release.set()
            entry.task.cancel()
            await asyncio.wait_for(entry.task, timeout=1.0)

    asyncio.run(_scenario())


def test_lifespan_forces_worker_exit_when_run_task_ignores_cancel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os

    import src.api.run as run_mod
    from src.core.config import settings
    from src.main import app, lifespan

    class _StubScheduler:
        def start(self) -> None:
            pass

        async def stop(self) -> None:
            pass

    monkeypatch.setattr(settings, "app_env", "development")
    monkeypatch.setattr(settings, "app_mode", "web")
    monkeypatch.setattr("src.core.keystore.enforce_web_key_policy", lambda: None)
    monkeypatch.setattr("src.providers.quota.get_quota_salt", lambda: "test-salt")
    monkeypatch.setattr("src.providers.freshness.FreshnessScheduler", _StubScheduler)
    monkeypatch.setenv("WEB_CONCURRENCY", "1")
    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_TIMEOUT_SECONDS", 0.02)
    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_GRACE_SECONDS", 0.02)
    exit_codes: list[int] = []

    def _fake_exit(code: int) -> None:
        exit_codes.append(code)
        raise SystemExit(code)

    monkeypatch.setattr(os, "_exit", _fake_exit)

    async def _scenario() -> None:
        release = asyncio.Event()

        async def _stubborn() -> None:
            while not release.is_set():
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    continue

        entry = run_mod._RunEntry(
            run_id="run-stubborn-lifespan", created_at=run_mod._now()
        )
        entry.task = asyncio.create_task(_stubborn())
        run_mod._runs[entry.run_id] = entry
        await asyncio.sleep(0)

        try:
            with pytest.raises(SystemExit) as exc_info:
                async with lifespan(app):
                    pass
            assert exc_info.value.code == 1
            assert exit_codes == [1]
            assert run_mod.pending_run_tasks() == [entry.task]
        finally:
            release.set()
            entry.task.cancel()
            await asyncio.wait_for(entry.task, timeout=1.0)

    asyncio.run(_scenario())
    assert run_mod.pending_run_tasks() == []


def test_watchdog_records_surviving_task_for_shutdown_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import src.api.run as run_mod

    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_TIMEOUT_SECONDS", 0.02)
    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_GRACE_SECONDS", 0.02)

    async def _scenario() -> None:
        release = asyncio.Event()
        secret = {"groq": "TEST-ONLY-WATCHDOG-KEY"}

        async def _stubborn() -> None:
            while not release.is_set():
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    continue

        entry = run_mod._RunEntry(
            run_id="run-watchdog-survivor",
            created_at=run_mod._now() - 10_000,
            ip="10.0.0.6",
            secret_maps=[secret],
        )
        entry.task = asyncio.create_task(_stubborn())
        run_mod._runs[entry.run_id] = entry
        await asyncio.sleep(0)

        await run_mod._sweep_expired()
        for _ in range(100):
            if entry.run_id not in run_mod._runs:
                break
            await asyncio.sleep(0.02)

        # The watchdog drops the registry entry but keeps the survivor
        # visible to the shutdown check.
        try:
            assert entry.run_id not in run_mod._runs
            assert secret == {}
            assert run_mod.pending_run_tasks() == [entry.task]
        finally:
            release.set()
            entry.task.cancel()
            await asyncio.wait_for(entry.task, timeout=1.0)
            await asyncio.sleep(0)

    asyncio.run(_scenario())
    assert run_mod.pending_run_tasks() == []


def test_expired_run_teardown_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    import src.api.run as run_mod

    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_TIMEOUT_SECONDS", 0.02)
    monkeypatch.setattr(run_mod, "RUN_TEARDOWN_GRACE_SECONDS", 0.02)

    async def _scenario() -> None:
        cleanup_started = asyncio.Event()
        secret = {"groq": "TEST-ONLY-TEARDOWN-KEY"}

        async def _work() -> None:
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cleanup_started.set()
                await asyncio.sleep(60)  # stalled provider close
                raise

        entry = run_mod._RunEntry(
            run_id="run-teardown",
            created_at=run_mod._now() - 10_000,
            ip="10.0.0.4",
            secret_maps=[secret],
        )
        entry.task = asyncio.create_task(_work())
        run_mod._runs[entry.run_id] = entry
        await asyncio.sleep(0)

        await run_mod._sweep_expired()
        await asyncio.wait_for(cleanup_started.wait(), timeout=1.0)
        assert entry.run_id in run_mod._runs

        # The watchdog re-cancels the stalled close await after the bound,
        # clears request secrets, and settles without another event.
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(entry.task, timeout=1.0)
        await asyncio.sleep(0)
        assert secret == {}
        assert entry.run_id not in run_mod._runs

    asyncio.run(_scenario())


def test_deploy_docs_document_rollback_and_reload_topology() -> None:
    deploy = (ROOT / "docs" / "deploy.md").read_text(encoding="utf-8")

    assert "Rollback must preserve the one-worker launch" in deploy
    assert "SIGHUP" in deploy
    assert "Gunicorn 22" in deploy


def test_lifespan_refuses_multi_worker_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from src.main import app, lifespan

    monkeypatch.setenv("WEB_CONCURRENCY", "2")

    async def _start() -> None:
        async with lifespan(app):
            pytest.fail("lifespan must not start with multiple workers")

    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        asyncio.run(_start())


def test_lifespan_refuses_uvicorn_python_api_multi_worker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from src.main import app, lifespan

    monkeypatch.setenv("WEB_CONCURRENCY", "1")
    monkeypatch.setattr(
        "src.core.worker_topology._uvicorn_configured_workers", lambda: 2
    )

    async def _start() -> None:
        async with lifespan(app):
            pytest.fail("lifespan must not start with multiple workers")

    with pytest.raises(RuntimeError, match="exactly one backend worker"):
        asyncio.run(_start())


@pytest.mark.asyncio
async def test_shutdown_cancels_inflight_runs_and_clears_registry() -> None:
    import src.api.run as run_mod

    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def _work() -> None:
        started.set()
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    entry = run_mod._RunEntry(
        run_id="run-restart", created_at=run_mod._now(), ip="10.0.0.1"
    )
    entry.task = asyncio.create_task(_work())
    run_mod._runs[entry.run_id] = entry
    await asyncio.wait_for(started.wait(), timeout=2.0)

    assert await run_mod.cancel_all_runs() == 1
    assert cancelled.is_set()
    assert entry.task.cancelled()
    assert run_mod._runs == {}


@pytest.mark.asyncio
async def test_graceful_lifespan_shutdown_cancels_active_web_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import src.api.run as run_mod
    from src.main import app, lifespan

    class _StubScheduler:
        def start(self) -> None:
            pass

        async def stop(self) -> None:
            pass

    monkeypatch.setattr(settings, "app_env", "development")
    monkeypatch.setattr(settings, "app_mode", "web")
    monkeypatch.setattr("src.core.keystore.enforce_web_key_policy", lambda: None)
    monkeypatch.setattr("src.providers.quota.get_quota_salt", lambda: "test-salt")
    monkeypatch.setattr("src.providers.freshness.FreshnessScheduler", _StubScheduler)
    monkeypatch.setenv("WEB_CONCURRENCY", "1")

    entry = run_mod._RunEntry(run_id="run-lifespan", created_at=run_mod._now())
    entry.task = asyncio.create_task(asyncio.sleep(60))
    run_mod._runs[entry.run_id] = entry

    async with lifespan(app):
        assert entry.run_id in run_mod._runs
        await asyncio.sleep(0)

    assert entry.task.cancelled()
    assert run_mod._runs == {}
