"""Automatic key-verification lifecycle tests (issue #39 scope B.2/B.4).

All offline: `verify_provider_key` is stubbed at module scope, the
keystore is a dict-backed fake, and the rate limiter is a no-op so tests
stay deterministic. A sentinel fake key must never appear in any
response body.
"""

import logging
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import src.api.keys as keys_mod
from src.api.keys import KeyTestResponse
from src.core.config import settings

#: Providers the fake catalog knows about.
CATALOG_PROVIDERS = ["groq", "openrouter", "gemini", "mistral", "nvidia"]


class _FakeCatalog:
    """Minimal catalog stand-in: membership checks on provider ids."""

    def __init__(self, provider_ids: list[str]) -> None:
        self.providers: dict[str, Any] = {pid: object() for pid in provider_ids}


class FakeKeyStore:
    """Dict-backed keystore stub (str keys; enough for the API surface)."""

    def __init__(self) -> None:
        self._keys: dict[str, str] = {}

    def get_keys(self) -> dict[str, str]:
        return dict(self._keys)

    def set_key(self, provider: str, key: str) -> None:
        self._keys[provider] = key

    def has(self, provider: str) -> bool:
        return provider in self._keys

    def delete(self, provider: str) -> None:
        self._keys.pop(provider, None)

    def clear(self) -> None:
        self._keys.clear()


def _ok(provider: str) -> KeyTestResponse:
    return KeyTestResponse(provider=provider, valid=True, rate_limited=False)


def _bad(provider: str) -> KeyTestResponse:
    return KeyTestResponse(
        provider=provider,
        valid=False,
        rate_limited=False,
        error_code="auth_error",
        message="Key was rejected.",
    )


@pytest.fixture()
def fake_store() -> FakeKeyStore:
    return FakeKeyStore()


@pytest.fixture()
def verify_calls(monkeypatch) -> list[tuple[str, str]]:
    """Stub verify_provider_key, recording (provider, key) for inspection."""
    calls: list[tuple[str, str]] = []

    async def _fake(provider: str, key: str, **_: Any) -> KeyTestResponse:
        calls.append((provider, key))
        return _ok(provider)

    monkeypatch.setattr(keys_mod, "verify_provider_key", _fake)
    return calls


@pytest.fixture()
def desktop_client(
    monkeypatch: pytest.MonkeyPatch, fake_store: FakeKeyStore
) -> TestClient:
    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: fake_store)
    monkeypatch.setattr(
        keys_mod, "load_models_config", lambda: _FakeCatalog(CATALOG_PROVIDERS)
    )

    async def _no_limit(*_: Any, **__: Any) -> None:
        return None

    monkeypatch.setattr(keys_mod, "check_rate_limit", _no_limit)
    app = FastAPI()
    app.include_router(keys_mod.router)
    return TestClient(app)


# ── Auto-verify on save ─────────────────────────────────────────────


def test_save_auto_verifies_and_returns_result(
    desktop_client: TestClient, fake_store: FakeKeyStore, verify_calls, fake_key: str
) -> None:
    """Saving a key verifies it inline — no separate Test action."""
    response = desktop_client.post(
        "/api/keys", json={"provider": "groq", "key": fake_key}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["masked_key"] == "***"
    assert body["verification"]["valid"] is True
    assert verify_calls == [("groq", fake_key)]
    assert fake_store.get_keys()["groq"] == fake_key
    assert fake_key not in response.text


def test_save_with_failing_verification_still_stores(
    desktop_client: TestClient, fake_store: FakeKeyStore, monkeypatch, fake_key: str
) -> None:
    """An invalid key is reported but never lost."""

    async def _rejected(provider: str, key: str, **_: Any) -> KeyTestResponse:
        return _bad(provider)

    monkeypatch.setattr(keys_mod, "verify_provider_key", _rejected)
    response = desktop_client.post(
        "/api/keys", json={"provider": "groq", "key": fake_key}
    )
    assert response.status_code == 200
    assert response.json()["verification"]["valid"] is False
    assert fake_store.get_keys()["groq"] == fake_key


def test_save_survives_verification_crash(
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    monkeypatch,
    fake_key: str,
    caplog,
) -> None:
    """An unexpected verification error degrades, never loses the key —
    and the sentinel never leaks into logs, storage, or the response."""

    async def _boom(provider: str, key: str, **_: Any) -> KeyTestResponse:
        raise RuntimeError("probe exploded")

    monkeypatch.setattr(keys_mod, "verify_provider_key", _boom)
    with caplog.at_level(logging.INFO, logger="assembly"):
        response = desktop_client.post(
            "/api/keys", json={"provider": "groq", "key": fake_key}
        )
    assert response.status_code == 200
    assert response.json()["verification"] is None
    assert fake_store.get_keys()["groq"] == fake_key
    # Key-leak scan: the failure path logs context, never key material.
    assert fake_key not in caplog.text
    assert fake_key not in response.text


def test_save_unknown_provider_is_rejected_before_side_effects(
    desktop_client: TestClient, fake_store: FakeKeyStore, fake_key: str
) -> None:
    """Unknown providers 404 before the key is stored or probed."""
    response = desktop_client.post(
        "/api/keys", json={"provider": "not-in-catalog", "key": fake_key}
    )
    assert response.status_code == 404
    assert "not-in-catalog" in response.json()["detail"]
    assert "not-in-catalog" not in fake_store.get_keys()


def test_replacing_a_key_re_verifies_the_latest_value(
    desktop_client: TestClient, fake_store: FakeKeyStore, verify_calls, fake_key: str
) -> None:
    """Key update re-runs verification against the newest value."""
    # Low-entropy fake fixture, not a credential; the inline allow keeps
    # gitleaks from misreading this obviously-fake test value as a secret.
    second_key = "second-fake-key-aaaa-bbbb-cccc"  # gitleaks:allow
    desktop_client.post("/api/keys", json={"provider": "groq", "key": fake_key})
    desktop_client.post("/api/keys", json={"provider": "groq", "key": second_key})
    assert verify_calls == [("groq", fake_key), ("groq", second_key)]
    assert fake_store.get_keys()["groq"] == second_key
    assert fake_key not in desktop_client.get("/api/keys").text


# ── Manual re-verify (one provider) ───────────────────────────────────


def test_verify_stored_key_reports_result_without_echoing_key(
    desktop_client: TestClient, verify_calls, fake_key: str
) -> None:
    """Retry path re-checks the stored credential and returns the result."""
    desktop_client.post("/api/keys", json={"provider": "groq", "key": fake_key})
    verify_calls.clear()
    response = desktop_client.post("/api/keys/groq/verify")
    assert response.status_code == 200
    assert response.json()["valid"] is True
    assert verify_calls == [("groq", fake_key)]
    assert fake_key not in response.text


def test_verify_without_stored_key_is_404(desktop_client: TestClient) -> None:
    response = desktop_client.post("/api/keys/groq/verify")
    assert response.status_code == 404
    assert "No stored key" in response.json()["detail"]


def test_verify_after_delete_is_404(
    desktop_client: TestClient, fake_store: FakeKeyStore, fake_key: str
) -> None:
    """Removing the key invalidates re-verification (per-key isolation)."""
    desktop_client.post("/api/keys", json={"provider": "groq", "key": fake_key})
    fake_store.delete("groq")
    assert desktop_client.post("/api/keys/groq/verify").status_code == 404


# ── Verify-all ───────────────────────────────────────────────────────


def test_verify_all_checks_stored_keys_and_reports_skipped(
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    verify_calls,
    fake_key: str,
) -> None:
    """Every stored key is checked; catalog providers without keys are
    reported in ``skipped`` rather than silently ignored."""
    fake_store.set_key("groq", fake_key)
    fake_store.set_key("openrouter", "sk-test-OTHER-KEY-0000000000")
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    body = response.json()
    checked = sorted(r["provider"] for r in body["results"])
    assert checked == ["groq", "openrouter"]
    assert all(r["valid"] is True for r in body["results"])
    # Every catalog provider without a stored key is surfaced as skipped.
    assert body["skipped"] == ["gemini", "mistral", "nvidia"]
    assert fake_key not in response.text


@pytest.mark.asyncio
async def test_verify_all_bounds_concurrency(
    monkeypatch: pytest.MonkeyPatch, fake_store: FakeKeyStore
) -> None:
    """The sweep runs providers in parallel but never all at once."""
    import asyncio

    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: fake_store)
    monkeypatch.setattr(
        keys_mod, "load_models_config", lambda: _FakeCatalog(CATALOG_PROVIDERS)
    )

    async def _no_limit(*_: Any, **__: Any) -> None:
        return None

    monkeypatch.setattr(keys_mod, "check_rate_limit", _no_limit)

    active = 0
    max_active = 0

    async def _slow(provider: str, key: str, **_: Any) -> KeyTestResponse:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0)
        active -= 1
        return _ok(provider)

    monkeypatch.setattr(keys_mod, "verify_provider_key", _slow)
    for pid in CATALOG_PROVIDERS:
        fake_store.set_key(pid, f"sk-test-{pid}-KEY-0000000000")

    app = FastAPI()
    app.include_router(keys_mod.router)
    client = TestClient(app)
    body = client.post("/api/keys/verify-all").json()

    assert len(body["results"]) == len(CATALOG_PROVIDERS)
    assert body["skipped"] == []
    assert max_active <= keys_mod._VERIFY_ALL_CONCURRENCY


@pytest.mark.asyncio
async def test_verify_all_timeout_returns_unreachable_not_500(
    monkeypatch: pytest.MonkeyPatch, fake_store: FakeKeyStore, caplog, fake_key: str
) -> None:
    """A hung provider check surfaces as an unreachable result, never as
    an aborted sweep — and never logs the key it was checking."""
    import asyncio

    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: fake_store)
    monkeypatch.setattr(
        keys_mod, "load_models_config", lambda: _FakeCatalog(CATALOG_PROVIDERS)
    )

    async def _no_limit(*_: Any, **__: Any) -> None:
        return None

    monkeypatch.setattr(keys_mod, "check_rate_limit", _no_limit)
    monkeypatch.setattr(keys_mod, "_VERIFY_ALL_TIMEOUT_SECONDS", 0.01)

    async def _hangs(provider: str, key: str, **_: Any) -> KeyTestResponse:
        await asyncio.sleep(1.0)
        return _ok(provider)

    monkeypatch.setattr(keys_mod, "verify_provider_key", _hangs)
    fake_store.set_key("groq", fake_key)

    app = FastAPI()
    app.include_router(keys_mod.router)
    client = TestClient(app)
    with caplog.at_level(logging.INFO, logger="assembly"):
        response = client.post("/api/keys/verify-all")

    assert response.status_code == 200
    result = response.json()["results"][0]
    assert result["valid"] is False
    assert result["error_code"] == "unreachable"
    # Key-leak scan on the verify-all failure path.
    assert fake_key not in caplog.text
    assert fake_key not in response.text


# ── Catalog unavailable: retryable, never a false "no key" ───────────


def _break_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make load_models_config fail the way a missing models.yaml does."""

    def _broken() -> Any:
        raise FileNotFoundError("models.yaml not found")

    monkeypatch.setattr(keys_mod, "load_models_config", _broken)


def test_save_with_unavailable_catalog_is_rejected_before_storage(
    desktop_client: TestClient, fake_store: FakeKeyStore, monkeypatch, fake_key: str
) -> None:
    """An unreadable catalog must not store an unverifiable key: the
    reject-before-side-effects guarantee holds for catalog failures too."""
    _break_catalog(monkeypatch)
    response = desktop_client.post(
        "/api/keys", json={"provider": "groq", "key": fake_key}
    )
    assert response.status_code == 503
    assert "catalog is unavailable" in response.json()["detail"]
    assert fake_store.get_keys() == {}
    assert fake_key not in response.text


def test_verify_with_unavailable_catalog_is_503_not_false_404(
    desktop_client: TestClient, fake_store: FakeKeyStore, monkeypatch, fake_key: str
) -> None:
    """A stored key must not be misreported as absent just because the
    catalog (which filters the keyring enumeration) is unreadable."""
    fake_store.set_key("groq", fake_key)
    _break_catalog(monkeypatch)
    response = desktop_client.post("/api/keys/groq/verify")
    assert response.status_code == 503
    assert "catalog is unavailable" in response.json()["detail"]


def test_verify_all_with_unavailable_catalog_is_503_not_empty(
    desktop_client: TestClient, fake_store: FakeKeyStore, monkeypatch, fake_key: str
) -> None:
    """Verify-all never claims "nothing stored" while the catalog is
    unreadable — that state is retryable, not empty."""
    fake_store.set_key("groq", fake_key)
    _break_catalog(monkeypatch)
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 503
    assert "catalog is unavailable" in response.json()["detail"]


# ── Mode guards ──────────────────────────────────────────────────────


def test_web_mode_rejects_key_lifecycle_endpoints(
    monkeypatch, fake_store: FakeKeyStore, fake_key: str
) -> None:
    """The stateless web mode never stores keys: all lifecycle endpoints
    answer 400 instead of touching a keyring."""
    monkeypatch.setattr(settings, "app_mode", "web")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: fake_store)

    async def _no_limit(*_: Any, **__: Any) -> None:
        return None

    monkeypatch.setattr(keys_mod, "check_rate_limit", _no_limit)
    app = FastAPI()
    app.include_router(keys_mod.router)
    client = TestClient(app)

    assert (
        client.post("/api/keys", json={"provider": "groq", "key": fake_key}).status_code
        == 400
    )
    assert client.post("/api/keys/groq/verify").status_code == 400
    assert client.post("/api/keys/verify-all").status_code == 400
    assert fake_store.get_keys() == {}
    assert fake_key not in repr(fake_store)
