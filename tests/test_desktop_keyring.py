"""Desktop provider keys live in the OS keyring only (issue #93).

A fake keyring that moves entries the way Windows Credential Manager does
stands in for the real one, so no test touches the user's credentials.
"""

import logging
import threading
import time
from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient
from keyring.errors import KeyringError, PasswordDeleteError
from sqlalchemy import Engine, create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import src.api.executions as executions
import src.database.base as database
from src.core.config import settings
from src.core.keystore import KeyringKeyStore
from src.database.base import Base
from src.main import app
from tests.test_stateless_web import _mock_filtered_router

SERVICE = "Assembly"
CANARY_SEARCH_KEY = "tvly-CANARY-DESKTOP-2b7c"


class FakeWindowsKeyring:
    """One entry sits under the service name. Every write moves it aside first."""

    def __init__(self) -> None:
        self.entries: dict[str, tuple[str, str]] = {}
        self.locked = False
        self.write_delay = 0.0

    def _check(self) -> None:
        if self.locked:
            raise KeyringError("the credential store is locked")

    def get_password(self, service: str, username: str) -> str | None:
        self._check()
        for target in (service, f"{username}@{service}"):
            entry = self.entries.get(target)
            if entry and entry[0] == username:
                return entry[1]
        return None

    def set_password(self, service: str, username: str, password: str) -> None:
        self._check()
        existing = self.entries.get(service)
        time.sleep(self.write_delay)
        if existing:
            self.entries[f"{existing[0]}@{service}"] = existing
        self.entries[service] = (username, password)

    def delete_password(self, service: str, username: str) -> None:
        self._check()
        targets = [
            target
            for target in (service, f"{username}@{service}")
            if self.entries.get(target, ("",))[0] == username
        ]
        if not targets:
            raise PasswordDeleteError(service)
        for target in targets:
            del self.entries[target]


@pytest.fixture()
def fake_keyring(monkeypatch: pytest.MonkeyPatch) -> FakeWindowsKeyring:
    fake = FakeWindowsKeyring()
    monkeypatch.setattr(KeyringKeyStore, "_backend", lambda self: fake)
    return fake


@pytest.fixture()
def client(
    monkeypatch: pytest.MonkeyPatch, fake_keyring: FakeWindowsKeyring
) -> TestClient:
    monkeypatch.setattr(settings, "app_mode", "desktop")
    monkeypatch.setattr(settings, "desktop_token", "a" * 64)
    return TestClient(app, headers={"X-Assembly-Token": "a" * 64})


@pytest.fixture()
def database_engine(monkeypatch: pytest.MonkeyPatch) -> Iterator[Engine]:
    """An empty database in memory in place of the user's own one."""
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    for module in (database, executions):
        monkeypatch.setattr(module, "SessionLocal", sessionmaker(bind=engine))
    yield engine
    engine.dispose()


@pytest.fixture()
def sent_keys(
    monkeypatch: pytest.MonkeyPatch, database_engine: Engine
) -> list[tuple[dict[str, str], dict[str, str] | None]]:
    """Records the keys of each preflight and run. Mock providers answer them."""
    import src.api.preflight as preflight_mod
    import src.api.run as run_mod
    from src.api.request_context import RequestContext, build_request_context

    seen: list[tuple[dict[str, str], dict[str, str] | None]] = []

    def _build(
        provider_keys: dict[str, str],
        search_keys: dict[str, str] | None,
        *rest: object,
        **options: object,
    ) -> RequestContext:
        seen.append((dict(provider_keys), search_keys and dict(search_keys)))
        return build_request_context(provider_keys, search_keys, *rest, **options)  # type: ignore[arg-type]

    _mock_filtered_router(monkeypatch)
    monkeypatch.setattr(preflight_mod, "build_request_context", _build)
    monkeypatch.setattr(run_mod, "build_request_context", _build)
    return seen


def _request(**extra: object) -> dict:
    return {"question": "Why is the sky blue?", "time_budget_minutes": 3, **extra}


@pytest.mark.parametrize("path", ["/api/preflight", "/api/run"])
def test_desktop_requests_use_the_saved_keys_without_showing_them(
    client: TestClient,
    fake_keyring: FakeWindowsKeyring,
    sent_keys: list,
    database_engine: Engine,
    fake_key: str,
    path: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    fake_keyring.set_password(SERVICE, "groq", fake_key)
    fake_keyring.set_password(SERVICE, "tavily", CANARY_SEARCH_KEY)

    with caplog.at_level(logging.DEBUG):
        plain = client.post(path, json=_request())
        searching = client.post(path, json=_request(use_saved_search_key=True))
        listed = client.get("/api/keys")

    assert sent_keys == [
        ({"groq": fake_key}, None),
        ({"groq": fake_key}, {"tavily": CANARY_SEARCH_KEY}),
    ]
    assert sorted(item["provider"] for item in listed.json()) == ["groq", "tavily"]
    if path == "/api/run":
        assert '"status": "completed"' in plain.text
        assert '"status": "completed"' in searching.text
    with database_engine.connect() as connection:
        rows = [
            str(row)
            for table in Base.metadata.sorted_tables
            for row in connection.execute(select(table))
        ]
    shown = "\n".join([plain.text, searching.text, listed.text, caplog.text, *rows])
    assert fake_key not in shown
    assert CANARY_SEARCH_KEY not in shown


def test_keys_in_a_desktop_request_come_before_the_saved_ones(
    client: TestClient, fake_keyring: FakeWindowsKeyring, sent_keys: list, fake_key: str
) -> None:
    fake_keyring.set_password(SERVICE, "groq", fake_key)
    fake_keyring.set_password(SERVICE, "tavily", CANARY_SEARCH_KEY)
    own = {"provider_keys": {"gemini": "own"}, "use_saved_search_key": True}

    client.post("/api/preflight", json=_request(**own))
    client.post("/api/preflight", json=_request(**own, search_keys={}))

    assert sent_keys == [
        ({"gemini": "own"}, {"tavily": CANARY_SEARCH_KEY}),
        ({"gemini": "own"}, {}),
    ]


@pytest.mark.parametrize("mode", ["web", "dev"])
def test_other_modes_never_read_the_keyring(
    client: TestClient,
    fake_keyring: FakeWindowsKeyring,
    sent_keys: list,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
    mode: str,
) -> None:
    fake_keyring.set_password(SERVICE, "groq", fake_key)
    fake_keyring.set_password(SERVICE, "tavily", CANARY_SEARCH_KEY)
    monkeypatch.setattr(settings, "app_mode", mode)

    client.post("/api/preflight", json=_request(use_saved_search_key=True))

    assert sent_keys == [({}, None)]


def test_a_locked_keyring_is_an_error_and_not_an_empty_one(
    client: TestClient, fake_keyring: FakeWindowsKeyring, sent_keys: list, fake_key: str
) -> None:
    fake_keyring.locked = True

    responses = [
        client.get("/api/keys"),
        client.post("/api/preflight", json=_request()),
        client.post("/api/run", json=_request()),
        client.post("/api/keys", json={"provider": "tavily", "key": fake_key}),
    ]

    assert [response.status_code for response in responses] == [503] * 4
    assert all("OS keyring is unavailable" in r.json()["detail"] for r in responses)
    assert "was not saved" in responses[-1].json()["detail"]
    assert sent_keys == []


def test_the_search_key_is_saved_unchecked_and_removed_like_the_others(
    client: TestClient, fake_keyring: FakeWindowsKeyring, fake_key: str
) -> None:
    fake_keyring.set_password(SERVICE, "groq", fake_key)
    fake_keyring.set_password("Another app", "groq", "not ours")

    saved = client.post(
        "/api/keys", json={"provider": "tavily", "key": CANARY_SEARCH_KEY}
    )
    assert saved.json() == {
        "provider": "tavily",
        "masked_key": "***",
        "verification": None,
    }
    assert client.delete("/api/keys/tavily").status_code == 200
    assert [key["provider"] for key in client.get("/api/keys").json()] == ["groq"]
    fake_keyring.set_password(SERVICE, "tavily", CANARY_SEARCH_KEY)
    assert client.delete("/api/keys").status_code == 200

    assert client.get("/api/keys").json() == []
    assert list(fake_keyring.entries) == ["Another app"]


def test_saves_at_the_same_time_keep_every_key(
    fake_keyring: FakeWindowsKeyring,
) -> None:
    fake_keyring.write_delay = 0.02
    providers = ["groq", "gemini", "mistral", "tavily"]
    threads = [
        threading.Thread(target=KeyringKeyStore().set_key, args=(name, f"key-{name}"))
        for name in providers
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    store = KeyringKeyStore()
    assert {name: store.get_key_strict(name) for name in providers} == {
        name: f"key-{name}" for name in providers
    }
