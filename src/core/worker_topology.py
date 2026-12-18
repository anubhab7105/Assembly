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


def validate_single_worker_topology(
    environ: Mapping[str, str] | None = None,
    argv: Sequence[str] | None = None,
) -> None:
    """Fail closed when a launcher is configured for more than one worker.

    Reads common worker-count environment variables and command-line flags.
    Optional arguments keep the check deterministic in tests.
    """
    env = os.environ if environ is None else environ
    args = sys.argv[1:] if argv is None else argv
    for source, count in _requested_workers(env, args):
        if count != SUPPORTED_WORKERS:
            raise RuntimeError(_TOPOLOGY_ERROR.format(source=source, count=count))
