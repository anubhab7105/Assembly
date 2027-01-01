"""Family-based diversity gate tests (PRD FR-10, D3).

The gate counts DISTINCT usable families (enabled + key + limits filled +
not cooled-down/exhausted + inside selection). Same family twice = once.
"""

from pathlib import Path
from typing import Any

import pytest

from src.providers.config import ModelsConfig, load_models_config
from src.providers.quota import QuotaLimiter, fingerprint_key
from src.providers.router import FAMILY_GATE_THRESHOLDS, DiversityGate, ModelRouter
from tests.conftest import make_models_yaml

ALL = ["solver", "critic", "researcher", "synthesizer", "planner"]


def _router(tmp_path, providers, keys, **kwargs):
    path = make_models_yaml(tmp_path, providers)
    config = load_models_config(path)
    limiter = QuotaLimiter(config=config, **kwargs)
    return ModelRouter(config=config, keys=keys, limiter=limiter), limiter, config


def _groq_openrouter():
    return {
        "groq": [
            {"id": "gpt-20b", "family": "gpt-oss", "roles": list(ALL)},
            {"id": "qwen-27b", "family": "qwen", "roles": list(ALL)},
        ],
        "openrouter": [
            {"id": "gemma-26b", "family": "gemma", "roles": list(ALL)},
            {"id": "nemotron-120b", "family": "nemotron", "roles": list(ALL)},
        ],
    }


def test_thresholds_live_in_one_constant() -> None:
    assert FAMILY_GATE_THRESHOLDS == {"ok": 3, "warn": 2}


def test_groq_plus_openrouter_is_four_families_ok(tmp_path) -> None:
    router, _, _ = _router(
        tmp_path, _groq_openrouter(), {"groq": "k1", "openrouter": "k2"}
    )
    gate = router.diversity_gate()
    assert gate.level == "OK"
    assert gate.families_count == 4
    assert set(gate.families_ready) == {"gpt-oss", "qwen", "gemma", "nemotron"}
    assert gate.providers_count == 2
    assert gate.to_dict()["level"] == "OK"


def test_two_providers_serving_one_family_are_blocked(tmp_path) -> None:
    providers = {
        "pa": [{"id": "pa-m", "family": "llama", "roles": list(ALL)}],
        "pb": [{"id": "pb-m", "family": "llama", "roles": list(ALL)}],
    }
    router, _, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    gate = router.diversity_gate()
    assert gate.level == "BLOCKED"
    assert gate.families_ready == ["llama"]
    assert (
        gate.providers_count == 2
    )  # provider count never substitutes for family count
    assert any("at least 2 distinct usable model families" in r for r in gate.reasons)


def test_two_families_is_warn_with_fix_hint(tmp_path) -> None:
    providers = {
        "pa": [{"id": "pa-m", "family": "gpt-oss", "roles": list(ALL)}],
        "pb": [{"id": "pb-m", "family": "qwen", "roles": list(ALL)}],
    }
    router, _, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    assert gate.families_count == 2
    assert any("to reach 3 families" in r for r in gate.reasons)


def test_zero_families_is_blocked(tmp_path) -> None:
    providers = {
        "pa": [{"id": "pa-m", "family": "gpt-oss", "roles": list(ALL)}],
    }
    router, _, _ = _router(tmp_path, providers, {})
    gate = router.diversity_gate()
    assert gate.level == "BLOCKED"
    assert gate.families_count == 0


def test_models_without_solver_or_critic_roles_do_not_count(tmp_path) -> None:
    providers = {
        "pa": [{"id": "research-model", "family": "llama", "roles": ["researcher"]}],
        "pb": [{"id": "plan-model", "family": "qwen", "roles": ["planner"]}],
    }
    router, _, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    gate = router.diversity_gate()
    assert gate.level == "BLOCKED"
    assert gate.families_count == 0
    assert "solver" in gate.reasons[0] and "critic" in gate.reasons[0]


def test_two_families_covering_solver_and_critic_warn(tmp_path) -> None:
    providers = {
        "pa": [{"id": "solver-model", "family": "llama", "roles": ["solver"]}],
        "pb": [{"id": "critic-model", "family": "qwen", "roles": ["critic"]}],
    }
    router, _, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    assert set(gate.families_ready) == {"llama", "qwen"}


def test_selection_narrowing_to_two_families_is_warn(tmp_path) -> None:
    router, _, _ = _router(
        tmp_path, _groq_openrouter(), {"groq": "k1", "openrouter": "k2"}
    )
    gate = router.diversity_gate({"gpt-20b", "qwen-27b"})
    assert gate.level == "WARN"
    assert set(gate.families_ready) == {"gpt-oss", "qwen"}


def test_cooled_down_provider_is_excluded(tmp_path) -> None:
    router, limiter, _ = _router(
        tmp_path, _groq_openrouter(), {"groq": "k1", "openrouter": "k2"}
    )
    fp = fingerprint_key("k1")
    limiter.report_429("groq", fp, "gpt-20b", retry_after=120)
    limiter.report_429("groq", fp, "qwen-27b", retry_after=120)
    gate = router.diversity_gate()
    assert set(gate.families_ready) == {"gemma", "nemotron"}
    assert gate.level == "WARN"


def test_exhausted_daily_quota_is_excluded(tmp_path) -> None:
    router, limiter, _ = _router(
        tmp_path, _groq_openrouter(), {"groq": "k1", "openrouter": "k2"}
    )
    limiter.set_usage_snapshot(
        [
            {"provider": "groq", "model": "gpt-20b", "count": 1000, "tokens": 0},
            {"provider": "groq", "model": "qwen-27b", "count": 1000, "tokens": 0},
        ],
        owner_key_ids={"groq": fingerprint_key("k1")},
    )
    gate = router.diversity_gate()
    assert "gpt-oss" not in gate.families_ready
    assert "qwen" not in gate.families_ready
    assert gate.level == "WARN"


def test_unfilled_limits_exclude_the_provider(tmp_path) -> None:
    providers = _groq_openrouter()
    providers["groq"][0]["limits"] = {"rpm": None}
    path = make_models_yaml(tmp_path, providers)
    config = load_models_config(path)
    router = ModelRouter(config=config, keys={"groq": "k1", "openrouter": "k2"})
    assert "groq" not in router.get_available_providers()
    gate = router.diversity_gate()
    assert "gpt-oss" not in gate.families_ready or "qwen" not in gate.families_ready


def test_enforce_minimum_blocks_zero_or_one_family(tmp_path) -> None:
    import pytest

    providers = {
        "pa": [{"id": "pa-m", "family": "llama", "roles": list(ALL)}],
        "pb": [{"id": "pb-m", "family": "qwen", "roles": list(ALL)}],
    }
    one, _, _ = _router(tmp_path, {"pa": providers["pa"]}, {"pa": "k1"})
    with pytest.raises(RuntimeError, match="at least 2 distinct usable model families"):
        one._enforce_minimum()
    two, _, _ = _router(tmp_path, providers, {"pa": "k1", "pb": "k2"})
    two._enforce_minimum()
    empty, _, _ = _router(tmp_path, providers, {})
    with pytest.raises(RuntimeError, match="at least 2 distinct usable model families"):
        empty._enforce_minimum()


def test_status_preflight_carry_diversity(monkeypatch) -> None:
    from fastapi.testclient import TestClient

    from src.main import app

    client = TestClient(app)
    res = client.get("/api/providers/status")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["diversity"]["level"] in ("OK", "WARN", "BLOCKED")
    assert "families_ready" in body["diversity"]

    pre = client.post(
        "/api/preflight",
        json={
            "question": "Is 2+2 4?",
            "time_budget_minutes": 3,
            "provider_keys": {},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
        },
    )
    assert pre.status_code == 200, pre.text
    assert pre.json()["diversity"]["level"] in ("OK", "WARN", "BLOCKED")


def test_one_family_team_is_rejected_before_routing(tmp_path) -> None:
    import pytest

    provider = {"pa": [{"id": "pa-m", "family": "llama", "roles": list(ALL)}]}
    router, _, _ = _router(tmp_path, provider, {"pa": "k1"})
    with pytest.raises(RuntimeError, match="at least 2 distinct usable model families"):
        router.route_team([{"agent_type": "solver"}])


def test_cooldown_hint_does_not_ask_to_add_already_configured_key(tmp_path) -> None:
    providers = {
        "groq": _groq_openrouter()["groq"],
        "gemini": [{"id": "gemini-3.8-flash", "family": "gemini", "roles": list(ALL)}],
        "mistral": [{"id": "mistral-small", "family": "mistral", "roles": list(ALL)}],
    }
    router, limiter, _ = _router(
        tmp_path,
        providers,
        {"groq": "k1", "gemini": "k2"},
    )
    limiter.report_429(
        "gemini", fingerprint_key("k2"), "gemini-3.8-flash", retry_after=60
    )
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    assert "gemini is cooling down after a rate limit" in gate.reasons[0]
    assert "Add a gemini key" not in gate.reasons[0]
    assert "mistral" in gate.reasons[0]


def test_exhausted_and_deselected_hints_do_not_ask_for_existing_key(tmp_path) -> None:
    providers = {
        **_groq_openrouter(),
        "gemini": [{"id": "gemini-3.8-flash", "family": "gemini", "roles": list(ALL)}],
    }
    router, limiter, _ = _router(
        tmp_path,
        providers,
        {"groq": "k1", "gemini": "k2"},
    )
    # Selection excludes openrouter (no key anyway) and gemini (has key, usable).
    gate_deselected = router.diversity_gate({"gpt-20b", "qwen-27b"})
    assert gate_deselected.level == "WARN"
    assert "Re-enable gemini in model selection" in gate_deselected.reasons[0]

    # Daily quota exhaustion on gemini: should report exhaustion, not missing key.
    limiter.set_usage_snapshot(
        [
            {
                "provider": "gemini",
                "model": "gemini-3.8-flash",
                "count": 1000,
                "tokens": 0,
            }
        ],
        owner_key_ids={"gemini": fingerprint_key("k2")},
    )
    gate_exhausted = router.diversity_gate()
    assert gate_exhausted.level == "WARN"
    assert "gemini daily quota is exhausted" in gate_exhausted.reasons[0]
    assert "Add a gemini key" not in gate_exhausted.reasons[0]


# ── Quota-metadata exclusions & blocked reasons (#188) ──────────────


def _write_metadata_catalog(
    tmp_path: Path, entries: dict[str, dict[str, Any]]
) -> ModelsConfig:
    from datetime import date

    import yaml

    today = date.today().isoformat()
    doc = {"providers": {}}
    for pid, spec in entries.items():
        limits = {"rpm": 30, "rpd": 1000, "tpm": 8000, "context_tokens": 128000}
        limits.update(spec.get("limits") or {})
        provider_doc = {
            "base": "openai-compatible",
            "url": "http://127.0.0.1:9/v1",
            "enabled": spec.get("enabled", True),
            "models": [
                {
                    "id": f"{pid}-m",
                    "family": spec["family"],
                    "roles": spec.get("roles", list(ALL)),
                    "scope": "model",
                    "limits": limits,
                }
            ],
        }
        if spec.get("include_source", True) and "quota_source" not in spec:
            provider_doc["quota_source"] = "https://example.test/limits"
        elif "quota_source" in spec:
            provider_doc["quota_source"] = spec["quota_source"]
        if spec.get("include_verified", True) and "quota_last_verified" not in spec:
            provider_doc["quota_last_verified"] = today
        elif "quota_last_verified" in spec:
            provider_doc["quota_last_verified"] = spec["quota_last_verified"]
        doc["providers"][pid] = provider_doc
    path = tmp_path / "models.yaml"
    path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")
    return load_models_config(path)


def test_metadata_hint_does_not_promise_three_families(
    tmp_path: Path, fake_key: str
) -> None:
    """One ready family plus one stale, unkeyed provider cannot reach three."""
    from datetime import date, timedelta

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "stale_p": {"family": "gemma", "quota_last_verified": stale_date},
        },
    )
    gate = ModelRouter(config=config, keys={"fresh_a": fake_key}).diversity_gate()
    assert gate.level == "BLOCKED"
    reason = gate.reasons[0]
    assert "stale: stale_p" in reason
    assert "needs a saved API key" in reason
    assert "to reach 3 families" not in reason


def test_warn_lists_metadata_excluded_providers_without_misleading_key_hint(
    tmp_path: Path, fake_key: str
) -> None:
    from datetime import date, timedelta

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "fresh_b": {"family": "gemini"},
            "stale_p": {"family": "gemma", "quota_last_verified": stale_date},
            "missing_p": {
                "family": "nemotron",
                "include_source": False,
                "include_verified": False,
            },
            "invalid_p": {
                "family": "deepseek",
                "quota_source": "http://insecure.test/limits",
            },
            "incomplete_p": {"family": "mistral", "limits": {"rpd": None}},
        },
    )
    router = ModelRouter(config=config, keys={"fresh_a": fake_key, "fresh_b": "k2"})
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    reason = gate.reasons[0]
    assert "No additional fresh providers are available" in reason
    assert "Add another provider key" not in reason
    assert "stale: stale_p" in reason
    assert "missing: missing_p" in reason
    assert "invalid: invalid_p" in reason
    assert "incomplete: incomplete_p" in reason
    assert fake_key not in reason


def test_blocked_one_family_and_enforce_minimum_identify_excluded_providers(
    tmp_path: Path, fake_key: str
) -> None:
    from datetime import date, timedelta

    import pytest

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "stale_p": {"family": "gemma", "quota_last_verified": stale_date},
            "incomplete_p": {"family": "mistral", "limits": {"rpd": None}},
            "missing_p": {
                "family": "llama",
                "include_source": False,
                "include_verified": False,
            },
        },
    )
    router = ModelRouter(config=config, keys={"fresh_a": fake_key})
    gate = router.diversity_gate()
    assert gate.level == "BLOCKED"
    assert "stale: stale_p" in gate.reasons[0]
    assert "incomplete: incomplete_p" in gate.reasons[0]
    assert "missing: missing_p" in gate.reasons[0]
    assert fake_key not in gate.reasons[0]

    with pytest.raises(RuntimeError) as exc_info:
        router._enforce_minimum()
    msg = str(exc_info.value)
    assert "stale: stale_p" in msg
    assert "incomplete: incomplete_p" in msg
    assert fake_key not in msg


def test_blocked_missing_critic_role_and_zero_families_name_excluded_providers(
    tmp_path: Path,
) -> None:
    from datetime import date, timedelta

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "solver_a": {"family": "llama", "roles": ["solver"]},
            "solver_b": {"family": "qwen", "roles": ["solver"]},
            "critic_stale": {
                "family": "mistral",
                "roles": ["critic"],
                "quota_last_verified": stale_date,
            },
        },
    )
    router = ModelRouter(config=config, keys={"solver_a": "k1", "solver_b": "k2"})
    gate = router.diversity_gate()
    assert gate.level == "BLOCKED"
    assert "critic" in gate.reasons[0]
    assert "stale: critic_stale" in gate.reasons[0]

    empty_router = ModelRouter(config=config, keys={})
    empty_gate = empty_router.diversity_gate()
    assert empty_gate.level == "BLOCKED"
    assert "stale: critic_stale" in empty_gate.reasons[0]


def test_duplicate_family_excluded_provider_is_not_suggested_as_fix(
    tmp_path: Path,
) -> None:
    from datetime import date, timedelta

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "fresh_b": {"family": "gemini"},
            "dup_stale": {"family": "gpt-oss", "quota_last_verified": stale_date},
        },
    )
    router = ModelRouter(config=config, keys={"fresh_a": "k1", "fresh_b": "k2"})
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    assert "dup_stale" not in gate.reasons[0]


def test_primary_cooldown_hint_appends_metadata_exclusion_context(
    tmp_path: Path,
) -> None:
    from datetime import date, timedelta

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "fresh_b": {"family": "qwen"},
            "cooling_c": {"family": "gemini"},
            "stale_d": {"family": "gemma", "quota_last_verified": stale_date},
        },
    )
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(
        config=config,
        keys={"fresh_a": "k1", "fresh_b": "k2", "cooling_c": "k3"},
        limiter=limiter,
    )
    limiter.report_429(
        "cooling_c", fingerprint_key("k3"), "cooling_c-m", retry_after=60
    )
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    assert "gemini is cooling down after a rate limit" in gate.reasons[0]
    assert "stale: stale_d" in gate.reasons[0]


def test_diversity_gate_rechecks_staleness_after_init(tmp_path: Path) -> None:
    from datetime import date, timedelta

    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {"family": "gpt-oss"},
            "pb": {"family": "qwen"},
            "pc": {"family": "gemini"},
        },
    )
    router = ModelRouter(config=config, keys={"pa": "k1", "pb": "k2", "pc": "k3"})
    assert router.diversity_gate().level == "OK"

    # Simulate pc's metadata expiring while the router stays alive.
    config.providers["pc"].quota_last_verified = date.today() - timedelta(days=30)
    gate = router.diversity_gate()
    assert gate.level == "WARN"
    assert "gemini" not in gate.families_ready
    assert "stale: pc" in gate.reasons[0]
    assert {pid for pid, _, _ in router._role_models("solver")} == {"pa", "pb"}
    assert {pid for pid, _, _ in router._role_models("critic")} == {"pa", "pb"}

    # Disabled providers are excluded from _role_models() as well.
    config.providers["pb"].enabled = False
    assert {pid for pid, _, _ in router._role_models("solver")} == {"pa"}
    assert {pid for pid, _, _ in router._role_models("critic")} == {"pa"}


def test_diversity_gate_uses_single_date_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod
    from src.providers.config import QUOTA_METADATA_MAX_AGE_DAYS

    day_one = date(2026, 12, 19)
    boundary_verified = day_one - timedelta(days=QUOTA_METADATA_MAX_AGE_DAYS)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {"family": "gpt-oss", "quota_last_verified": day_one.isoformat()},
            "pb": {"family": "qwen", "quota_last_verified": day_one.isoformat()},
            "boundary_c": {
                "family": "gemini",
                "quota_last_verified": boundary_verified.isoformat(),
            },
        },
    )

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)
    router = ModelRouter(
        config=config, keys={"pa": "k1", "pb": "k2", "boundary_c": "k3"}
    )

    calls = 0

    class _RolloverDate(date):
        @classmethod
        def today(cls) -> date:
            nonlocal calls
            calls += 1
            return day_one if calls == 1 else day_one + timedelta(days=1)

    monkeypatch.setattr(config_mod, "date", _RolloverDate)
    monkeypatch.setattr(router_mod, "date", _RolloverDate)
    gate = router.diversity_gate()
    assert calls == 1
    assert gate.level == "OK"
    assert set(gate.families_ready) == {"gpt-oss", "qwen", "gemini"}


def test_api_run_blocked_evaluates_diversity_gate_once_and_cleans_up(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_key: str
) -> None:
    from datetime import date, timedelta

    from fastapi.testclient import TestClient

    import src.api.request_context as req_ctx
    import src.api.run as run_api
    from src.main import app

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "stale_p": {"family": "gemma", "quota_last_verified": stale_date},
        },
    )
    from src.providers.config import ModelsConfig

    filtered_config = ModelsConfig(providers={"fresh_a": config.providers["fresh_a"]})
    router = ModelRouter(config=filtered_config, keys={"fresh_a": fake_key})
    calls = 0
    original_gate = router.diversity_gate

    def _counting_gate(allowed_models: set[str] | None = None) -> DiversityGate:
        nonlocal calls
        calls += 1
        return original_gate(allowed_models)

    monkeypatch.setattr(router, "diversity_gate", _counting_gate)
    reset_tokens: list[object] = []
    closed = False

    class _TrackingLimiter:
        def reset_usage_snapshot(self, token: object) -> None:
            reset_tokens.append(token)

    class _TrackingContext(req_ctx.RequestContext):
        async def aclose(self) -> None:
            nonlocal closed
            closed = True

    async def _fake_verify(
        provider_keys: dict[str, str], selected: list[str], **_: Any
    ) -> tuple[dict[str, str], list[str], list[str]]:
        return {"fresh_a": fake_key}, ["fresh_a-m"], []

    def _fake_build(*args: Any, **kwargs: Any) -> _TrackingContext:
        return _TrackingContext(
            router=router,
            allowed={"fresh_a-m"},
            quota_snapshot_token="tok-123",
        )

    monkeypatch.setattr(run_api, "verify_run_provider_keys", _fake_verify)
    monkeypatch.setattr(run_api, "build_request_context", _fake_build)
    monkeypatch.setattr(run_api, "get_limiter", lambda: _TrackingLimiter())
    monkeypatch.setattr(req_ctx, "load_models_config", lambda: config)

    res = TestClient(app).post(
        "/api/run",
        json={
            "question": "Is 2+2 equal to 4?",
            "time_budget_minutes": 3,
            "provider_keys": {"fresh_a": fake_key},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
        },
    )
    assert res.status_code == 400
    assert calls == 1
    assert reset_tokens == ["tok-123"]
    assert closed is True
    assert "stale: stale_p" not in res.json()["detail"]
    assert fake_key not in res.text


@pytest.mark.parametrize("verified_count", [0, 1])
def test_api_run_blocked_metadata_exclusion_uses_full_catalog_when_empty(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
    verified_count: int,
) -> None:
    """No-keys/no-selection runs use the full catalog and list stale providers;
    partially verified runs restricted to fresh_a-m omit unkeyed stale ones."""
    from datetime import date, timedelta

    from fastapi.testclient import TestClient

    import src.api.request_context as req_ctx
    import src.providers.router as router_mod
    import src.api.run as run_api
    from src.main import app

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "stale_p": {"family": "gemma", "quota_last_verified": stale_date},
        },
    )

    async def _fake_verify(
        provider_keys: dict[str, str], selected: list[str], **_: Any
    ) -> tuple[dict[str, str], list[str], list[str]]:
        if verified_count == 0:
            return {}, [], ["No API keys were supplied for this run."]
        return {"fresh_a": fake_key}, ["fresh_a-m"], []

    monkeypatch.setattr(run_api, "verify_run_provider_keys", _fake_verify)
    monkeypatch.setattr(req_ctx, "load_models_config", lambda: config)
    monkeypatch.setattr(router_mod, "load_models_config", lambda: config)

    res = TestClient(app).post(
        "/api/run",
        json={
            "question": "Is 2+2 equal to 4?",
            "time_budget_minutes": 3,
            "provider_keys": {"fresh_a": fake_key} if verified_count else {},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
        },
    )
    assert res.status_code == 400
    body = res.json()
    assert body["code"] == "blocked_no_usable_keys"
    if verified_count == 0:
        assert "stale: stale_p" in body["detail"]
    else:
        assert "stale: stale_p" not in body["detail"]
    assert fake_key not in res.text


@pytest.mark.parametrize(
    ("verified", "issues", "expected"),
    [
        (["solve_a", "solve_b"], [], "critic role(s)"),
        ([], ["groq: stale quota"], "Provider readiness: groq: stale quota"),
    ],
)
def test_api_run_blocked_detail_explains_the_cause(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_key: str,
    verified: list[str],
    issues: list[str],
    expected: str,
) -> None:
    """Two solver-only families are blocked, and rejected keys are explained."""
    from fastapi.testclient import TestClient

    import src.api.request_context as req_ctx
    import src.api.run as run_api
    import src.providers.router as router_mod
    from src.main import app

    config = _write_metadata_catalog(
        tmp_path,
        {
            "solve_a": {"family": "gpt-oss", "roles": ["solver"]},
            "solve_b": {"family": "gemma", "roles": ["solver"]},
        },
    )

    async def _fake_verify(
        provider_keys: dict[str, str], selected: list[str], **_: Any
    ) -> tuple[dict[str, str], list[str], list[str]]:
        return (
            {provider: fake_key for provider in verified},
            [f"{provider}-m" for provider in verified],
            issues,
        )

    monkeypatch.setattr(run_api, "verify_run_provider_keys", _fake_verify)
    monkeypatch.setattr(req_ctx, "load_models_config", lambda: config)
    monkeypatch.setattr(router_mod, "load_models_config", lambda: config)

    res = TestClient(app).post(
        "/api/run",
        json={
            "question": "Is 2+2 equal to 4?",
            "time_budget_minutes": 3,
            "provider_keys": {"solve_a": fake_key, "solve_b": fake_key},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
        },
    )
    assert res.status_code == 400
    assert res.json()["code"] == "blocked_no_usable_keys"
    assert expected in res.json()["detail"]
    assert fake_key not in res.text


def test_api_run_blocked_includes_router_metadata_exclusion_detail(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_key: str
) -> None:
    """Verify the gate's metadata-exclusion reason passes into the 400 detail."""
    from datetime import date, timedelta

    from fastapi.testclient import TestClient

    import src.api.request_context as req_ctx
    import src.api.run as run_api
    from src.main import app

    stale_date = (date.today() - timedelta(days=30)).isoformat()
    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {"family": "gpt-oss"},
            "stale_p": {"family": "gemma", "quota_last_verified": stale_date},
        },
    )
    router = ModelRouter(config=config, keys={"fresh_a": fake_key})

    async def _fake_verify(
        provider_keys: dict[str, str], selected: list[str], **_: Any
    ) -> tuple[dict[str, str], list[str], list[str]]:
        return {"fresh_a": fake_key}, ["fresh_a-m"], []

    def _fake_build(*args: Any, **kwargs: Any) -> req_ctx.RequestContext:
        return req_ctx.RequestContext(router=router, allowed=set())

    monkeypatch.setattr(run_api, "verify_run_provider_keys", _fake_verify)
    monkeypatch.setattr(run_api, "build_request_context", _fake_build)
    monkeypatch.setattr(req_ctx, "load_models_config", lambda: config)

    res = TestClient(app).post(
        "/api/run",
        json={
            "question": "Is 2+2 equal to 4?",
            "time_budget_minutes": 3,
            "provider_keys": {"fresh_a": fake_key},
            "model_selection": {"selected": [], "pins": {}},
            "usage_snapshot": [],
        },
    )
    assert res.status_code == 400
    body = res.json()
    assert body["code"] == "blocked_no_usable_keys"
    assert "stale: stale_p" in body["detail"]
    assert fake_key not in res.text


def test_capacity_snapshots_exclude_expired_and_disabled_providers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod
    from src.api.executions import _build_preflight
    from src.orchestration.planner import PlanSchema, Planner
    from src.providers.config import QUOTA_METADATA_MAX_AGE_DAYS

    day_one = date(2026, 12, 19)
    boundary_verified = day_one - timedelta(days=QUOTA_METADATA_MAX_AGE_DAYS)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {"family": "gpt-oss", "quota_last_verified": day_one.isoformat()},
            "pb": {"family": "qwen", "quota_last_verified": day_one.isoformat()},
            "pc": {
                "family": "gemini",
                "quota_last_verified": boundary_verified.isoformat(),
            },
        },
    )

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(
        config=config,
        keys={"pa": "k1", "pb": "k2", "pc": "k3"},
        limiter=limiter,
    )

    assert {e["provider"] for e in router.quota_snapshot()} == {"pa", "pb", "pc"}
    initial_estimate = router.capacity_estimate(time_budget_minutes=5)
    assert set(initial_estimate["per_provider"]) == {"pa", "pb", "pc"}
    initial_preflight = _build_preflight(
        "Compare approaches", tier=5, router_override=router
    )

    # Simulate pc's metadata expiring while the router stays alive.
    config.providers["pc"].quota_last_verified = day_one - timedelta(days=30)
    assert {e["provider"] for e in router.quota_snapshot()} == {"pa", "pb"}
    expired_estimate = router.capacity_estimate(time_budget_minutes=5)
    assert set(expired_estimate["per_provider"]) == {"pa", "pb"}
    assert expired_estimate["total"] < initial_estimate["total"]

    expired_preflight = _build_preflight(
        "Compare approaches", tier=5, router_override=router
    )
    assert expired_preflight.affordable_calls < initial_preflight.affordable_calls

    planner = Planner(router=router)
    schema = PlanSchema(
        problem_type="general",
        complexity="medium",
        needs_research=False,
        reasoning="test",
    )
    team_plan = planner._capacity_plan(schema, ["solver", "critic"], rounds=2, tier=5)
    assert team_plan is not None
    assert team_plan.affordable_calls == expired_preflight.affordable_calls

    # Disabled providers are excluded from both capacity snapshots as well.
    config.providers["pb"].enabled = False
    assert {e["provider"] for e in router.quota_snapshot()} == {"pa"}
    disabled_estimate = router.capacity_estimate(time_budget_minutes=5)
    assert set(disabled_estimate["per_provider"]) == {"pa"}

    # Each snapshot method captures date.today() once (no mid-call rollover split).
    config.providers["pb"].enabled = True
    config.providers["pc"].quota_last_verified = boundary_verified
    for method in (
        router.quota_snapshot,
        lambda: router.capacity_estimate(time_budget_minutes=5),
    ):
        calls = 0

        class _RolloverDate(date):
            @classmethod
            def today(cls) -> date:
                nonlocal calls
                calls += 1
                return day_one if calls == 1 else day_one + timedelta(days=1)

        monkeypatch.setattr(config_mod, "date", _RolloverDate)
        monkeypatch.setattr(router_mod, "date", _RolloverDate)
        result = method()
        assert calls == 1
        if isinstance(result, list):
            assert {e["provider"] for e in result} == {"pa", "pb", "pc"}
        else:
            assert set(result["per_provider"]) == {"pa", "pb", "pc"}


def test_last_resort_skips_expired_and_disabled_providers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod

    day_one = date(2026, 12, 19)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {
                "family": "gpt-oss",
                "roles": ["solver", "critic"],
                "quota_last_verified": day_one.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_last_verified": day_one.isoformat(),
            },
        },
    )

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)
    router = ModelRouter(config=config, keys={"pa": "k1", "pb": "k2"})

    # Expire the first provider after init; last resort must pick pb.
    config.providers["pa"].quota_last_verified = day_one - timedelta(days=30)
    decision = router.route("researcher")
    assert decision.provider_name == "pb"
    assert decision.reason == "last resort: first live model"

    # Disable the remaining provider; last resort must raise instead of routing.
    config.providers["pb"].enabled = False
    with pytest.raises(RuntimeError, match="No routable model provider"):
        router.route("researcher")
    with pytest.raises(RuntimeError, match="No routable model provider"):
        router._last_resort("researcher")
    with pytest.raises(RuntimeError, match="at least 2 distinct usable model families"):
        router.route_team([{"role": "researcher", "agent_type": "researcher"}])


def test_route_ignores_expired_and_disabled_prefer_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod

    day_one = date(2026, 12, 19)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {"family": "gpt-oss", "quota_last_verified": day_one.isoformat()},
            "pb": {"family": "qwen", "quota_last_verified": day_one.isoformat()},
        },
    )

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(config=config, keys={"pa": "k1", "pb": "k2"}, limiter=limiter)

    assert router.route("solver", prefer_provider="pa").provider_name == "pa"

    # Stale preferred provider is omitted from capacity_estimate; must still be skipped.
    config.providers["pa"].quota_last_verified = day_one - timedelta(days=30)
    assert "pa" not in router.capacity_estimate()["per_provider"]
    assert router.route("solver", prefer_provider="pa").provider_name == "pb"

    # Disabled preferred provider must also fall back to the routable alternative.
    config.providers["pa"].quota_last_verified = day_one
    config.providers["pa"].enabled = False
    assert router.route("solver", prefer_provider="pa").provider_name == "pb"


def test_route_uses_single_date_snapshot_and_missing_affordability_fails_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod
    from src.providers.config import QUOTA_METADATA_MAX_AGE_DAYS

    day_one = date(2026, 12, 19)
    boundary_verified = day_one - timedelta(days=QUOTA_METADATA_MAX_AGE_DAYS)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {
                "family": "gpt-oss",
                "roles": ["solver", "critic"],
                "quota_last_verified": boundary_verified.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_last_verified": day_one.isoformat(),
            },
        },
    )

    class _FrozenDayOne(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDayOne)
    monkeypatch.setattr(router_mod, "date", _FrozenDayOne)
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(config=config, keys={"pa": "k1", "pb": "k2"}, limiter=limiter)

    # route() with a rollover between calls must read date.today() once and stay on day_one.
    calls = 0

    class _RolloverFromDayOne(date):
        @classmethod
        def today(cls) -> date:
            nonlocal calls
            calls += 1
            return day_one if calls == 1 else day_one + timedelta(days=1)

    monkeypatch.setattr(config_mod, "date", _RolloverFromDayOne)
    monkeypatch.setattr(router_mod, "date", _RolloverFromDayOne)
    assert router.route("solver", prefer_provider="pa").provider_name == "pa"
    assert calls == 1

    # _candidates() must also read date.today() once across _affordable() and _role_models().
    calls = 0
    candidates = router._candidates("solver", time_budget_minutes=5)
    assert calls == 1
    assert [pid for pid, _, _ in candidates] == ["pa", "pb"]

    # Starting on day_one + 1 excludes expired pa cleanly with a single date read.
    calls = 0

    class _RolloverFromDayTwo(date):
        @classmethod
        def today(cls) -> date:
            nonlocal calls
            calls += 1
            return day_one + timedelta(days=1) if calls == 1 else day_one

    monkeypatch.setattr(config_mod, "date", _RolloverFromDayTwo)
    monkeypatch.setattr(router_mod, "date", _RolloverFromDayTwo)
    assert router.route("solver", prefer_provider="pa").provider_name == "pb"
    assert calls == 1

    # Direct today override on capacity_estimate() matches the date boundary.
    assert set(
        router.capacity_estimate(time_budget_minutes=5, today=day_one)["per_provider"]
    ) == {"pa", "pb"}
    assert set(
        router.capacity_estimate(
            time_budget_minutes=5, today=day_one + timedelta(days=1)
        )["per_provider"]
    ) == {"pb"}

    # Missing affordability entries fail closed instead of defaulting to True.
    monkeypatch.setattr(config_mod, "date", _FrozenDayOne)
    monkeypatch.setattr(router_mod, "date", _FrozenDayOne)
    monkeypatch.setattr(
        router,
        "_affordable",
        lambda time_budget_minutes, *, today=None: {"pb": True},
    )
    assert router.route("solver", prefer_provider="pa").provider_name == "pb"
    assert [
        pid for pid, _, _ in router._candidates("solver", time_budget_minutes=5)
    ] == ["pb"]


def test_empty_model_provider_is_not_routable_and_skipped_by_last_resort(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date

    import src.providers.config as config_mod
    import src.providers.router as router_mod

    day_one = date(2026, 12, 19)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {
                "family": "gpt-oss",
                "roles": ["solver", "critic"],
                "quota_last_verified": day_one.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_last_verified": day_one.isoformat(),
            },
        },
    )

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(config=config, keys={"pa": "k1", "pb": "k2"}, limiter=limiter)

    # Empty out pa's model list while it remains live in self._providers.
    config.providers["pa"].models = []
    assert (
        router._provider_is_routable("pa", config.providers["pa"], today=day_one)
        is False
    )
    assert "pa" not in router.capacity_estimate(today=day_one)["per_provider"]
    assert "pa" not in {e["provider"] for e in router.quota_snapshot()}
    assert router.route("solver", prefer_provider="pa").provider_name == "pb"
    assert router._last_resort("researcher").provider_name == "pb"
    assert router.route("researcher").provider_name == "pb"

    # With pb disabled too, routing must raise RuntimeError rather than IndexError.
    config.providers["pb"].enabled = False
    with pytest.raises(RuntimeError, match="No routable model provider"):
        router._last_resort("researcher")
    with pytest.raises(RuntimeError, match="No routable model provider"):
        router.route("researcher")


def test_route_team_uses_single_date_snapshot_across_midnight_rollover(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod
    from src.providers.config import QUOTA_METADATA_MAX_AGE_DAYS

    day_one = date(2026, 12, 19)
    boundary_verified = day_one - timedelta(days=QUOTA_METADATA_MAX_AGE_DAYS)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {
                "family": "gpt-oss",
                "roles": ["solver", "critic"],
                "quota_last_verified": boundary_verified.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_last_verified": day_one.isoformat(),
            },
        },
    )

    class _FrozenDayOne(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDayOne)
    monkeypatch.setattr(router_mod, "date", _FrozenDayOne)
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(config=config, keys={"pa": "k1", "pb": "k2"}, limiter=limiter)

    calls = 0

    class _RolloverFromDayOne(date):
        @classmethod
        def today(cls) -> date:
            nonlocal calls
            calls += 1
            return day_one if calls == 1 else day_one + timedelta(days=1)

    monkeypatch.setattr(config_mod, "date", _RolloverFromDayOne)
    monkeypatch.setattr(router_mod, "date", _RolloverFromDayOne)
    routing = router.route_team(
        [
            {"agent_type": "solver"},
            {"agent_type": "critic"},
            {"agent_type": "researcher"},
        ],
        time_budget_minutes=5,
    )
    assert calls == 1
    assert [d.family for d in routing.decisions[:2]] == ["gpt-oss", "qwen"]
    assert routing.decisions[0].family != routing.decisions[1].family
    assert routing.decisions[2].provider_name == "pa"

    # Starting on day_one + 1 excludes expired pa in the gate with one date read.
    calls = 0

    class _RolloverFromDayTwo(date):
        @classmethod
        def today(cls) -> date:
            nonlocal calls
            calls += 1
            return day_one + timedelta(days=1) if calls == 1 else day_one

    monkeypatch.setattr(config_mod, "date", _RolloverFromDayTwo)
    monkeypatch.setattr(router_mod, "date", _RolloverFromDayTwo)
    with pytest.raises(RuntimeError, match="at least 2 distinct usable model families"):
        router.route_team([{"agent_type": "solver"}, {"agent_type": "critic"}])
    assert calls == 1


def test_metadata_exclusions_respect_allowed_models(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod

    day_one = date(2026, 12, 19)
    stale_date = (day_one - timedelta(days=30)).isoformat()

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)

    config = _write_metadata_catalog(
        tmp_path,
        {
            "fresh_a": {
                "family": "gpt-oss",
                "quota_last_verified": day_one.isoformat(),
            },
            "fresh_b": {"family": "qwen", "quota_last_verified": day_one.isoformat()},
            "stale_p": {"family": "gemma", "quota_last_verified": stale_date},
        },
    )
    router = ModelRouter(config=config, keys={"fresh_a": "k1", "fresh_b": "k2"})

    # WARN: excluding stale_p's model omits it from the suggestion.
    warn_excluded = router.diversity_gate(allowed_models={"fresh_a-m", "fresh_b-m"})
    assert warn_excluded.level == "WARN"
    assert "stale_p" not in warn_excluded.reasons[0]

    # WARN: including stale_p's model reports it.
    warn_included = router.diversity_gate(
        allowed_models={"fresh_a-m", "fresh_b-m", "stale_p-m"}
    )
    assert warn_included.level == "WARN"
    assert "stale: stale_p" in warn_included.reasons[0]

    # BLOCKED (1 family): excluding stale_p's model omits it.
    blocked_excluded = router.diversity_gate(allowed_models={"fresh_a-m"})
    assert blocked_excluded.level == "BLOCKED"
    assert "stale_p" not in blocked_excluded.reasons[0]
    assert (
        "1 distinct solver/critic model family is ready" in blocked_excluded.reasons[0]
    )

    # BLOCKED (1 family): including stale_p's model reports it.
    blocked_included = router.diversity_gate(allowed_models={"fresh_a-m", "stale_p-m"})
    assert blocked_included.level == "BLOCKED"
    assert "stale: stale_p" in blocked_included.reasons[0]

    # BLOCKED (0 families): missing roles branch omits stale_p when excluded.
    empty_router = ModelRouter(config=config, keys={})
    empty_gate = empty_router.diversity_gate(allowed_models={"fresh_a-m"})
    assert empty_gate.level == "BLOCKED"
    assert "stale_p" not in empty_gate.reasons[0]
    assert "critic and solver role(s)" in empty_gate.reasons[0]


def test_missing_role_metadata_exclusions_respect_allowed_models(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod

    day_one = date(2026, 12, 19)
    stale_date = (day_one - timedelta(days=30)).isoformat()

    class _FrozenDate(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDate)
    monkeypatch.setattr(router_mod, "date", _FrozenDate)

    config = _write_metadata_catalog(
        tmp_path,
        {
            "solver_a": {
                "family": "llama",
                "roles": ["solver"],
                "quota_last_verified": day_one.isoformat(),
            },
            "solver_b": {
                "family": "qwen",
                "roles": ["solver"],
                "quota_last_verified": day_one.isoformat(),
            },
            "critic_stale": {
                "family": "mistral",
                "roles": ["critic"],
                "quota_last_verified": stale_date,
            },
        },
    )
    router = ModelRouter(config=config, keys={"solver_a": "k1", "solver_b": "k2"})

    gate_excluded = router.diversity_gate(allowed_models={"solver_a-m", "solver_b-m"})
    assert gate_excluded.level == "BLOCKED"
    assert "critic" in gate_excluded.reasons[0]
    assert "critic_stale" not in gate_excluded.reasons[0]

    gate_included = router.diversity_gate(
        allowed_models={"solver_a-m", "solver_b-m", "critic_stale-m"}
    )
    assert gate_included.level == "BLOCKED"
    assert "critic" in gate_included.reasons[0]
    assert "stale: critic_stale" in gate_included.reasons[0]

    gate_auto = router.diversity_gate(allowed_models=None)
    assert gate_auto.level == "BLOCKED"
    assert "critic" in gate_auto.reasons[0]
    assert "stale: critic_stale" in gate_auto.reasons[0]


def test_route_for_planning_uses_single_date_snapshot_across_midnight_rollover(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta

    import src.providers.config as config_mod
    import src.providers.router as router_mod
    from src.providers.config import QUOTA_METADATA_MAX_AGE_DAYS

    day_one = date(2026, 12, 19)
    boundary_verified = day_one - timedelta(days=QUOTA_METADATA_MAX_AGE_DAYS)
    config = _write_metadata_catalog(
        tmp_path,
        {
            "pa": {
                "family": "gpt-oss",
                "roles": ["solver", "critic", "planner"],
                "quota_last_verified": boundary_verified.isoformat(),
            },
            "pb": {
                "family": "qwen",
                "roles": ["solver", "critic"],
                "quota_last_verified": day_one.isoformat(),
            },
        },
    )

    class _FrozenDayOne(date):
        @classmethod
        def today(cls) -> date:
            return day_one

    monkeypatch.setattr(config_mod, "date", _FrozenDayOne)
    monkeypatch.setattr(router_mod, "date", _FrozenDayOne)
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(config=config, keys={"pa": "k1", "pb": "k2"}, limiter=limiter)

    calls = 0

    class _RolloverFromDayOne(date):
        @classmethod
        def today(cls) -> date:
            nonlocal calls
            calls += 1
            return day_one if calls == 1 else day_one + timedelta(days=1)

    monkeypatch.setattr(config_mod, "date", _RolloverFromDayOne)
    monkeypatch.setattr(router_mod, "date", _RolloverFromDayOne)
    decision = router.route_for_planning()
    assert calls == 1
    assert decision.provider_name == "pa"
    assert decision.role == "planner"

    calls = 0

    class _RolloverFromDayTwo(date):
        @classmethod
        def today(cls) -> date:
            nonlocal calls
            calls += 1
            return day_one + timedelta(days=1) if calls == 1 else day_one

    monkeypatch.setattr(config_mod, "date", _RolloverFromDayTwo)
    monkeypatch.setattr(router_mod, "date", _RolloverFromDayTwo)
    with pytest.raises(RuntimeError, match="at least 2 distinct usable model families"):
        router.route_for_planning()
    assert calls == 1
