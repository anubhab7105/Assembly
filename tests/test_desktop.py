import hashlib
import hmac
import json
import os
import secrets
import subprocess
import sys
import threading
import time
from io import StringIO
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.core.config import Settings, settings
from src.core.desktop_auth import (
    active_ticket_count,
    configure_desktop_token,
    consume_scoped_ticket,
    mint_scoped_ticket,
    read_desktop_token_from_stdin,
    revoke_desktop_token,
)
from src.core.logging_config import logger, mask_text
from src.main import (
    app,
    configure_cors,
    desktop_token_middleware,
    prepare_desktop_startup,
)


@pytest.fixture
def desktop_mode(monkeypatch: pytest.MonkeyPatch):
    original_token = settings.desktop_token
    monkeypatch.setattr(settings, "app_mode", "desktop")
    if not settings.desktop_token:
        monkeypatch.setattr(settings, "desktop_token", "a" * 64)
    yield
    revoke_desktop_token()
    if original_token:
        configure_desktop_token(original_token)


@pytest.fixture
def mock_keyring():
    with (
        patch("keyring.get_password") as mock_get,
        patch("keyring.set_password") as mock_set,
        patch("keyring.delete_password") as mock_del,
    ):
        storage = {}

        def _get(service, username):
            return storage.get(f"{service}:{username}")

        def _set(service, username, password):
            storage[f"{service}:{username}"] = password

        def _del(service, username):
            if f"{service}:{username}" in storage:
                del storage[f"{service}:{username}"]

        mock_get.side_effect = _get
        mock_set.side_effect = _set
        mock_del.side_effect = _del

        yield mock_get, mock_set, mock_del


def test_token_enforcement(desktop_mode):
    client = TestClient(app)
    # Without token, should fail
    response = client.get("/api/providers/status")
    assert response.status_code == 401

    # With invalid token, should fail
    response = client.get(
        "/api/providers/status", headers={"X-Assembly-Token": "invalid"}
    )
    assert response.status_code == 401

    # With valid token, should pass
    # Since we need database for this endpoint to work properly without failing internally
    # But wait, GET /api/providers/status might require DB or Keystore.
    # Let's mock the keystore or use a simple endpoint
    response = client.get("/health")
    assert response.status_code == 200  # health is exempt

    with patch("src.api.keys.get_keystore"):
        # Mock keystore so it doesn't try to access real or unmocked things
        response = client.get(
            "/api/providers/status",
            headers={"X-Assembly-Token": settings.desktop_token},
        )
        assert response.status_code == 200


def test_shutdown_endpoint(desktop_mode):
    client = TestClient(app)
    active_token = settings.desktop_token
    with patch("os.kill") as mock_kill:
        response = client.post("/shutdown", headers={"X-Assembly-Token": active_token})
        assert response.status_code == 200
        mock_kill.assert_called_once()

    # Token must be revoked immediately on shutdown so subsequent requests fail closed.
    assert settings.desktop_token == ""
    after_shutdown = client.get(
        "/api/catalog", headers={"X-Assembly-Token": active_token}
    )
    assert after_shutdown.status_code == 401
    second_shutdown = client.post(
        "/shutdown", headers={"X-Assembly-Token": active_token}
    )
    assert second_shutdown.status_code == 401


def test_key_endpoints(desktop_mode, mock_keyring):
    client = TestClient(app)
    headers = {"X-Assembly-Token": settings.desktop_token}

    # Save key
    response = client.post(
        "/api/keys", json={"provider": "gemini", "key": "test_key"}, headers=headers
    )
    assert response.status_code == 200

    # List keys
    response = client.get("/api/keys", headers=headers)
    assert response.status_code == 200
    data = response.json()
    assert len(data) == 1
    assert data[0]["provider"] == "gemini"
    assert data[0]["masked_key"] == "***"

    # Delete key
    response = client.delete("/api/keys/gemini", headers=headers)
    assert response.status_code == 200

    # List keys again
    response = client.get("/api/keys", headers=headers)
    assert response.status_code == 200
    assert len(response.json()) == 0


def test_desktop_cors_origins_exclude_wildcard_and_preserve_modes() -> None:
    desktop_settings = Settings(
        app_mode="desktop",
        app_env="development",
        frontend_url="",
        cors_allow_list="",
    )
    assert "*" not in desktop_settings.cors_origins
    assert "tauri://localhost" in desktop_settings.cors_origins
    assert "http://tauri.localhost" in desktop_settings.cors_origins
    assert "https://tauri.localhost" in desktop_settings.cors_origins
    assert "http://localhost:1420" in desktop_settings.cors_origins
    assert "http://127.0.0.1:1420" in desktop_settings.cors_origins

    dev_settings = Settings(
        app_mode="dev",
        app_env="development",
        frontend_url="",
        cors_allow_list="",
    )
    assert dev_settings.cors_origins == [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ]

    web_settings = Settings(
        app_mode="web",
        app_env="development",
        frontend_url="",
        cors_allow_list="",
    )
    assert web_settings.cors_origins == []

    override_settings = Settings(
        app_mode="desktop",
        app_env="development",
        frontend_url="",
        cors_allow_list="https://custom.local/",
    )
    assert override_settings.cors_origins == ["https://custom.local"]


def test_desktop_cors_middleware_allows_tauri_and_rejects_external_origins() -> None:
    test_app = FastAPI()

    @test_app.get("/health")
    def _health() -> dict[str, bool]:
        return {"ok": True}

    configure_cors(
        test_app,
        Settings(
            app_mode="desktop",
            app_env="development",
            frontend_url="",
            cors_allow_list="",
        ),
    )
    client = TestClient(test_app)

    for origin in (
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "http://localhost:1420",
    ):
        resp = client.get("/health", headers={"Origin": origin})
        assert resp.status_code == 200
        assert resp.headers.get("access-control-allow-origin") == origin

    # Disallowed external origin must not receive CORS allow headers.
    rejected = client.get("/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in rejected.headers

    # Preflight from Tauri WebView with desktop auth headers must succeed.
    preflight = client.options(
        "/health",
        headers={
            "Origin": "http://tauri.localhost",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Content-Type, Authorization, X-Assembly-Token",
        },
    )
    assert preflight.status_code == 200
    assert (
        preflight.headers.get("access-control-allow-origin") == "http://tauri.localhost"
    )
    allowed_headers = preflight.headers.get("access-control-allow-headers", "").lower()
    assert "authorization" in allowed_headers
    assert "x-assembly-token" in allowed_headers


def test_desktop_cors_preflight_runs_before_token_guard(desktop_mode: None) -> None:
    test_app = FastAPI()

    @test_app.post("/api/keys")
    def _save_key() -> dict[str, bool]:
        return {"ok": True}

    test_app.middleware("http")(desktop_token_middleware)
    configure_cors(
        test_app,
        Settings(
            app_mode="desktop",
            app_env="development",
            frontend_url="",
            cors_allow_list="",
        ),
    )
    client = TestClient(test_app)

    # Preflight OPTIONS without token must succeed with CORS headers.
    preflight = client.options(
        "/api/keys",
        headers={
            "Origin": "http://tauri.localhost",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Content-Type, X-Assembly-Token",
        },
    )
    assert preflight.status_code == 200
    assert (
        preflight.headers.get("access-control-allow-origin") == "http://tauri.localhost"
    )

    # Actual request without token must still be blocked by desktop_token_middleware.
    unauth = client.post("/api/keys", headers={"Origin": "http://tauri.localhost"})
    assert unauth.status_code == 401


def test_empty_and_revoked_desktop_token_fail_closed(desktop_mode: None) -> None:
    client = TestClient(app)
    revoke_desktop_token()

    # Empty/revoked desktop token must never pass middleware or /shutdown.
    assert client.get("/api/catalog").status_code == 401
    assert (
        client.get("/api/catalog", headers={"X-Assembly-Token": ""}).status_code == 401
    )
    assert client.post("/shutdown").status_code == 401
    assert (
        client.post("/api/desktop/tickets", json={"scope": "run_stream"}).status_code
        == 401
    )


def test_prepare_desktop_startup_never_prints_token(
    desktop_mode: None, capsys: pytest.CaptureFixture[str]
) -> None:
    token = "b" * 64
    configure_desktop_token(token)
    host, port, listener_sock = prepare_desktop_startup(token_stdin=False)
    try:
        captured = capsys.readouterr()

        assert host == "127.0.0.1"
        assert port > 0
        assert listener_sock.fileno() != -1
        assert listener_sock.getsockname() == ("127.0.0.1", port)
        assert f"ASSEMBLY_PORT={port}" in captured.out
        assert "ASSEMBLY_TOKEN=" not in captured.out
        assert token not in captured.out
        assert token not in captured.err
    finally:
        listener_sock.close()


def test_read_desktop_token_from_stdin_validation() -> None:
    valid_token = secrets.token_hex(32)
    assert read_desktop_token_from_stdin(StringIO(f"{valid_token}\n")) == valid_token
    assert (
        read_desktop_token_from_stdin(StringIO(f"ASSEMBLY_TOKEN={valid_token}\n"))
        == valid_token
    )

    with pytest.raises(ValueError):
        read_desktop_token_from_stdin(StringIO(""))
    with pytest.raises(ValueError):
        read_desktop_token_from_stdin(StringIO("short-token\n"))
    with pytest.raises(ValueError) as exc_info:
        read_desktop_token_from_stdin(
            StringIO("bad token with spaces " + "a" * 32 + "\n")
        )
    assert "bad token with spaces" not in str(exc_info.value)


def test_scoped_run_stream_ticket_is_single_use_and_least_privilege(
    desktop_mode: None,
) -> None:
    client = TestClient(app)
    master = "c" * 64
    configure_desktop_token(master)

    # Unauthenticated ticket minting is rejected.
    assert (
        client.post("/api/desktop/tickets", json={"scope": "run_stream"}).status_code
        == 401
    )

    resp = client.post(
        "/api/desktop/tickets",
        json={"scope": "run_stream"},
        headers={"X-Assembly-Token": master},
    )
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "no-store"
    payload = resp.json()
    ticket = payload["ticket"]
    assert ticket != master
    assert payload["scope"] == "run_stream"
    assert payload["expires_in"] > 0

    # A run_stream ticket cannot access non-run endpoints, mint tickets, or shut down.
    assert (
        client.get("/api/catalog", headers={"X-Assembly-Token": ticket}).status_code
        == 401
    )
    assert (
        client.get("/api/keys", headers={"X-Assembly-Token": ticket}).status_code == 401
    )
    assert (
        client.post(
            "/api/desktop/tickets",
            json={"scope": "run_stream"},
            headers={"X-Assembly-Token": ticket},
        ).status_code
        == 401
    )
    assert (
        client.post("/shutdown", headers={"X-Assembly-Token": ticket}).status_code
        == 401
    )

    # Stopping a run needs the master token, which only the Rust shell holds.
    cancel = "/api/run/run-0123456789ab/cancel"
    assert client.post(cancel).status_code == 401
    assert client.post(cancel, headers={"X-Assembly-Token": ticket}).status_code == 401
    assert client.post(cancel, headers={"X-Assembly-Token": master}).status_code == 404

    # Trailing-slash /api/run/ must NOT consume the single-use ticket on a 307 redirect.
    trailing_slash = client.post(
        "/api/run/",
        json={},
        headers={"X-Assembly-Token": ticket},
        follow_redirects=False,
    )
    assert trailing_slash.status_code == 401

    # On canonical POST /api/run, the ticket passes auth middleware once (422 proves auth passed).
    first_use = client.post(
        "/api/run",
        json={},
        headers={"X-Assembly-Token": ticket},
    )
    assert first_use.status_code == 422

    # Replay of the consumed ticket must fail with 401.
    second_use = client.post(
        "/api/run",
        json={},
        headers={"X-Assembly-Token": ticket},
    )
    assert second_use.status_code == 401


def test_non_ascii_tokens_and_tickets_fail_closed_without_type_error(
    desktop_mode: None,
) -> None:
    from src.core.desktop_auth import verify_desktop_token

    configure_desktop_token(secrets.token_hex(32))
    ticket, _ = mint_scoped_ticket("run_stream")
    assert ticket

    assert not verify_desktop_token("tökën-ünîçödé")
    assert not consume_scoped_ticket("tökën-ünîçödé", scope="run_stream")

    client = TestClient(app)
    with client.websocket_connect("/api/executions/ws/exec_unicode") as ws:
        ws.send_text(json.dumps({"type": "auth", "token": "tökën-ünîçödé"}))
        close_msg = ws.receive()
        assert close_msg["type"] == "websocket.close"
        assert close_msg["code"] == 4001


def test_scoped_ws_ticket_bound_single_use_and_revoked_on_shutdown(
    desktop_mode: None,
) -> None:
    from src.database.base import init_db

    init_db()
    client = TestClient(app)
    master = "d" * 64
    configure_desktop_token(master)

    # Missing or invalid execution_id rejected with 422.
    bad_req = client.post(
        "/api/desktop/tickets",
        json={"scope": "execution_ws"},
        headers={"X-Assembly-Token": master},
    )
    assert bad_req.status_code == 422

    traversal_req = client.post(
        "/api/desktop/tickets",
        json={"scope": "execution_ws", "execution_id": "../evil"},
        headers={"X-Assembly-Token": master},
    )
    assert traversal_req.status_code == 422

    resp = client.post(
        "/api/desktop/tickets",
        json={"scope": "execution_ws", "execution_id": "exec_target_1"},
        headers={"X-Assembly-Token": master},
    )
    assert resp.status_code == 200
    ws_ticket = resp.json()["ticket"]

    # Wrong execution_id must be rejected without consuming valid ticket.
    assert not consume_scoped_ticket(
        ws_ticket, scope="execution_ws", execution_id="exec_other_2"
    )
    # Wrong scope must be rejected.
    assert not consume_scoped_ticket(ws_ticket, scope="run_stream")

    # WebSocket with wrong execution_id closes with 4001.
    with client.websocket_connect("/api/executions/ws/exec_other_2") as ws:
        ws.send_text(json.dumps({"type": "auth", "token": ws_ticket}))
        close_msg = ws.receive()
        assert close_msg["type"] == "websocket.close"
        assert close_msg["code"] == 4001

    # WebSocket with matching execution_id passes auth (then 4004 since execution is not in DB).
    with client.websocket_connect("/api/executions/ws/exec_target_1") as ws:
        ws.send_text(json.dumps({"type": "auth", "token": ws_ticket}))
        close_msg = ws.receive()
        assert close_msg["type"] == "websocket.close"
        assert close_msg["code"] == 4004

    # Replaying the single-use WS ticket fails with 4001.
    with client.websocket_connect("/api/executions/ws/exec_target_1") as ws:
        ws.send_text(json.dumps({"type": "auth", "token": ws_ticket}))
        close_msg = ws.receive()
        assert close_msg["type"] == "websocket.close"
        assert close_msg["code"] == 4001

    # Expired tickets are rejected.
    expired_ticket, _ = mint_scoped_ticket(
        "execution_ws", execution_id="exec_exp", ttl_seconds=0.01
    )
    time.sleep(0.03)
    assert not consume_scoped_ticket(
        expired_ticket, scope="execution_ws", execution_id="exec_exp"
    )

    # Shutdown revocation clears all outstanding tickets.
    live_ticket, _ = mint_scoped_ticket("run_stream")
    assert active_ticket_count() >= 1
    revoke_desktop_token()
    assert active_ticket_count() == 0
    assert not consume_scoped_ticket(live_ticket, scope="run_stream")


def test_desktop_tickets_endpoint_returns_404_outside_desktop_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = TestClient(app)
    for mode in ("web", "dev"):
        monkeypatch.setattr(settings, "app_mode", mode)
        for payload in ({"scope": "run_stream"}, {}):
            resp = client.post("/api/desktop/tickets", json=payload)
            assert resp.status_code == 404


def test_desktop_token_and_ticket_masked_in_logs(
    desktop_mode: None, caplog: pytest.LogCaptureFixture
) -> None:
    master = secrets.token_hex(32)
    configure_desktop_token(master)
    ticket, _ = mint_scoped_ticket("run_stream")

    # Mint >64 scoped tickets to prove the master token is never evicted from masking.
    for _ in range(70):
        mint_scoped_ticket("run_stream")

    samples = [
        f"X-Assembly-Token: {master}",
        f"ASSEMBLY_TOKEN={master}",
        f"desktop_token={master}",
        f"desktop_ticket={ticket}",
        f"unexpected failure with bare token {master} and ticket {ticket}",
    ]
    for sample in samples:
        redacted = mask_text(sample)
        assert master not in redacted
        assert ticket not in redacted
        assert "***" in redacted

    with caplog.at_level("INFO", logger="assembly"):
        logger.info(
            "desktop auth debug header X-Assembly-Token: %s ticket=%s", master, ticket
        )

    combined = "\n".join(record.getMessage() for record in caplog.records)
    assert master not in combined
    assert ticket not in combined
    assert "***" in combined

    # Bare master token in Git context must still be masked by exact master-token
    # registration (the generic hex pattern preserves Git object IDs).
    git_context_master = mask_text(f"git log commit {master} deployed")
    assert master not in git_context_master
    assert "***" in git_context_master

    unrelated_sha = secrets.token_hex(32)
    assert unrelated_sha in mask_text(f"git log commit {unrelated_sha} deployed")


def test_desktop_health_identity_challenge_proof(
    desktop_mode: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    master = secrets.token_hex(32)
    configure_desktop_token(master)
    client = TestClient(app)
    nonce = secrets.token_hex(16)
    expected = hmac.new(
        master.encode("utf-8"),
        f"assembly-desktop-identity-v1:{nonce}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()

    resp = client.get("/health", headers={"X-Assembly-Challenge": nonce})
    assert resp.status_code == 200
    assert resp.headers.get("X-Assembly-Identity") == expected

    # Revoking the token or leaving desktop mode omits any identity proof.
    revoke_desktop_token()
    revoked_resp = client.get("/health", headers={"X-Assembly-Challenge": nonce})
    assert "X-Assembly-Identity" not in revoked_resp.headers

    configure_desktop_token(master)
    monkeypatch.setattr(settings, "app_mode", "web")
    web_resp = client.get("/health", headers={"X-Assembly-Challenge": nonce})
    assert "X-Assembly-Identity" not in web_resp.headers


@pytest.mark.asyncio
async def test_lifespan_revokes_desktop_token_even_when_scheduler_stop_fails(
    desktop_mode: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    from src.main import lifespan

    master = secrets.token_hex(32)
    configure_desktop_token(master)
    monkeypatch.setattr(settings, "quota_salt", settings.quota_salt)
    monkeypatch.setenv("QUOTA_SALT", "test-lifespan-salt")

    async def _boom(self) -> None:
        raise RuntimeError("scheduler stop failure")

    with (
        patch("src.providers.freshness.FreshnessScheduler.start"),
        patch("src.providers.freshness.FreshnessScheduler.stop", new=_boom),
    ):
        with pytest.raises(RuntimeError, match="scheduler stop failure"):
            async with lifespan(app):
                assert settings.desktop_token == master

    # Desktop token must still be revoked even though scheduler.stop() raised.
    assert settings.desktop_token == ""
    assert active_ticket_count() == 0


def _format_startup_timeout_diagnostic(
    stdout_lines: list[str], stderr_lines: list[str], token: str
) -> str:
    """Format startup timeout diagnostics with the desktop token redacted."""
    stdout_text = "".join(list(stdout_lines))
    stderr_text = "".join(list(stderr_lines))
    if token:
        stdout_text = stdout_text.replace(token, "[REDACTED]")
        stderr_text = stderr_text.replace(token, "[REDACTED]")
    return f"Did not receive ASSEMBLY_PORT. stdout={stdout_text} stderr={stderr_text}"


def test_startup_timeout_diagnostic_redacts_token() -> None:
    token = "secret-desktop-token-value"
    stdout_lines = [f"booting with {token}\n"]
    stderr_lines = [f"error mentioning {token}\n"]

    diagnostic = _format_startup_timeout_diagnostic(stdout_lines, stderr_lines, token)

    assert token not in diagnostic
    assert "[REDACTED]" in diagnostic
    assert token in "".join(stdout_lines)
    assert token in "".join(stderr_lines)


def test_subprocess_desktop_stdin_handoff_no_stdout_or_stderr_leak() -> None:
    """Spawn `python -m src.main --token-stdin` and verify no token leaks to stdout/stderr."""
    import http.client
    import urllib.error
    import urllib.request

    token = secrets.token_hex(32)
    env = os.environ.copy()
    env["APP_MODE"] = "desktop"
    env["QUOTA_SALT"] = "test-desktop-stdin-salt"
    env["PYTHONUNBUFFERED"] = "1"

    proc = subprocess.Popen(
        [sys.executable, "-m", "src.main", "--token-stdin"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )

    stdout_lines: list[str] = []
    stderr_lines: list[str] = []
    port_holder: dict[str, int | None] = {"port": None}
    port_ready = threading.Event()

    def _drain_stdout() -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            stdout_lines.append(line)
            if port_holder["port"] is None and line.startswith("ASSEMBLY_PORT="):
                port_holder["port"] = int(line.split("=", 1)[1].strip())
                port_ready.set()

    def _drain_stderr() -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            stderr_lines.append(line)

    stdout_thread = threading.Thread(target=_drain_stdout, daemon=True)
    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)

    try:
        assert proc.stdin is not None
        stdout_thread.start()
        stderr_thread.start()

        proc.stdin.write(f"{token}\n")
        proc.stdin.flush()
        proc.stdin.close()

        deadline = time.time() + 15
        remaining = max(0.1, deadline - time.time())
        assert port_ready.wait(timeout=remaining), _format_startup_timeout_diagnostic(
            stdout_lines, stderr_lines, token
        )
        port = port_holder["port"]
        assert port is not None

        # Wait until loopback /health responds AND returns a valid HMAC identity proof.
        challenge = secrets.token_hex(16)
        expected_proof = hmac.new(
            token.encode("utf-8"),
            f"assembly-desktop-identity-v1:{challenge}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        health_ok = False
        while time.time() < deadline:
            try:
                health_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/health",
                    headers={"X-Assembly-Challenge": challenge},
                )
                with urllib.request.urlopen(health_req, timeout=1) as resp:
                    if (
                        resp.status == 200
                        and resp.headers.get("X-Assembly-Identity") == expected_proof
                    ):
                        health_ok = True
                        break
            except Exception:
                time.sleep(0.15)
        assert health_ok, "Desktop sidecar did not become healthy with identity proof"

        # Unauthenticated request must fail with 401.
        with pytest.raises(urllib.error.HTTPError) as unauth_err:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/api/catalog", timeout=2)
        assert unauth_err.value.code == 401

        # Authenticated request with stdin-provisioned token succeeds.
        authed_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/catalog",
            headers={"X-Assembly-Token": token},
        )
        with urllib.request.urlopen(authed_req, timeout=2) as resp:
            assert resp.status == 200

        # HTTP/1.1 keep-alive peer verification (/health HMAC proof followed by /api/catalog
        # on the exact same TCP socket) must succeed against real Uvicorn.
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            conn.request(
                "GET",
                "/health",
                headers={
                    "Connection": "keep-alive",
                    "X-Assembly-Challenge": challenge,
                },
            )
            health_res = conn.getresponse()
            health_res.read()
            assert health_res.status == 200
            assert health_res.getheader("X-Assembly-Identity") == expected_proof
            first_sock = conn.sock
            assert first_sock is not None

            conn.request(
                "GET",
                "/api/catalog",
                headers={
                    "Connection": "close",
                    "X-Assembly-Token": token,
                },
            )
            assert conn.sock is first_sock
            catalog_res = conn.getresponse()
            catalog_res.read()
            assert catalog_res.status == 200
        finally:
            conn.close()

        # Graceful cooperative shutdown returns HTTP 200 cleanly (Windows & POSIX).
        shutdown_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/shutdown",
            method="POST",
            headers={"X-Assembly-Token": token},
        )
        with urllib.request.urlopen(shutdown_req, timeout=2) as resp:
            assert resp.status == 200

        proc.wait(timeout=10)
        stdout_thread.join(timeout=5)
        stderr_thread.join(timeout=5)

        full_stdout = "".join(stdout_lines)
        full_stderr = "".join(stderr_lines)
        assert "ASSEMBLY_TOKEN=" not in full_stdout
        assert token not in full_stdout
        assert token not in full_stderr
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None and not pipe.closed:
                pipe.close()
        stdout_thread.join(timeout=2)
        stderr_thread.join(timeout=2)
