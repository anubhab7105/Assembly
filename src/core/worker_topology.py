"""Supported backend worker topology and startup guard.

Assembly keeps rate-limit windows, concurrency counters, and the active web
run registry in process-local memory. The supported runtime is therefore one
backend worker process in every mode (local dev, desktop sidecar, and the
optional self-hosted web backend). More than one worker would give each
process its own limits and run state, so startup fails closed instead.
"""

from __future__ import annotations

import os
import shlex
import sys
from collections.abc import Mapping, Sequence

SUPPORTED_WORKERS = 1
WORKER_ENV_VARS = ("WEB_CONCURRENCY", "GUNICORN_WORKERS", "UVICORN_WORKERS")
WORKER_FLAGS = ("--workers", "-w")

_TOPOLOGY_ERROR = (
    "Assembly supports exactly one backend worker process "
    "({source} requests {count}). Rate-limit counters, execution caps, and "
    "active runs are process-local; run a single worker instead of adding "
    "shared storage."
)


def _positive_worker_count(raw: str, source: str) -> int:
    try:
        count = int(raw)
    except (TypeError, ValueError) as exc:
        raise RuntimeError(
            f"Invalid worker count for {source}: {raw!r}. "
            "Assembly requires a single worker."
        ) from exc
    if count < 1:
        raise RuntimeError(
            f"Invalid worker count for {source}: {count}. "
            "Assembly requires a single worker."
        )
    return count


def _requested_workers(
    environ: Mapping[str, str], argv: Sequence[str]
) -> list[tuple[str, int]]:
    requested: list[tuple[str, int]] = []
    for name in WORKER_ENV_VARS:
        raw = environ.get(name)
        if raw is None or not str(raw).strip():
            continue
        requested.append((name, _positive_worker_count(str(raw).strip(), name)))

    args = list(argv)
    gunicorn_cmd_args = str(environ.get("GUNICORN_CMD_ARGS", "") or "").strip()
    if gunicorn_cmd_args:
        try:
            args.extend(shlex.split(gunicorn_cmd_args))
        except ValueError as exc:
            raise RuntimeError(
                "Invalid GUNICORN_CMD_ARGS. Assembly requires a single worker."
            ) from exc

    for index, arg in enumerate(args):
        if arg in WORKER_FLAGS:
            if index + 1 >= len(args):
                raise RuntimeError(
                    f"Missing worker count for {arg}. "
                    "Assembly requires a single worker."
                )
            requested.append((arg, _positive_worker_count(args[index + 1], arg)))
        elif arg.startswith("--workers="):
            requested.append(
                (arg, _positive_worker_count(arg.split("=", 1)[1], "--workers"))
            )
        elif arg.startswith("-w") and len(arg) > 2:
            requested.append(("-w", _positive_worker_count(arg[2:].lstrip("="), "-w")))
    return requested


def _spawned_process_config() -> object | None:
    """Return the Uvicorn config passed to a spawned multiprocessing worker."""
    try:
        import multiprocessing
    except ImportError:
        return None
    process = multiprocessing.current_process()
    kwargs = getattr(process, "_kwargs", None)
    if not isinstance(kwargs, Mapping):
        return None
    return kwargs.get("config")


def _raise_startup_failure_if_spawned(config: object | None = None) -> None:
    """Exit with Uvicorn's startup-failure code inside a spawned worker.

    The multiprocess supervisor respawns a worker that dies with an ordinary
    error. Exit code ``STARTUP_FAILURE`` tells it to stop the parent instead,
    because the same configuration would fail on every respawn.
    """
    process_config = _spawned_process_config()
    if process_config is None:
        return
    if config is not None and process_config is not config:
        return
    from uvicorn.config import STARTUP_FAILURE

    raise SystemExit(STARTUP_FAILURE)


def validate_single_worker_topology_on_import() -> None:
    """Validate topology at app import and fail startup in spawned workers.

    A spawned Uvicorn worker can first import the app inside ``Config.load()``.
    The module-level check runs there, so it must use the startup-failure exit
    too instead of leaking a plain RuntimeError to the supervisor.
    """
    try:
        validate_single_worker_topology()
    except RuntimeError:
        _raise_startup_failure_if_spawned()
        raise


def install_uvicorn_topology_guard() -> None:
    """Validate the resolved Uvicorn config when Uvicorn loads the app.

    Spawned Uvicorn workers call ``Config.load()`` after multiprocessing
    installs the worker config. The app module can already be imported by
    then, so an import-time check alone can miss ``workers > 1`` when
    ``lifespan="off"`` skips the lifespan check.
    """
    try:
        from uvicorn.config import Config
    except ImportError:
        return
    if getattr(Config, "_assembly_original_load", None) is not None:
        return
    original_load = Config.load

    def _load_with_topology_guard(self: object) -> None:
        try:
            validate_single_worker_topology(
                uvicorn_workers=getattr(self, "workers", None)
            )
        except RuntimeError:
            # Uvicorn's multiprocess supervisor stops the parent when a
            # worker exits with STARTUP_FAILURE. A plain RuntimeError would
            # make it respawn the worker forever.
            _raise_startup_failure_if_spawned(self)
            raise
        original_load(self)

    Config._assembly_original_load = original_load
    Config.load = _load_with_topology_guard


def _uvicorn_configured_workers() -> int | None:
    """Read the resolved worker count from an active Uvicorn server, if any.

    Uvicorn spawns worker processes with its config in the multiprocessing
    process kwargs. Check that first: an app module imported before
    ``uvicorn.run`` is cached in spawned children before any server frame
    exists, so the frame walk alone can miss the worker count there.
    """
    try:
        from uvicorn.config import Config as UvicornConfig
    except ImportError:
        return None

    process_config = _spawned_process_config()
    if isinstance(process_config, UvicornConfig):
        workers = getattr(process_config, "workers", None)
        if workers is not None:
            return int(workers)

    frame = sys._getframe(1)
    while frame is not None:
        candidate = frame.f_locals.get("self")
        config = getattr(candidate, "config", None)
        if isinstance(config, UvicornConfig):
            workers = getattr(config, "workers", None)
            if workers is not None:
                return int(workers)
        frame = frame.f_back
    return None


def validate_single_worker_topology(
    environ: Mapping[str, str] | None = None,
    argv: Sequence[str] | None = None,
    uvicorn_workers: int | None = None,
) -> None:
    """Fail closed when a launcher is configured for more than one worker.

    Reads common worker-count environment variables, command-line flags, and
    the resolved Uvicorn config (including the Python API). Optional arguments
    keep the check deterministic in tests.
    """
    env = os.environ if environ is None else environ
    args = sys.argv[1:] if argv is None else argv
    for source, count in _requested_workers(env, args):
        if count != SUPPORTED_WORKERS:
            raise RuntimeError(_TOPOLOGY_ERROR.format(source=source, count=count))

    resolved_uvicorn = (
        _uvicorn_configured_workers() if uvicorn_workers is None else uvicorn_workers
    )
    if resolved_uvicorn is not None:
        count = _positive_worker_count(str(resolved_uvicorn), "uvicorn config")
        if count != SUPPORTED_WORKERS:
            raise RuntimeError(
                _TOPOLOGY_ERROR.format(source="uvicorn config", count=count)
            )
