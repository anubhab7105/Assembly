from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.core.config import Settings, settings
from src.main import app, configure_cors, desktop_token_middleware


@pytest.fixture
def desktop_mode():
    original_mode = settings.app_mode
    settings.app_mode = "desktop"
    yield
    settings.app_mode = original_mode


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
    with patch("os.kill") as mock_kill:
        response = client.post(
            "/shutdown", headers={"X-Assembly-Token": settings.desktop_token}
        )
        assert response.status_code == 200
        mock_kill.assert_called_once()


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
