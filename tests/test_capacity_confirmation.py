"""API regressions for preflight-confirmed capacity tier enforcement."""

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient


class _DiversityGate:
    level = "OK"
    families_count = 3

    def to_dict(self):
        return {
            "level": "OK",
            "families_count": 3,
            "families_ready": ["gemini", "qwen", "gpt-oss"],
            "providers_count": 3,
            "roles_ready": ["solver", "critic"],
            "reasons": ["Three usable families are ready."],
        }


class _Router:
    def diversity_gate(self, allowed=None):
        return _DiversityGate()


class _RequestContext:
    def __init__(self):
        self.router = _Router()
        self.allowed = set()
        self.pins = {}
        self.quota_snapshot = [
            {
                "provider": "mock",
                "rpm_limit": 60,
                "rpd_remaining": 1000,
                "tpm_limit": 10000,
                "tpd_remaining": 100000,
            }
        ]
        self.quota_snapshot_token = None
        self.provider_issues = []
        self.stale_quota = {}

    async def aclose(self):
        return None


@pytest.fixture()
def run_api(monkeypatch):
    """Build an API client whose execution stub never calls a real provider."""
    import src.api.run as run_mod
    from src.main import app

    ctx = _RequestContext()

    async def verify_keys(
        keys: dict[str, str] | None, selected: list[str] | None, **_: object
    ) -> tuple[dict[str, str], list[str], list[str]]:
        return dict(keys or {}), list(selected or []), []

    def build_context(*args, **kwargs):
        return ctx

    async def no_rate_limit(*args, **kwargs):
        return None

    monkeypatch.setattr(run_mod, "verify_run_provider_keys", verify_keys)
    monkeypatch.setattr(run_mod, "build_request_context", build_context)
    monkeypatch.setattr(run_mod, "_diversity_is_blocked", lambda router, allowed: False)
    monkeypatch.setattr(run_mod, "check_rate_limit", no_rate_limit)
    return TestClient(app), run_mod


def _plan(feasible=True, tier=3):
    return SimpleNamespace(feasible=feasible, feasible_tier=tier)


def _request_body(**overrides):
    body = {
        "question": "Why do hummingbirds hum?",
        "time_budget_minutes": 5,
        "provider_keys": {"mock": "synthetic-test-key"},
        "model_selection": {"selected": [], "pins": {}},
        "usage_snapshot": [],
    }
    body.update(overrides)
    return body


def test_confirmed_downgrade_runs_at_the_revalidated_tier(run_api, monkeypatch):
    client, run_mod = run_api
    monkeypatch.setattr(run_mod, "plan_capacity", lambda *args, **kwargs: _plan(tier=3))
    captured = {}

    async def fake_execute(
        run_id, question, tier, provider_keys, allowed, pins, usage, entry, **kwargs
    ):
        captured["tier"] = tier
        await entry.queue.put(
            {"event_type": "run.finished", "status": "completed", "usage": []}
        )
        entry.done = True
        await entry.queue.put(None)

    monkeypatch.setattr(run_mod, "_execute_run", fake_execute)
    response = client.post("/api/run", json=_request_body(confirmed_tier=3))

    assert response.status_code == 200, response.text
    assert captured["tier"] == 3
    assert '"time_budget_minutes": 3' in response.text


def test_downgrade_without_confirmation_is_rejected_before_execution(
    run_api, monkeypatch
):
    client, run_mod = run_api
    monkeypatch.setattr(run_mod, "plan_capacity", lambda *args, **kwargs: _plan(tier=3))
    runs_before = set(run_mod._runs)

    async def forbidden_execute(*args, **kwargs):
        pytest.fail("No run task may be created for an unconfirmed downgrade.")

    monkeypatch.setattr(run_mod, "_execute_run", forbidden_execute)
    response = client.post("/api/run", json=_request_body())

    assert response.status_code == 409
    assert response.json()["code"] == "capacity_confirmation_required"
    assert set(run_mod._runs) == runs_before


def test_manipulated_confirmation_is_rejected(run_api, monkeypatch):
    client, run_mod = run_api
    monkeypatch.setattr(run_mod, "plan_capacity", lambda *args, **kwargs: _plan(tier=3))
    runs_before = set(run_mod._runs)

    async def forbidden_execute(*args, **kwargs):
        pytest.fail("Mismatched confirmation must not start execution.")

    monkeypatch.setattr(run_mod, "_execute_run", forbidden_execute)
    response = client.post("/api/run", json=_request_body(confirmed_tier=5))

    assert response.status_code == 409
    assert response.json()["code"] == "capacity_confirmation_required"
    assert set(run_mod._runs) == runs_before


def test_infeasible_capacity_is_rejected_before_execution(run_api, monkeypatch):
    client, run_mod = run_api
    monkeypatch.setattr(
        run_mod, "plan_capacity", lambda *args, **kwargs: _plan(feasible=False, tier=0)
    )
    runs_before = set(run_mod._runs)

    async def forbidden_execute(*args, **kwargs):
        pytest.fail("An infeasible plan must not start provider work.")

    monkeypatch.setattr(run_mod, "_execute_run", forbidden_execute)
    response = client.post("/api/run", json=_request_body(confirmed_tier=5))

    assert response.status_code == 429
    assert response.json()["code"] == "capacity_infeasible"
    assert set(run_mod._runs) == runs_before


def test_existing_full_tier_request_remains_implicitly_confirmed(run_api, monkeypatch):
    client, run_mod = run_api
    monkeypatch.setattr(run_mod, "plan_capacity", lambda *args, **kwargs: _plan(tier=5))
    captured = {}

    async def fake_execute(
        run_id, question, tier, provider_keys, allowed, pins, usage, entry, **kwargs
    ):
        captured["tier"] = tier
        await entry.queue.put(
            {"event_type": "run.finished", "status": "completed", "usage": []}
        )
        entry.done = True
        await entry.queue.put(None)

    monkeypatch.setattr(run_mod, "_execute_run", fake_execute)
    response = client.post("/api/run", json=_request_body())

    assert response.status_code == 200, response.text
    assert captured["tier"] == 5


def test_capacity_errors_fail_closed(run_api, monkeypatch):
    client, run_mod = run_api

    def broken_capacity(*args, **kwargs):
        raise RuntimeError("synthetic capacity calculation failure")

    monkeypatch.setattr(run_mod, "plan_capacity", broken_capacity)
    runs_before = set(run_mod._runs)

    async def forbidden_execute(*args, **kwargs):
        pytest.fail("Capacity errors must not result in provider work.")

    monkeypatch.setattr(run_mod, "_execute_run", forbidden_execute)
    response = client.post("/api/run", json=_request_body(confirmed_tier=5))

    assert response.status_code == 429
    assert response.json()["code"] == "capacity_infeasible"
    assert set(run_mod._runs) == runs_before
