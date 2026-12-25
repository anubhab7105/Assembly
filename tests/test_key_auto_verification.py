"""Automatic key-verification lifecycle tests (issue #39 scope B.2/B.4).

All offline: `verify_provider_key` is stubbed at module scope, the
keystore is a dict-backed fake, and the rate limiter is a no-op so tests
stay deterministic. A sentinel fake key must never appear in any
response body.
"""

import asyncio
import logging
from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import src.api.keys as keys_mod
from src.api.keys import KeyTestResponse
from src.core.config import settings
from src.core.keystore import CatalogUnavailableError, KeyringAccessError
from src.database.base import Base, get_db
from src.providers.config import load_models_config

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

    def get_key_strict(self, provider: str) -> str | None:
        """Same contract as KeyStore.get_key_strict: None = absent."""
        value = self._keys.get(provider)
        return value or None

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
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    monkeypatch,
    fake_key: str,
    caplog,
) -> None:
    """An invalid key is reported but never lost — and never leaked."""

    async def _rejected(provider: str, key: str, **_: Any) -> KeyTestResponse:
        return _bad(provider)

    monkeypatch.setattr(keys_mod, "verify_provider_key", _rejected)
    with caplog.at_level(logging.INFO, logger="assembly"):
        response = desktop_client.post(
            "/api/keys", json={"provider": "groq", "key": fake_key}
        )
    assert response.status_code == 200
    assert response.json()["verification"]["valid"] is False
    assert fake_store.get_keys()["groq"] == fake_key
    # Key-leak scan: the rejected-key path logs provider state, never the key.
    assert fake_key not in caplog.text
    assert fake_key not in response.text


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


# ── Insecure catalog URLs never receive the key ──────────────────────


def _catalog_with_url(tmp_path: Path, url: str) -> Path:
    """Write a one-provider tmp models.yaml whose base url is controlled."""
    doc: dict[str, Any] = {
        "providers": {
            "groq": {
                "base": "openai-compatible",
                "url": url,
                "enabled": True,
                "quota_source": "https://console.example/limits",
                "quota_last_verified": date.today().isoformat(),
                "models": [
                    {
                        "id": "groq-model",
                        "family": "llama",
                        "roles": ["solver"],
                        "scope": "model",
                        "limits": {
                            "rpm": 30,
                            "rpd": 1000,
                            "tpm": 8000,
                            "context_tokens": 128000,
                        },
                    }
                ],
            }
        }
    }
    path = tmp_path / "models.yaml"
    path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")
    return path


def test_catalog_url_guard_accepts_only_https_or_loopback() -> None:
    """The guard mirrors real transports: HTTPS anywhere, HTTP only for
    loopback (local dev), everything else refused before connecting."""
    assert keys_mod._is_safe_catalog_url("https://api.groq.com/openai/v1") is True
    assert keys_mod._is_safe_catalog_url("http://127.0.0.1:9/v1") is True
    assert keys_mod._is_safe_catalog_url("http://localhost:8000/v1") is True
    assert keys_mod._is_safe_catalog_url("http://[::1]:9/v1") is True
    assert keys_mod._is_safe_catalog_url("http://remote.example/v1") is False
    assert keys_mod._is_safe_catalog_url("ftp://api.example/v1") is False
    assert keys_mod._is_safe_catalog_url("") is False
    assert keys_mod._is_safe_catalog_url("not a url") is False


def test_insecure_catalog_url_never_receives_the_key(
    tmp_path: Path,
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """A remote cleartext catalog URL must fail closed before any
    transport. respx asserts the request is never dispatched: without
    the URL guard the probe would reach this mock (leaking the Bearer
    key over cleartext transport) and the assertions below fail."""
    import respx

    config = load_models_config(_catalog_with_url(tmp_path, "http://remote.example/v1"))
    monkeypatch.setattr(keys_mod, "load_models_config", lambda: config)
    with respx.mock:
        route = respx.get("http://remote.example/v1/models")
        response = desktop_client.post(
            "/api/keys", json={"provider": "groq", "key": fake_key}
        )
        assert route.called is False
    assert response.status_code == 200
    body = response.json()
    assert body["verification"]["error_code"] == "unreachable"
    assert body["verification"]["valid"] is False
    # Store-first still holds: a retryable check never loses the key.
    assert fake_store.get_keys()["groq"] == fake_key
    assert fake_key not in response.text


def test_malformed_catalog_url_is_unreachable_not_500(
    tmp_path: Path,
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """A catalog URL too malformed to re-parse (`http://[invalid/v1`) is
    rejected by the guard and must still report unreachable — the host
    extraction for the log line must never raise out of the handler."""

    config = load_models_config(_catalog_with_url(tmp_path, "http://[invalid/v1"))
    monkeypatch.setattr(keys_mod, "load_models_config", lambda: config)
    response = desktop_client.post(
        "/api/keys", json={"provider": "groq", "key": fake_key}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["verification"]["error_code"] == "unreachable"
    assert body["verification"]["valid"] is False
    assert fake_store.get_keys()["groq"] == fake_key
    assert fake_key not in response.text


# ── Unreadable catalog variants stay retryable ────────────────────────


def test_locked_catalog_permission_error_is_503_not_500(
    desktop_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A locked models.yaml (PermissionError) answers the same retryable
    503 as a missing file — not an unhandled 500."""

    def _locked() -> Any:
        raise PermissionError("models.yaml locked by another process")

    monkeypatch.setattr(keys_mod, "load_models_config", _locked)
    response = desktop_client.post("/api/keys/groq/verify")
    assert response.status_code == 503
    assert "catalog is unavailable" in response.json()["detail"]


# ── Review round: credential freshness, destination revalidation, ────
# ── keyring failure honesty, and DB-write leak scans ──────────────────


@pytest.fixture()
def desktop_app_with_db(
    monkeypatch: pytest.MonkeyPatch, fake_store: FakeKeyStore
) -> tuple[FastAPI, Any]:
    """Desktop app with a real in-memory SQLite database bound, so DB
    leak scans have actual tables to inspect."""
    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: fake_store)
    monkeypatch.setattr(
        keys_mod, "load_models_config", lambda: _FakeCatalog(CATALOG_PROVIDERS)
    )

    async def _no_limit(*_: Any, **__: Any) -> None:
        return None

    monkeypatch.setattr(keys_mod, "check_rate_limit", _no_limit)
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    app = FastAPI()
    app.include_router(keys_mod.router)

    def _db() -> Any:
        session = sessionmaker(bind=engine)()
        try:
            yield session
        finally:
            session.close()

    app.dependency_overrides[get_db] = _db
    return app, engine


def test_failure_paths_write_no_key_to_any_database_row(
    monkeypatch: pytest.MonkeyPatch,
    desktop_app_with_db: tuple[FastAPI, Any],
    fake_store: FakeKeyStore,
    fake_key: str,
    caplog,
) -> None:
    """Issue #39 review: leak assertions must cover DB writes too. After
    a save whose verification crashes and a verify-all sweep whose
    provider probe fails, no row in any table holds the raw key — and
    the sentinel appears in neither the logs nor the responses."""
    app, engine = desktop_app_with_db

    async def _crashing(provider: str, key: str, **_: Any) -> KeyTestResponse:
        raise RuntimeError("probe exploded")

    monkeypatch.setattr(keys_mod, "verify_provider_key", _crashing)
    with caplog.at_level(logging.INFO, logger="assembly"):
        with TestClient(app) as client:
            save = client.post("/api/keys", json={"provider": "groq", "key": fake_key})
            assert save.status_code == 200
            assert fake_key not in save.text
            sweep = client.post("/api/keys/verify-all")
            assert sweep.status_code == 200
            assert fake_key not in sweep.text

    hits: list[str] = []
    with engine.connect() as conn:
        for table in Base.metadata.sorted_tables:
            for row in conn.execute(select(table)):
                for column, value in zip(table.columns.keys(), row, strict=True):
                    if fake_key in str(value):
                        hits.append(f"{table.name}.{column}")
    assert hits == []
    # Key-leak scan: the failure paths log context, never key material.
    assert fake_key not in caplog.text
    # Store-first still holds: the key lives only in the (fake) keyring.
    assert fake_store.get_keys()["groq"] == fake_key


def test_locked_keyring_is_503_not_false_404(
    desktop_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unreadable OS keyring must answer a retryable 503 — never the
    misleading "no stored key" 404 (issue #39 review)."""

    class _LockedStore(FakeKeyStore):
        def get_key_strict(self, provider: str) -> str | None:
            raise KeyringAccessError("OS keyring is locked")

    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _LockedStore())
    response = desktop_client.post("/api/keys/groq/verify")
    assert response.status_code == 503
    assert "keyring" in response.json()["detail"].lower()


# ── Review round: stale-credential and destination revalidation ──────


def test_verify_all_re_reads_replaced_key_at_task_time(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """A key replaced while the sweep is queued must be verified by its
    latest value, never the one snapshotted at dispatch (issue #39
    review: queued tasks must not act on stale credentials)."""

    class _SwappingStore(FakeKeyStore):
        """Enumeration sees the OLD key; execution-time read sees the
        NEW key — exactly a replace-during-sweep."""

        def __init__(self) -> None:
            super().__init__()
            self._keys["groq"] = "sk-OLD-REPLACED-MEANWHILE"

        def get_key_strict(self, provider: str) -> str | None:
            return "sk-NEW-CURRENT-VALUE" if provider == "groq" else None

    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _SwappingStore())
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert verify_calls == [("groq", "sk-NEW-CURRENT-VALUE")]
    assert "sk-OLD-REPLACED-MEANWHILE" not in response.text


def test_verify_all_skips_key_removed_mid_sweep(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """A key deleted while its task was queued sends nothing at all —
    no credential leaves the machine and the report says why."""

    class _VanishingStore(FakeKeyStore):
        """Enumeration (first read) sees the key; the execution-time
        re-read does not — exactly a delete-during-sweep."""

        def __init__(self) -> None:
            super().__init__()
            self._reads = 0
            self._keys["groq"] = "sk-DELETED-BEFORE-DISPATCH"

        def get_key_strict(self, provider: str) -> str | None:
            if provider != "groq":
                return None
            self._reads += 1
            if self._reads == 1:
                return "sk-DELETED-BEFORE-DISPATCH"
            return None  # deleted between enumeration and execution

    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _VanishingStore())
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert verify_calls == []  # nothing was dispatched
    assert "removed during the sweep" in response.text
    assert "sk-DELETED-BEFORE-DISPATCH" not in response.text


def test_verify_all_locked_keyring_is_503_not_silent_skip(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """A locked OS keyring during verify-all enumeration answers a
    retryable 503 — never a misleading 200 that silently reports every
    stored key as skipped (issue #39 review: strict enumeration)."""

    class _LockedAllStore(FakeKeyStore):
        def get_key_strict(self, provider: str) -> str | None:
            raise KeyringAccessError("OS keyring is locked")

    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _LockedAllStore())
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 503
    assert verify_calls == []  # no credential left the machine


def test_verify_all_revalidates_catalog_before_sending_credentials(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_store: FakeKeyStore,
    verify_calls: list[tuple[str, str]],
) -> None:
    """A provider removed from the catalog between dispatch and task
    execution is never probed with the stored credential (issue #39
    review: destination revalidation)."""
    fake_store.set_key("groq", "sk-KEEP-ME")
    fake_store.set_key("gemini", "sk-REMOVED-PROVIDER")

    # First load (sweep start) knows both providers; every later load
    # (inside the queued task) no longer knows gemini.
    remaining = ["groq", "openrouter", "mistral", "nvidia"]
    calls = {"count": 0}

    def _shrinking() -> Any:
        calls["count"] += 1
        providers = CATALOG_PROVIDERS if calls["count"] == 1 else remaining
        return _FakeCatalog(providers)

    monkeypatch.setattr(keys_mod, "load_models_config", _shrinking)
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert [pid for pid, _ in verify_calls] == ["groq"]
    assert "no longer in the catalog" in response.text
    assert "sk-REMOVED-PROVIDER" not in response.text


# ── Review round 2 (PR #207): destination binding + deletion honesty ──


class _FakeSpec:
    """Catalog provider-spec stand-in with a transport destination."""

    def __init__(self, base: str = "openai-compatible", url: str | None = None) -> None:
        self.base = base
        self.url = url


class _DestinationCatalog:
    """Catalog stand-in whose specs expose base/url like ProviderSpec."""

    def __init__(self, specs: dict[str, _FakeSpec]) -> None:
        self.providers = specs


def test_verify_all_rejects_destination_change_mid_sweep(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """A provider whose catalog URL changes between dispatch and task
    execution is never probed: the stored credential stays on the machine
    and the report says why (PR #207 review: destination binding)."""

    class _GuardedStore(FakeKeyStore):
        def __init__(self) -> None:
            super().__init__()
            self._keys["groq"] = "sk-DESTINATION-GUARD"

    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _GuardedStore())

    validated = _DestinationCatalog(
        {"groq": _FakeSpec(url="https://validated-origin.example/v1")}
    )
    redirected = _DestinationCatalog(
        {"groq": _FakeSpec(url="https://different-origin.example/v1")}
    )
    loads = {"count": 0}

    def _swapping() -> Any:
        loads["count"] += 1
        return validated if loads["count"] == 1 else redirected

    monkeypatch.setattr(keys_mod, "load_models_config", _swapping)
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert verify_calls == []  # no credential left the machine
    assert "destination changed" in response.text
    assert "sk-DESTINATION-GUARD" not in response.text


def test_verify_all_dispatches_when_destination_is_unchanged(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """Sanity: an unchanged catalog destination still dispatches the check
    through the destination-binding path (PR #207 review)."""

    class _StableStore(FakeKeyStore):
        def __init__(self) -> None:
            super().__init__()
            self._keys["groq"] = "sk-SAME-DESTINATION"

    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _StableStore())
    stable = _DestinationCatalog(
        {"groq": _FakeSpec(url="https://stable-origin.example/v1")}
    )
    monkeypatch.setattr(keys_mod, "load_models_config", lambda: stable)
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert verify_calls == [("groq", "sk-SAME-DESTINATION")]


def test_delete_key_keyring_failure_is_503_not_false_success(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A keyring that fails mid-delete must not answer success while the
    key may still exist (PR #207 review: deletion honesty)."""

    class _FailingDeleteStore(FakeKeyStore):
        def delete_strict(self, provider: str) -> None:
            raise KeyringAccessError("OS keyring is locked")

    store = _FailingDeleteStore()
    store.set_key("groq", "sk-STILL-STORED")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    response = desktop_client.delete("/api/keys/groq")
    assert response.status_code == 503
    assert "may still be stored" in response.json()["detail"]
    assert store.has("groq")  # nothing was lost, nothing was claimed gone
    assert "sk-STILL-STORED" not in response.text


def test_delete_key_succeeds_via_strict_delete(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A strict store that can delete answers 200 and the key is gone."""

    class _StrictFakeStore(FakeKeyStore):
        def delete_strict(self, provider: str) -> None:
            self._keys.pop(provider, None)

    store = _StrictFakeStore()
    store.set_key("groq", "sk-DELETE-ME")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    response = desktop_client.delete("/api/keys/groq")
    assert response.status_code == 200
    assert response.json() == {"detail": "Key deleted"}
    assert not store.has("groq")
    assert "sk-DELETE-ME" not in response.text


def test_delete_all_keys_keyring_failure_is_503_not_false_success(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A keyring that fails while clearing must not claim every key is
    gone (PR #207 review: deletion honesty)."""

    class _FailingClearStore(FakeKeyStore):
        def clear(self) -> None:
            raise KeyringAccessError("OS keyring is locked")

    store = _FailingClearStore()
    store.set_key("groq", "sk-STILL-STORED")
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    response = desktop_client.delete("/api/keys")
    assert response.status_code == 503
    assert "may still be stored" in response.json()["detail"]
    assert store.has("groq")
    assert "sk-STILL-STORED" not in response.text


# ── CodeRabbit round 3: backend identity, per-step authority, pair binding


def test_empty_key_save_reports_keyring_failure_as_503(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """An empty-key save is the legacy clear form: a keyring that fails the
    removal must answer 503, never acknowledge success while the key may
    still be stored (CodeRabbit round 3)."""

    class _StrictFailingStore(FakeKeyStore):
        def delete_strict(self, provider: str) -> None:
            raise KeyringAccessError("OS keyring is locked")

    store = _StrictFailingStore()
    store.set_key("groq", fake_key)
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    response = desktop_client.post("/api/keys", json={"provider": "groq", "key": ""})
    assert response.status_code == 503
    assert "may still be stored" in response.json()["detail"]
    assert store.has("groq")  # nothing was lost, nothing was claimed gone
    assert fake_key not in response.text


def test_empty_key_save_removes_stored_key(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """An empty-key save with a healthy strict store removes the entry
    instead of storing an empty string over it."""

    class _StrictStore(FakeKeyStore):
        def delete_strict(self, provider: str) -> None:
            self._keys.pop(provider, None)

    store = _StrictStore()
    store.set_key("groq", fake_key)
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    response = desktop_client.post("/api/keys", json={"provider": "groq", "key": "   "})
    assert response.status_code == 200
    # ``verification`` is always present and None on the empty-key path:
    # there is no key to verify, and the docstring contract on
    # KeySaveResponse documents exactly this shape.
    assert response.json() == {
        "provider": "groq",
        "masked_key": "***",
        "verification": None,
    }
    assert not store.has("groq")
    assert fake_key not in response.text


def test_huggingface_probes_stop_when_authorization_lapses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hugging Face per-model probes are gated: once the stored credential
    is replaced/removed locally, no further probe is sent and the response
    says the remaining checks were skipped (CodeRabbit round 3)."""
    from types import SimpleNamespace

    probes: list[str] = []

    class _Model:
        def __init__(self, model_id: str) -> None:
            self.id = model_id

    class _HFSpec:
        base = "huggingface"
        enabled = True
        models = [_Model("m1"), _Model("m2"), _Model("m3")]

    class _HFCatalog:
        def __init__(self) -> None:
            self.providers = {"huggingface": _HFSpec()}

    async def _fake_probe(provider: str, model: str, key: str) -> Any:
        probes.append(model)
        return SimpleNamespace(
            valid=True,
            error_code=None,
            model_available=True,
            available_models=[],
            verification=None,
            message="ok",
        )

    gates = {"n": 0}

    async def _authorize() -> bool:
        gates["n"] += 1
        return False  # credential changed right after the first probe

    monkeypatch.setattr(keys_mod, "_test_huggingface", _fake_probe)
    result = asyncio.run(
        keys_mod.verify_provider_key(
            "huggingface",
            "sk-HF-SWAPPED",
            catalog=_HFCatalog(),
            authorize=_authorize,
        )
    )
    assert probes == ["m1"]  # the follow-up probes never ran
    assert gates["n"] == 1
    assert result.valid is True
    assert "skipped" in (result.message or "")
    assert result.verification is None


def test_openrouter_metadata_skipped_when_authorization_lapses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The OpenRouter key-metadata follow-up is gated the same way: once
    authorization lapses the stored credential is never sent again and the
    list result stands without key metadata (CodeRabbit round 3)."""

    metadata_calls: list[str] = []

    class _Model:
        def __init__(self, model_id: str) -> None:
            self.id = model_id

    class _ORSpec:
        base = "openai-compatible"
        enabled = True
        url = "https://openrouter.example/api/v1"
        headers: dict[str, str] = {}
        models = [_Model("openrouter/free")]

    class _ORCatalog:
        def __init__(self) -> None:
            self.providers = {"openrouter": _ORSpec()}

    async def _fake_list(url: str, key: str, headers: dict) -> Any:
        return 200, ["openrouter/free"], False, {}, {}

    async def _fake_key_info(key: str) -> Any:
        metadata_calls.append(key)
        return 200, {}

    async def _never() -> bool:
        return False

    monkeypatch.setattr(keys_mod, "_list_openai", _fake_list)
    monkeypatch.setattr(keys_mod, "_openrouter_key_info", _fake_key_info)
    monkeypatch.setattr(
        keys_mod, "_build_key_metadata_verification", lambda *a, **k: None
    )
    result = asyncio.run(
        keys_mod.verify_provider_key(
            "openrouter",
            "sk-OR-SWAPPED",
            catalog=_ORCatalog(),
            authorize=_never,
        )
    )
    assert metadata_calls == []  # the metadata request never carried the key
    assert result.valid is True


def test_verify_all_rejects_key_swapped_mid_sweep(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """A stored key replaced between enumeration and task execution is
    never sent: the sweep binds the exact (credential, destination) pair,
    not the destination alone (CodeRabbit round 3)."""

    class _ReplacingStore(FakeKeyStore):
        def __init__(self) -> None:
            super().__init__()
            self._reads = 0

        def get_key_strict(self, provider: str) -> str | None:
            if provider != "groq":
                return None
            self._reads += 1
            return "sk-ENUMERATED-OLD" if self._reads == 1 else "sk-REPLACED-NEW"

    keys_mod._VALIDATED_PAIRS.clear()
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _ReplacingStore())
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert verify_calls == []  # no credential left the machine
    assert "Stored key changed" in response.text
    assert "sk-REPLACED-NEW" not in response.text
    assert "sk-ENUMERATED-OLD" not in response.text


def test_verify_all_dispatches_pair_validated_by_later_save(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """No over-blocking: when a later save request itself validated the
    replacement (key, destination) pair, a queued sweep task may verify
    the replacement key (CodeRabbit round 3)."""

    class _ReplacingStore(FakeKeyStore):
        def __init__(self) -> None:
            super().__init__()
            self._reads = 0

        def get_key_strict(self, provider: str) -> str | None:
            if provider != "groq":
                return None
            self._reads += 1
            return "sk-ENUMERATED-OLD" if self._reads == 1 else "sk-SAVED-NEW"

    keys_mod._VALIDATED_PAIRS.clear()
    store = _ReplacingStore()
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    # The save validates and records the new pair (auto-verify is stubbed
    # to succeed by the verify_calls fixture).
    saved = desktop_client.post(
        "/api/keys", json={"provider": "groq", "key": "sk-SAVED-NEW"}
    )
    assert saved.status_code == 200
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert verify_calls[-1] == ("groq", "sk-SAVED-NEW")  # the sweep ran it
    assert "sk-ENUMERATED-OLD" not in response.text


def test_verify_all_rejects_backend_identity_change_mid_sweep(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
) -> None:
    """A provider id whose *backend* changes mid-sweep (e.g. google-genai
    repointed at the huggingface base — both catalog URLs are None) is
    never probed: the binding covers the backend identity, not just the
    URL, so ``None == None`` can never smuggle a backend swap through
    (CodeRabbit round 3)."""

    class _BackendSwapStore(FakeKeyStore):
        def __init__(self) -> None:
            super().__init__()
            self._keys["groq"] = "sk-BACKEND-SWAP-GUARD"

    keys_mod._VALIDATED_PAIRS.clear()
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: _BackendSwapStore())

    validated = _DestinationCatalog({"groq": _FakeSpec(base="google-genai")})
    swapped = _DestinationCatalog({"groq": _FakeSpec(base="huggingface")})
    loads = {"count": 0}

    def _swapping() -> Any:
        loads["count"] += 1
        return validated if loads["count"] == 1 else swapped

    monkeypatch.setattr(keys_mod, "load_models_config", _swapping)
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200
    assert verify_calls == []  # no credential left the machine
    assert "destination changed" in response.text
    assert "sk-BACKEND-SWAP-GUARD" not in response.text


def test_delete_all_keys_catalog_unavailable_is_503(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """A bulk delete that cannot even enumerate the keyring (unreadable
    catalog) answers a retryable 503 — never "All keys deleted" over an
    unknown keyring — and diagnoses the *catalog*, not the keyring, so
    users repair the right thing (PR #207 codex review)."""

    class _CatalogDownStore(FakeKeyStore):
        def clear_strict(self) -> None:
            raise CatalogUnavailableError(
                "Provider catalog unavailable; stored keys could not be "
                "enumerated for deletion"
            )

    keys_mod._VALIDATED_PAIRS.clear()
    store = _CatalogDownStore()
    store.set_key("groq", fake_key)
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    response = desktop_client.delete("/api/keys")
    assert response.status_code == 503
    detail = response.json()["detail"]
    assert "server catalog is unavailable" in detail
    # The wrong diagnosis (keyring) must not be reported for a catalog fault.
    assert "keyring" not in detail.lower()
    assert "may still be stored" not in detail
    assert store.has("groq")
    assert fake_key not in response.text


def test_delete_all_keys_reports_partial_failure_never_false_success(
    desktop_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """A strict bulk clear keeps sweeping after one entry fails and the
    final 503 never claims the healthy entries were missed (CodeRabbit
    round 3: one failure must not stop the sweep)."""

    class _FlakyClearStore(FakeKeyStore):
        def __init__(self) -> None:
            super().__init__()
            self.swept: list[str] = []

        def clear_strict(self) -> None:
            # groq fails; every later catalog entry is still attempted.
            from src.providers.config import load_models_config

            failed: list[str] = []
            for provider in load_models_config().providers:
                self.swept.append(provider)
                if provider == "groq":
                    failed.append(provider)
                else:
                    self._keys.pop(provider, None)
            if failed:
                raise KeyringAccessError(
                    f"Failed to delete stored keys for: {', '.join(failed)}"
                )

    keys_mod._VALIDATED_PAIRS.clear()
    store = _FlakyClearStore()
    store.set_key("groq", fake_key)
    store.set_key("gemini", fake_key)
    monkeypatch.setattr(keys_mod, "get_keystore", lambda: store)
    response = desktop_client.delete("/api/keys")
    assert response.status_code == 503
    assert "may still be stored" in response.json()["detail"]
    # The sweep continued past groq: gemini was swept and really removed.
    assert "gemini" in store.swept
    assert not store.has("gemini")
    assert store.has("groq")  # honestly still there — never claimed gone
    assert fake_key not in response.text


# ── Review round: authorize hook on the save path (PR #207) ───────────


def test_save_authorize_lapses_when_key_replaced_mid_verification(
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """POST /api/keys passes the same per-step authorize hook as the manual
    verify path: once the stored credential is replaced while a multi-step
    check (OpenRouter metadata, HF probes) is outstanding, the follow-up
    step is never sent (PR #207 review: authorize on save)."""
    checks: dict[str, Any] = {}

    async def _multi_step(provider: str, key: str, **kwargs: Any) -> KeyTestResponse:
        authorize = kwargs.get("authorize")
        checks["authorize_passed"] = authorize is not None
        # Simulate: first step done, stored key replaced before step two.
        fake_store.set_key(provider, "sk-REPLACED-DURING-SAVE")
        if authorize is not None:
            checks["authorized_after_replacement"] = await authorize()
        return _ok(provider)

    monkeypatch.setattr(keys_mod, "verify_provider_key", _multi_step)
    response = desktop_client.post(
        "/api/keys", json={"provider": "groq", "key": fake_key}
    )
    assert response.status_code == 200, response.text
    assert checks["authorize_passed"] is True  # the hook is wired in
    assert checks["authorized_after_replacement"] is False
    # The newer credential is preserved — the save never clobbered it.
    assert fake_store.get_keys()["groq"] == "sk-REPLACED-DURING-SAVE"
    assert fake_key not in response.text
    assert "sk-REPLACED-DURING-SAVE" not in response.text


def test_save_authorize_holds_while_key_unchanged(
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
) -> None:
    """Sanity: with the stored key still the one being verified, the save
    path's authorize hook returns True so multi-step checks complete."""
    checks: dict[str, Any] = {}

    async def _multi_step(provider: str, key: str, **kwargs: Any) -> KeyTestResponse:
        authorize = kwargs.get("authorize")
        checks["authorize_passed"] = authorize is not None
        if authorize is not None:
            checks["authorized"] = await authorize()
        return _ok(provider)

    monkeypatch.setattr(keys_mod, "verify_provider_key", _multi_step)
    response = desktop_client.post(
        "/api/keys", json={"provider": "groq", "key": fake_key}
    )
    assert response.status_code == 200, response.text
    assert checks["authorize_passed"] is True
    assert checks["authorized"] is True
    assert response.json()["verification"]["valid"] is True
    assert fake_key not in response.text


# ── Review round: verify-all deadline must scale with probe steps ────


def test_provider_probe_steps_reflects_outbound_step_count() -> None:
    """HF = one probe per configured model; OpenRouter = list + metadata;
    every other backend = a single auth-only call (PR #207 review)."""

    class _HfSpec:
        base = "huggingface"
        models = ["org/a", "org/b", "org/c"]

    class _HfNoModels:
        base = "huggingface"

    class _OrSpec:
        base = "openai-compatible"
        url = "https://openrouter.example/api/v1"

    class _OaiSpec:
        base = "openai-compatible"
        url = "https://llm.example/api/v1"

    class _GeminiSpec:
        base = "google-genai"

    assert keys_mod._provider_probe_steps("huggingface", _HfSpec()) == 3
    assert keys_mod._provider_probe_steps("huggingface", _HfNoModels()) == 1
    assert keys_mod._provider_probe_steps("openrouter", _OrSpec()) == 2
    assert keys_mod._provider_probe_steps("groq", _OaiSpec()) == 1
    assert keys_mod._provider_probe_steps("gemini", _GeminiSpec()) == 1
    assert keys_mod._provider_probe_steps("groq", object()) == 1


def test_verify_all_deadline_scales_with_probe_steps(
    desktop_client: TestClient,
    fake_store: FakeKeyStore,
    monkeypatch: pytest.MonkeyPatch,
    verify_calls: list[tuple[str, str]],
    fake_key: str,
) -> None:
    """The outer deadline is the per-step ceiling times the provider's
    step count, so a multi-model Hugging Face check is never cancelled
    mid-flight and misreported as unreachable (PR #207 review)."""

    class _HfSpec:
        base = "huggingface"
        url = None
        models = [f"org/m{i}" for i in range(4)]

    class _HfCatalog:
        providers: dict[str, Any] = {"huggingface": _HfSpec()}

    monkeypatch.setattr(keys_mod, "load_models_config", lambda: _HfCatalog())
    fake_store.set_key("huggingface", fake_key)

    import asyncio

    captured: dict[str, float] = {}

    async def _recording(awaitable: Any, timeout: float | None) -> Any:
        captured["timeout"] = float(timeout or 0.0)
        return await awaitable

    monkeypatch.setattr(asyncio, "wait_for", _recording)
    response = desktop_client.post("/api/keys/verify-all")
    assert response.status_code == 200, response.text
    # 4 configured models → the deadline is 4 × the per-step ceiling, not
    # the single fixed ceiling that would cancel the check mid-flight.
    assert captured["timeout"] == keys_mod._VERIFY_ALL_TIMEOUT_SECONDS * 4
    assert verify_calls == [("huggingface", fake_key)]
    assert fake_key not in response.text
