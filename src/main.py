"""Assembly — Multi-Agent AI Consensus Platform (stateless web + desktop).

Web mode stores nothing server-side. Desktop/dev keep local SQLite.
"""

# ruff: noqa: E402

import asyncio
import os
import signal
import socket
import sys
import time
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path

START_TIME = time.time()

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from fastapi import FastAPI, HTTPException, Request, Response, WebSocketException
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

from src.api.catalog import router as catalog_router
from src.api.executions import router as executions_router
from src.api.freshness import (
    router as freshness_router,
    set_scheduler as set_freshness_scheduler,
)
from src.api.keys import router as keys_router
from src.api.preflight import router as preflight_router
from src.api.run import router as run_router
from src.core.config import Settings, settings
from src.core.desktop_auth import (
    DesktopTicketScope,
    compute_desktop_identity_proof,
    configure_desktop_token,
    consume_scoped_ticket,
    mint_scoped_ticket,
    read_desktop_token_from_stdin,
    revoke_desktop_token,
    verify_desktop_token,
)
from src.core.logging_config import logger
from src.core.worker_topology import (
    install_uvicorn_topology_guard,
    validate_single_worker_topology,
    validate_single_worker_topology_on_import,
)


def require_cors_allow_list() -> None:
    """Refuse production startup without an explicit CORS allow-list.

    Production serves no implicit CORS default (``cors_origins`` is []
    there), so booting without CORS_ALLOW_LIST would silently serve an
    unreachable-or-open API. Raise with the exact variable to set.
    """
    if settings.is_production and not settings.cors_allow_list:
        raise RuntimeError(
            "Production requires CORS_ALLOW_LIST: set it to a comma-separated "
            "list of allowed frontend origins (e.g. "
            "CORS_ALLOW_LIST=https://assembly.example.com)."
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize storage on startup (desktop/dev only)."""
    validate_single_worker_topology()
    logger.info("====================================================")
    logger.info("  Assembly -- Multi-Agent AI Consensus Platform")
    logger.info("====================================================")
    require_cors_allow_list()
    logger.info("Server   │ Worker topology: single process (supported)")
    if settings.is_web:
        logger.info("Server   │ Mode: web (stateless — no database, no disk writes)")
    else:
        from src.api.executions import reconcile_interrupted_executions
        from src.database.base import init_db

        init_db()
        reconciled = reconcile_interrupted_executions()
        if reconciled:
            logger.warning(
                f"Server   │ Reconciled {reconciled} interrupted execution(s) from prior run"
            )
        logger.info("Server   │ Mode: desktop/dev (local SQLite)")
    logger.info(f"Server   │ Environment: {settings.app_env}")
    logger.info(
        f"Server   │ CORS origins: {settings.cors_origins or 'none (same-origin)'}"
    )

    try:
        from src.core.keystore import enforce_web_key_policy

        enforce_web_key_policy()
    except RuntimeError as exc:
        logger.error(f"Server   │ {exc}")
        raise
    try:
        from src.providers.quota import get_quota_salt

        if not get_quota_salt():
            raise RuntimeError("Quota salt misconfigured.")
    except RuntimeError:
        raise
    except Exception as exc:
        raise RuntimeError(f"Quota salt misconfigured: {exc}") from exc
    logger.info("====================================================")

    try:
        from src.providers.config import (
            LimitsNotFilledError,
            load_models_config,
            validate_limits_filled,
        )

        validate_limits_filled(load_models_config())
        logger.info("Server   │ models.yaml limits filled for all enabled models")
    except LimitsNotFilledError as exc:
        # Keep the API online, but the router and catalog mark providers with
        # unknown limits unavailable. Do not pretend quota capacity is known.
        logger.error(
            f"Server   │ Provider routing degraded: {exc}. "
            "Affected providers are not routable until limits are verified."
        )
    except Exception as exc:  # noqa: BLE001 — catalog trouble must not kill boot
        logger.warning(f"Server   │ models.yaml check skipped: {exc}")

    # Non-blocking quota-metadata freshness checks (issue #39): the sweep
    # runs in a background task so startup never waits on catalog work,
    # and repeats every 24h (with jitter) while the backend is active.
    # The sweep only observes models.yaml — it never edits or rewrites it.
    from src.providers.freshness import FreshnessScheduler

    freshness_scheduler = FreshnessScheduler()
    set_freshness_scheduler(freshness_scheduler)
    freshness_scheduler.start()
    logger.info("Server   │ Freshness scheduler started (background, non-blocking)")

    try:
        yield
    finally:
        logger.info("Server   │ Shutting down")

        try:
            try:
                await freshness_scheduler.stop()
            finally:
                # Unregister even if scheduler teardown raises — shutdown must
                # always complete its cleanup.
                set_freshness_scheduler(None)
        finally:
            # Initiate local execution cancellation independently of SSE
            # teardown. A stalled SSE run must not delay cancelling persisted
            # local executions, which Tauri may terminate before it finishes.
            try:
                from src.api.executions import _orchestrator, _run_tasks

                for exec_id, task in list(_run_tasks.items()):
                    logger.info(
                        f"Server   │ Canceling execution {exec_id} for graceful shutdown"
                    )
                    _orchestrator.request_cancel(exec_id)
                    if not task.done():
                        task.cancel()
            except Exception:  # noqa: BLE001, S110 — shutdown path must not crash
                pass

            try:
                from src.api.run import cancel_all_runs

                cancelled_runs = await cancel_all_runs()
                if cancelled_runs:
                    logger.info(
                        f"Server   │ Cancelled {cancelled_runs} in-flight web run(s)"
                    )
            except Exception:  # noqa: BLE001, S110 — shutdown path must not crash
                pass
            finally:
                # Run execution WebSocket cleanup and desktop-token revocation
                # even when cancel_all_runs() is cancelled. asyncio.CancelledError
                # inherits from BaseException, so except Exception does not catch
                # it; the finally keeps this teardown on the cancellation path.
                # Cancellation still propagates after cleanup.
                try:
                    from src.api.executions import _run_tasks, close_all_websockets

                    try:
                        tasks = list(_run_tasks.items())
                        pending_tasks: list = []
                        for _exec_id, task in tasks:
                            if not task.done():
                                pending_tasks.append(task)
                        if pending_tasks:
                            await asyncio.wait(pending_tasks, timeout=1.0)
                    finally:
                        await close_all_websockets(reason="Server shutting down")
                except Exception:  # noqa: BLE001, S110 — shutdown path must not crash
                    pass
                finally:
                    if settings.app_mode == "desktop":
                        revoke_desktop_token()

            # A run task that suppresses cancellation keeps Uvicorn's loop
            # shutdown waiting without a deadline. Force worker exit here.
            # Confine this process-wide fallback to stateless web workers so
            # it cannot cut off local SQLite terminal-state persistence in
            # desktop/dev mode.
            if settings.is_web:
                try:
                    from src.api.run import pending_run_tasks

                    pending_runs = pending_run_tasks()
                except Exception:  # noqa: BLE001 — shutdown path must not crash
                    pending_runs = []
                if pending_runs:
                    logger.error(
                        f"Server   │ {len(pending_runs)} web run task(s) ignored "
                        "cancellation; forcing worker exit"
                    )
                    try:
                        sys.stdout.flush()
                        sys.stderr.flush()
                        for handler in logger.handlers:
                            handler.flush()
                    except Exception:  # noqa: BLE001, S110
                        pass
                    os._exit(1)


# Enforce single-worker topology on module import and when Uvicorn loads
# the app so lifespan="off" and spawned workers cannot bypass it.
install_uvicorn_topology_guard()
validate_single_worker_topology_on_import()

app = FastAPI(
    title="Assembly",
    description="Multi-Agent AI Consensus Platform",
    version="0.1.0",
    lifespan=lifespan,
    # Assembly uses its own key-masking application logger. FastAPI's
    # optional OpenTelemetry log adapter is not configured or exported here.
    telemetry={"logs": False},
    # Production serves no interactive docs: /docs, /redoc and
    # /openapi.json are dev-only (prevents catalog/schema enumeration).
    docs_url=None if settings.is_production else "/docs",
    redoc_url=None if settings.is_production else "/redoc",
    openapi_url=None if settings.is_production else "/openapi.json",
)


@app.middleware("http")
async def _enforce_single_worker_middleware(
    request: Request,
    call_next: Callable[[Request], Awaitable[Response]],
) -> Response:
    validate_single_worker_topology()
    return await call_next(request)


def configure_cors(target_app: FastAPI, target_settings: Settings) -> None:
    """Attach CORSMiddleware using the explicit allow-list for the active mode."""
    cors_origins = target_settings.cors_origins
    if not cors_origins:
        return
    is_desktop = target_settings.app_mode == "desktop"
    target_app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=False,
        allow_methods=(
            ["GET", "POST", "PUT", "DELETE", "OPTIONS"]
            if is_desktop
            else ["GET", "POST", "OPTIONS"]
        ),
        allow_headers=(
            ["Content-Type", "Authorization", "X-Assembly-Token"]
            if is_desktop
            else ["Content-Type"]
        ),
        max_age=600,
    )


def _extract_desktop_token(request: Request) -> str:
    """Extract the desktop auth token from Authorization Bearer or X-Assembly-Token."""
    auth_header = request.headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        token = auth_header.removeprefix("Bearer ").strip()
        if token:
            return token
    return request.headers.get("X-Assembly-Token", "").strip()


@app.middleware("http")
async def desktop_token_middleware(request: Request, call_next):
    if (
        settings.app_mode == "desktop"
        and request.url.path
        not in [
            "/health",
            "/ready",
            "/shutdown",
        ]
        and not request.url.path.startswith("/ws/")
    ):
        token = _extract_desktop_token(request)
        # Match exact canonical /api/run so a trailing-slash 307 redirect never
        # burns a single-use run_stream ticket before the redirected POST.
        is_run_stream = request.method == "POST" and request.url.path == "/api/run"
        authorized = verify_desktop_token(token) or (
            is_run_stream and consume_scoped_ticket(token, scope="run_stream")
        )
        if not authorized:
            return JSONResponse(status_code=401, content={"detail": "Unauthorized"})
    return await call_next(request)


class RequestBodyTooLarge(Exception):
    """Raised when incoming request stream exceeds route body limit."""


@app.middleware("http")
async def limit_upload_size(request: Request, call_next):
    from src.core.rate_limit import client_ip, count_invalid_request

    is_run_upload = (
        request.method == "POST" and request.url.path.rstrip("/") == "/api/run"
    )
    body_limit = (
        max(settings.max_body_bytes, settings.max_run_body_bytes)
        if is_run_upload
        else settings.max_body_bytes
    )

    content_length = request.headers.get("content-length")
    if content_length is not None:
        # Content-Length is untrusted input. Never let malformed or negative
        # values bubble out of middleware as an unhandled 500.
        if not content_length.isascii() or not content_length.isdecimal():
            return JSONResponse(
                status_code=400, content={"detail": "Invalid Content-Length."}
            )
        body_size = int(content_length)
        if body_size > body_limit:
            try:
                await count_invalid_request(client_ip(request))
            except HTTPException as exc:
                if exc.status_code == 429:
                    return JSONResponse(
                        status_code=429,
                        content={
                            "detail": "Too many invalid requests; try again later."
                        },
                    )
            except Exception:  # noqa: BLE001, S110 — oversized bodies fail closed either way
                pass
            return JSONResponse(
                status_code=413, content={"detail": "Request body too large."}
            )

    # Enforce limit on bytes actually received while consuming the stream
    # (covers chunked/streamed bodies and understated Content-Length).
    original_receive = request._receive
    received_bytes = 0
    body_oversized = False

    async def limited_receive():
        nonlocal received_bytes, body_oversized
        message = await original_receive()
        if message["type"] == "http.request":
            body = message.get("body", b"")
            received_bytes += len(body)
            if received_bytes > body_limit:
                body_oversized = True
                raise RequestBodyTooLarge()
        return message

    request._receive = limited_receive

    # SSE/WebSocket origin check (web mode with allow-list configured).
    if settings.is_web and settings.cors_origins:
        origin = request.headers.get("origin")
        if origin and request.url.path.startswith(("/api/run", "/api/executions/ws")):
            allowed = [o.rstrip("/") for o in settings.cors_origins]
            if origin.rstrip("/") not in allowed:
                return JSONResponse(
                    status_code=403, content={"detail": "Invalid origin."}
                )

    try:
        response = await call_next(request)
    except RequestBodyTooLarge:
        body_oversized = True
        response = None

    if body_oversized:
        try:
            await count_invalid_request(client_ip(request))
        except HTTPException as exc:
            if exc.status_code == 429:
                return JSONResponse(
                    status_code=429,
                    content={"detail": "Too many invalid requests; try again later."},
                )
        except Exception:  # noqa: BLE001, S110
            pass
        return JSONResponse(
            status_code=413, content={"detail": "Request body too large."}
        )

    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Strict-Transport-Security"] = (
        "max-age=63072000; includeSubDomains; preload"
    )
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    # API serves JSON/SSE only: lock framing, no active content permissions.
    response.headers["Content-Security-Policy"] = (
        "frame-ancestors 'none'; object-src 'none'; base-uri 'self'"
    )

    return response


# ── CORS: register outermost so preflight OPTIONS runs before token guard ──
configure_cors(app, settings)


# ── API Routes (no auth router, no conversations router) ─────────────
app.include_router(run_router)
app.include_router(preflight_router)
app.include_router(catalog_router)
app.include_router(freshness_router)
app.include_router(executions_router)
app.include_router(keys_router)


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request, exc: RequestValidationError):
    """Generic 422: never echo offending input values (may include keys).

    Schema-validation failures count against the looser invalid budget,
    never against any endpoint's run budget.
    """
    from src.core.rate_limit import client_ip, count_invalid_request

    shapes = [
        {key: error.get(key) for key in ("type", "loc", "msg")}
        for error in exc.errors()
    ]
    logger.warning("Validation failed: %s", shapes)
    try:
        await count_invalid_request(client_ip(request))
    except HTTPException as budget_exc:
        if budget_exc.status_code == 429:
            return JSONResponse(
                status_code=429,
                content={"detail": "Too many invalid requests; try again later."},
            )
    except Exception:  # noqa: BLE001, S110 — limiter trouble must not break the 422
        pass
    return JSONResponse(status_code=422, content={"detail": "Invalid request."})


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    """Ensure stack traces and config values are never leaked."""
    if isinstance(exc, (StarletteHTTPException, WebSocketException)):
        raise exc
    logger.error("Unhandled exception (type=%s)", type(exc).__name__)
    return JSONResponse(status_code=500, content={"detail": "Internal server error."})


STATIC_DIR = Path(__file__).parent / "static"
if not settings.frontend_url and STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
async def serve_frontend():
    """Serve the main frontend page (local dev) or API info (production)."""
    if settings.frontend_url:
        return {
            "message": "Assembly API is running",
            "frontend": settings.frontend_url,
            "docs": "/docs",
        }
    index_path = STATIC_DIR / "index.html"
    if index_path.exists():
        return FileResponse(str(index_path))
    return {
        "message": "Assembly API is running. Frontend not found at /static/index.html"
    }


@app.get("/health")
async def health_check(request: Request, response: Response):
    """Health check. Web: no DB probe (stateless). Desktop: SQLite probe."""
    if settings.app_mode == "desktop":
        challenge = request.headers.get("X-Assembly-Challenge", "").strip()
        if challenge:
            proof = compute_desktop_identity_proof(challenge)
            if proof:
                response.headers["X-Assembly-Identity"] = proof
                response.headers["Cache-Control"] = "no-store"

    if settings.is_web:
        return {
            "status": "healthy",
            "app": settings.app_name,
            "env": settings.app_env,
            "mode": "web-stateless",
            "uptime_seconds": int(time.time() - START_TIME),
        }
    from sqlalchemy import text

    from src.database.base import SessionLocal

    db_ok = False
    try:
        db = SessionLocal()
        db.execute(text("SELECT 1"))
        db.close()
        db_ok = True
    except Exception as e:  # noqa: BLE001 — degraded, details server-side
        logger.error(f"Health check │ DB connection failed: {e}")

    status = "healthy" if db_ok else "degraded"
    return {
        "status": status,
        "app": settings.app_name,
        "env": settings.app_env,
        "mode": settings.app_mode,
        "database": {"type": "sqlite", "connected": db_ok},
        "uptime_seconds": int(time.time() - START_TIME),
    }


@app.get("/ready")
async def ready_check():
    """Liveness/readiness probe."""
    return {
        "status": "ready",
        "uptime_seconds": int(time.time() - START_TIME),
    }


_uvicorn_server = None


class DesktopTicketRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scope: DesktopTicketScope
    execution_id: str | None = None


@app.post("/api/desktop/tickets")
async def create_desktop_ticket(request: Request) -> JSONResponse:
    """Mint a single-use, short-lived scoped ticket for desktop streaming/WS.

    Protected by ``desktop_token_middleware`` with the master desktop token only.
    Returns 404 outside desktop mode before validating any request payload.
    """
    if settings.app_mode != "desktop":
        return JSONResponse(status_code=404, content={"detail": "Not found"})
    try:
        raw_body = await request.json()
    except Exception as exc:
        raise HTTPException(
            status_code=422, detail="Invalid JSON request body."
        ) from exc
    try:
        body = DesktopTicketRequest.model_validate(raw_body)
    except ValidationError as exc:
        raise HTTPException(
            status_code=422, detail="Invalid desktop ticket request."
        ) from exc
    try:
        ticket, expires_in = mint_scoped_ticket(
            scope=body.scope,
            execution_id=body.execution_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=401, detail="Unauthorized") from exc
    return JSONResponse(
        content={
            "ticket": ticket,
            "expires_in": expires_in,
            "scope": body.scope,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/shutdown")
async def shutdown(request: Request):
    """Graceful shutdown for desktop app."""
    if settings.app_mode == "desktop":
        token = _extract_desktop_token(request)
        if not verify_desktop_token(token):
            return JSONResponse(status_code=401, content={"detail": "Unauthorized"})

        revoke_desktop_token()
        logger.info("Server   │ Shutdown requested via API")
        if _uvicorn_server is not None:
            # Cooperative exit lets Uvicorn flush the HTTP 200 response and run
            # ASGI lifespan cleanup cleanly on both Windows and POSIX.
            _uvicorn_server.should_exit = True
        else:
            os.kill(os.getpid(), signal.SIGINT)
        return {"detail": "Shutting down"}
    return JSONResponse(status_code=404, content={"detail": "Not found"})


def _parse_cli_args(argv: list[str] | None = None) -> tuple[bool]:
    """Parse minimal desktop sidecar startup flags without logging secrets."""
    args = sys.argv[1:] if argv is None else argv
    return ("--token-stdin" in args,)


def prepare_desktop_startup(
    *, token_stdin: bool = False
) -> tuple[str, int, socket.socket]:
    """Provision desktop token (if stdin mode) and reserve a loopback listener socket.

    Keeps the bound listening socket open through handoff so another local process
    cannot bind the advertised port before Uvicorn starts serving.
    Never writes the desktop token to stdout, stderr, or application logs.
    """
    if token_stdin:
        configure_desktop_token(read_desktop_token_from_stdin())

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        port = sock.getsockname()[1]
    except Exception:
        sock.close()
        raise

    print(f"ASSEMBLY_PORT={port}", flush=True)
    return "127.0.0.1", port, sock


# ── Run ──────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn

    if settings.app_mode == "desktop":
        (token_stdin,) = _parse_cli_args()
        host, port, listener_sock = prepare_desktop_startup(token_stdin=token_stdin)
        try:
            config = uvicorn.Config(
                app,
                host=host,
                port=port,
                reload=False,
                timeout_graceful_shutdown=2,
            )
            server = uvicorn.Server(config)
            _uvicorn_server = server
            server.run(sockets=[listener_sock])
        finally:
            listener_sock.close()
    else:
        port = int(os.environ.get("PORT", settings.port))
        host = "127.0.0.1" if settings.app_mode == "dev" else "0.0.0.0"
        reload = settings.debug
        uvicorn.run(
            app if getattr(sys, "frozen", False) or not reload else "src.main:app",
            host=host,
            port=port,
            reload=reload,
            timeout_graceful_shutdown=5,
        )
