"""One request may use outdated quota limits after the user accepted them (issue #253).

Offline: a temporary catalog, a stubbed key test and scripted providers. The real
guard, router, request context and endpoints run on top of them.
"""

import asyncio
import json
import logging
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import yaml
from fastapi.testclient import TestClient

from src.providers.config import (
    KNOWN_ROLES,
    QUOTA_METADATA_MAX_AGE_DAYS,
    load_models_config,
    only_quota_age_expired,
    provider_limits_issue,
    quota_age_days,
)
from src.providers.router import ModelRouter

FIELD = "stale_quota_override_provider_ids"
CANARY = "sk-canary-canary-canary"
AGE = QUOTA_METADATA_MAX_AGE_DAYS + 11
OLD_DATE = (date.today() - timedelta(days=AGE)).isoformat()
SOURCE = "https://test.invalid/limits"

#: provider -> (family, what differs from complete metadata with an old date)
PROVIDERS: dict[str, tuple[str, dict[str, Any]]] = {
    "old_a": ("gpt-oss", {}),
    "old_b": ("gemini", {}),
    "fresh": ("qwen", {"quota_last_verified": date.today().isoformat()}),
    "gap": ("mistral", {"limits": {"rpd": None}}),
    "future": (
        "gemma",
        {"quota_last_verified": (date.today() + timedelta(days=2)).isoformat()},
    ),
    "undated": ("llama", {"quota_last_verified": None}),
    "unsourced": ("phi", {"quota_source": None}),
    "badsource": ("deepseek", {"quota_source": "http://insecure.test/limits"}),
    "off": ("kimi", {"enabled": False}),
}
NOT_ONLY_OLD = {
    "gap": "LIMITS NOT FILLED",
    "future": "in the future",
    "undated": "add quota_last_verified",
    "unsourced": "add quota_source",
    "badsource": "QUOTA METADATA INVALID",
}


@pytest.fixture()
def catalog_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A catalog in which every kind of quota problem occurs once."""
    import src.providers.quota as quota_mod
    from src.core.config import settings

    doc: dict[str, Any] = {"providers": {}}
    for provider_id, (family, changes) in PROVIDERS.items():
        limits = {"rpm": 30, "rpd": 1000, "tpm": 80000, "context_tokens": 128000}
        doc["providers"][provider_id] = {
            "base": "openai-compatible",
            "url": "http://127.0.0.1:9/v1",
            "enabled": changes.get("enabled", True),
            "quota_source": changes.get("quota_source", SOURCE),
            "quota_last_verified": changes.get("quota_last_verified", OLD_DATE),
            "models": [
                {
                    "id": f"{provider_id}-m",
                    "family": family,
                    "roles": sorted(KNOWN_ROLES),
                    "scope": "model",
                    "limits": {**limits, **changes.get("limits", {})},
                }
            ],
        }
    path = tmp_path / "models.yaml"
    path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")
    monkeypatch.setattr("src.providers.config.default_catalog_path", lambda: path)
    monkeypatch.setattr(
        quota_mod, "_limiter", quota_mod.QuotaLimiter(config=load_models_config(path))
    )
    monkeypatch.setattr(settings, "app_mode", "web")
    return path


@pytest.fixture()
def api(catalog_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """The app with a stubbed key test (`rejected`, `missing`) and scripted providers."""
    import src.api.keys as keys_mod
    import src.providers.router as router_mod
    from src.main import app
    from src.providers.mock_provider import MockProvider

    state = SimpleNamespace(client=TestClient(app), rejected=set(), missing=set())

    async def fake_verify(provider_id: str, key: str, *, catalog: Any = None) -> Any:
        spec = catalog.providers[provider_id]
        issue = provider_limits_issue(provider_id, spec)
        return keys_mod.KeyTestResponse(
            provider=provider_id,
            valid=provider_id not in state.rejected,
            rate_limited=False,
            message="Key was rejected." if provider_id in state.rejected else None,
            verification=keys_mod.KeyMetadataVerification(
                checked_at="2026-12-31T00:00:00+00:00",
                provider_enabled=True,
                model_catalog_checked=True,
                models=[
                    keys_mod.VerifiedModelMetadata(
                        id=model.id, available=provider_id not in state.missing
                    )
                    for model in spec.models
                ],
                observed_quotas=[],
                unverified_fields=[],
                quota_metadata_ready=issue is None,
                quota_metadata_issue=issue,
                note="test only",
            ),
        )

    monkeypatch.setattr(keys_mod, "verify_provider_key", fake_verify)
    monkeypatch.setattr(
        router_mod,
        "get_provider",
        lambda provider_id, key, config=None: MockProvider(provider_name=provider_id),
    )
    return state


def body(
    *accepted: str, keys: tuple[str, ...] = ("old_a", "old_b"), **over: object
) -> dict:
    """A request with these keys that accepts the old dates of `accepted`."""
    request = {
        "question": "Why do hummingbirds hum?",
        "time_budget_minutes": 3,
        "provider_keys": {provider_id: CANARY for provider_id in keys},
        "model_selection": {"selected": [], "pins": {}},
        "usage_snapshot": [],
        **over,
    }
    return {**request, FIELD: list(accepted)} if accepted else request


def run_events(api: SimpleNamespace, request: dict) -> list[dict]:
    """Run to the end and return the streamed events."""
    with api.client.stream("POST", "/api/run", json=request) as response:
        lines = list(response.iter_lines())
        assert response.status_code == 200, lines
    return [json.loads(line[6:]) for line in lines if line.startswith("data: ")]


# ── The guard: only the age check can be left out ──────────────────────────


@pytest.mark.parametrize("provider_id", ["old_a", "fresh"])
def test_complete_metadata_passes_without_the_age_check(
    catalog_path: Path, provider_id: str
) -> None:
    spec = load_models_config().providers[provider_id]
    issue = provider_limits_issue(provider_id, spec)
    assert ("STALE" in issue) if provider_id == "old_a" else (issue is None)
    assert provider_limits_issue(provider_id, spec, accept_stale=True) is None
    assert only_quota_age_expired(provider_id, spec) is (provider_id == "old_a")


@pytest.mark.parametrize(("provider_id", "problem"), NOT_ONLY_OLD.items())
def test_every_other_quota_problem_still_blocks(
    catalog_path: Path, provider_id: str, problem: str
) -> None:
    spec = load_models_config().providers[provider_id]
    assert problem in provider_limits_issue(provider_id, spec, accept_stale=True)
    assert only_quota_age_expired(provider_id, spec) is False


def test_the_fourteen_day_rule_is_unchanged(catalog_path: Path) -> None:
    spec = load_models_config().providers["old_a"]
    last_good_day = spec.quota_last_verified + timedelta(
        days=QUOTA_METADATA_MAX_AGE_DAYS
    )
    next_day = last_good_day + timedelta(days=1)
    assert QUOTA_METADATA_MAX_AGE_DAYS == 14
    assert provider_limits_issue("old_a", spec, today=last_good_day) is None
    assert not only_quota_age_expired("old_a", spec, today=last_good_day)
    assert "STALE" in provider_limits_issue("old_a", spec, today=next_day)
    assert only_quota_age_expired("old_a", spec, today=next_day)
    assert quota_age_days(spec, today=next_day) == QUOTA_METADATA_MAX_AGE_DAYS + 1


# ── The router: request-scoped, with the recorded numbers ──────────────────


def test_a_router_uses_accepted_providers_and_forgets_them(catalog_path: Path) -> None:
    config = load_models_config()
    keys = {"old_a": CANARY, "old_b": CANARY, "gap": CANARY}
    accepting = ModelRouter(
        config=config,
        keys=keys,
        accept_stale_quota=frozenset({"old_a", "old_b", "gap"}),
    )
    gate = accepting.diversity_gate()
    assert (gate.level, sorted(gate.families_ready)) == ("WARN", ["gemini", "gpt-oss"])
    # "gap" has an old date too, but unknown limits keep it out even here.
    assert "stale: gap" in gate.reasons[0]
    # The recorded numbers count exactly as they would with a fresh date.
    checked_today = config.model_copy(deep=True)
    for provider_id in ("old_a", "old_b"):
        checked_today.providers[provider_id].quota_last_verified = date.today()
    fresh = ModelRouter(config=checked_today, keys=keys)
    assert accepting.quota_snapshot() == fresh.quota_snapshot() != []
    assert accepting.capacity_estimate(3) == fresh.capacity_estimate(3)
    team = accepting.route_team([{"agent_type": "solver"}, {"agent_type": "critic"}])
    assert {decision.provider_name for decision in team.decisions} == {"old_a", "old_b"}

    # Same config object, next router: the date was neither changed nor remembered.
    assert ModelRouter(config=config, keys=keys).get_available_providers() == []
    assert config.providers["old_a"].quota_last_verified.isoformat() == OLD_DATE


# ── The request: the server decides what can be accepted ───────────────────


def test_only_expired_dates_are_accepted(catalog_path: Path) -> None:
    from src.api.request_context import StaleQuotaOverrideError, accepted_stale_quota

    assert accepted_stale_quota([]) == {}
    # Fresh metadata needs no exception, and an id only counts once.
    assert accepted_stale_quota(["old_a", "fresh", "old_a"]) == {"old_a": OLD_DATE}
    for provider_id, problem in {**NOT_ONLY_OLD, "off": "disabled"}.items():
        with pytest.raises(StaleQuotaOverrideError, match=problem):
            accepted_stale_quota(["old_a", provider_id])
    with pytest.raises(StaleQuotaOverrideError) as unknown:
        accepted_stale_quota([CANARY])
    assert CANARY not in str(unknown.value)


@pytest.mark.parametrize("path", ["/api/preflight", "/api/run"])
@pytest.mark.parametrize("provider_id", [*NOT_ONLY_OLD, "off", "nowhere"])
def test_both_endpoints_refuse_anything_else(
    api: SimpleNamespace, path: str, provider_id: str
) -> None:
    import src.api.run as run_mod

    before = set(run_mod._runs)
    response = api.client.post(path, json=body("old_a", "old_b", provider_id))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "stale_quota_override_invalid"
    assert CANARY not in response.text
    assert set(run_mod._runs) == before


@pytest.mark.parametrize("value", [["x"] * 21, [""], ["x" * 65], "old_a", [1]])
def test_the_field_is_bounded(api: SimpleNamespace, value: Any) -> None:
    for path in ("/api/preflight", "/api/run"):
        response = api.client.post(path, json={**body(), FIELD: value})
        assert response.status_code == 422
        assert "code" not in response.json()


def test_preflight_counts_accepted_providers_for_this_request_only(
    api: SimpleNamespace, catalog_path: Path
) -> None:
    before = catalog_path.read_bytes()
    blocked = api.client.post("/api/preflight", json=body()).json()
    assert blocked["feasible"] is False
    assert blocked["diversity"]["level"] == "BLOCKED"
    assert blocked["stale_quota"] == []

    response = api.client.post("/api/preflight", json=body("old_a", "old_b"))
    accepted = response.json()
    assert accepted["feasible"] is True, response.text
    assert sorted(accepted["diversity"]["families_ready"]) == ["gemini", "gpt-oss"]
    assert accepted["affordable_calls"] > 0
    assert accepted["stale_quota"] == [
        {"provider_id": "old_a", "quota_last_verified": OLD_DATE},
        {"provider_id": "old_b", "quota_last_verified": OLD_DATE},
    ]
    warning = next(item for item in accepted["warnings"] if "Outdated" in item)
    assert f"old_a (last verified {OLD_DATE})" in warning and "429" in warning
    assert CANARY not in response.text

    # One provider is not enough for two families, and nothing was remembered.
    for request in (body("old_a"), body()):
        again = api.client.post("/api/preflight", json=request).json()
        assert again["diversity"]["level"] == "BLOCKED"
    assert catalog_path.read_bytes() == before


def test_accepting_a_date_does_not_replace_the_key_test(api: SimpleNamespace) -> None:
    request = body("old_a", "old_b")
    for problem, text in (
        (api.rejected, "old_b: Key was rejected."),
        (api.missing, "old_b: The key test did not confirm any configured model"),
    ):
        problem.add("old_b")
        result = api.client.post("/api/preflight", json=request).json()
        assert result["diversity"]["level"] == "BLOCKED"
        assert any(text in item for item in result["warnings"])
        # Not in this router, so its old date was not used either.
        assert [item["provider_id"] for item in result["stale_quota"]] == ["old_a"]
        assert api.client.post("/api/run", json=request).status_code == 400
        problem.clear()


def test_a_provider_without_a_key_is_not_reported_as_used(api: SimpleNamespace) -> None:
    request = body("old_a", "old_b", keys=("old_a", "fresh"))
    result = api.client.post("/api/preflight", json=request).json()
    assert result["feasible"] is True
    assert [item["provider_id"] for item in result["stale_quota"]] == ["old_a"]


def test_models_of_accepted_providers_can_be_selected_and_pinned(
    api: SimpleNamespace,
) -> None:
    selection = {
        "selected": ["old_a-m", "old_b-m"],
        "pins": {"critic": "old_b-m"},
    }
    accepted = api.client.post(
        "/api/preflight", json=body("old_a", "old_b", model_selection=selection)
    )
    assert accepted.json()["feasible"] is True, accepted.text
    refused = api.client.post("/api/preflight", json=body(model_selection=selection))
    assert refused.status_code == 422
    assert "STALE" in refused.json()["detail"]


# ── The run ────────────────────────────────────────────────────────────────


def test_a_run_uses_the_accepted_limits_once_and_says_so(
    api: SimpleNamespace, catalog_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    before = catalog_path.read_bytes()
    with caplog.at_level(logging.INFO):
        events = run_events(api, body("old_a", "old_b"))
    assert "Outdated quota limits were accepted for old_a" in caplog.text
    assert CANARY not in caplog.text
    by_type = {event["event_type"]: event for event in events}

    assert by_type["run.started"]["stale_quota"] == [
        {"provider_id": "old_a", "quota_last_verified": OLD_DATE},
        {"provider_id": "old_b", "quota_last_verified": OLD_DATE},
    ]
    assert by_type["run.started"]["diversity"]["families_count"] == 2
    assert by_type["run.finished"]["status"] == "completed"
    completed = by_type["execution.completed"]["data"]
    assert set(completed["providers_used"]) <= {"old_a", "old_b"}
    assert [item for item in completed["warnings"] if "Outdated quota" in item] == [
        completed["warnings"][0]
    ]
    assert CANARY not in json.dumps(events)

    # The next run starts from the normal policy again.
    response = api.client.post("/api/run", json=body())
    assert response.status_code == 400
    assert response.json()["code"] == "blocked_no_usable_keys"
    assert catalog_path.read_bytes() == before


def test_a_normal_run_reports_no_outdated_limits(
    api: SimpleNamespace, catalog_path: Path
) -> None:
    doc = yaml.safe_load(catalog_path.read_text(encoding="utf-8"))
    doc["providers"]["old_b"]["quota_last_verified"] = date.today()
    catalog_path.write_text(yaml.safe_dump(doc), encoding="utf-8")

    # old_a has a key as well, but nobody accepted its date.
    events = run_events(api, body(keys=("old_a", "old_b", "fresh")))
    started = next(event for event in events if event["event_type"] == "run.started")
    assert started["stale_quota"] == []
    assert sorted(started["diversity"]["families_ready"]) == ["gemini", "qwen"]
    assert "Outdated quota" not in json.dumps(events)


def test_a_smaller_plan_has_to_accept_the_dates_again(
    api: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The server keeps nothing between the 409 and the confirmed request."""
    import src.api.run as run_mod

    monkeypatch.setattr(
        run_mod,
        "plan_capacity",
        lambda *_: SimpleNamespace(feasible=True, feasible_tier=3),
    )
    asked = {"time_budget_minutes": 5}
    first = api.client.post("/api/run", json=body("old_a", "old_b", **asked))
    assert first.status_code == 409
    confirmed = {**asked, "confirmed_tier": 3}
    assert api.client.post("/api/run", json=body(**confirmed)).status_code == 400
    events = run_events(api, body("old_a", "old_b", **confirmed))
    assert events[0]["time_budget_minutes"] == 3
    assert events[-1]["status"] == "completed"


def test_the_context_applies_accepted_dates_without_a_selection(
    api: SimpleNamespace,
) -> None:
    from src.api.request_context import build_request_context

    dates = {"old_a": OLD_DATE, "old_b": OLD_DATE}
    keys = {provider_id: CANARY for provider_id in dates}
    context = build_request_context(keys, None, [], {}, [], stale_quota=dates)
    assert context.stale_quota == dates
    assert build_request_context(keys, None, [], {}, []).stale_quota == {}


async def test_requests_at_the_same_time_do_not_share_accepted_dates(
    api: SimpleNamespace,
) -> None:
    from src.api.request_context import (
        accepted_stale_quota,
        build_request_context,
        verify_run_provider_keys,
    )

    keys = {"old_a": CANARY, "old_b": CANARY}

    async def families(accepted: list[str]) -> list[str]:
        stale = accepted_stale_quota(accepted)
        verified, models, issues = await verify_run_provider_keys(
            keys, [], accept_stale_quota=stale
        )
        await asyncio.sleep(0)
        context = build_request_context(
            verified, None, models, {}, [], issues, stale_quota=stale
        )
        return sorted(context.router.diversity_gate().families_ready)

    accepted = [["old_a", "old_b"], [], ["old_b"], [], ["old_a", "old_b"]]
    results = await asyncio.gather(*(families(item) for item in accepted))
    assert results == [["gemini", "gpt-oss"], [], ["gemini"], [], ["gemini", "gpt-oss"]]


# ── What the browser is told ───────────────────────────────────────────────


def test_the_catalog_says_whose_date_can_be_accepted(api: SimpleNamespace) -> None:
    run_events(api, body("old_a", "old_b"))
    response = api.client.get("/api/catalog").json()
    providers = {item["id"]: item for item in response["providers"]}
    assert [
        provider_id
        for provider_id, item in providers.items()
        if item["stale_quota_overridable"]
    ] == ["old_a", "old_b"]
    # Accepted once, still stale for everyone.
    assert providers["old_a"]["limits_ready"] is False
    assert providers["old_a"]["quota_last_verified"] == OLD_DATE
    assert response["families"] == ["qwen"]
    ages = {key: item["quota_age_days"] for key, item in providers.items()}
    assert (ages["old_a"], ages["gap"], ages["fresh"]) == (AGE, AGE, 0)
    assert ages["future"] is None and ages["undated"] is None
