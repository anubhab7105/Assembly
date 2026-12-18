"""Gunicorn configuration for the optional self-hosted Assembly backend.

Rate-limit counters and the active run registry live in process-local memory.
One worker is the supported deployment topology; see docs/deploy.md.
"""

from __future__ import annotations

import os
from typing import Any

bind = f"0.0.0.0:{os.environ.get('PORT', '8000')}"
worker_class = "uvicorn.workers.UvicornWorker"
workers = 1
timeout = 120
graceful_timeout = 30
GRACEFUL_SHUTDOWN_TIMEOUT = 5


def on_starting(server: Any) -> None:
    """Refuse to start when the resolved configuration requests multiple workers."""
    configured = int(server.cfg.workers)
    if configured != 1:
        raise RuntimeError(
            "Assembly supports exactly one backend worker process "
            f"(gunicorn config requests {configured}). Rate-limit counters "
            "and active runs are process-local."
        )


def post_fork(server: Any, worker: Any) -> None:
    """Bound Uvicorn's connection drain before Gunicorn's graceful timeout.

    Uvicorn waits for active SSE requests before running lifespan shutdown
    unless timeout_graceful_shutdown is set. Keep it below graceful_timeout
    so lifespan cleanup can cancel active runs before Gunicorn sends SIGKILL.
    """
    config = getattr(worker, "config", None)
    if config is not None:
        config.timeout_graceful_shutdown = GRACEFUL_SHUTDOWN_TIMEOUT
