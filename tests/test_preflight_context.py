"""Group 1 backend tests: shared request context + POST /api/preflight.

All offline: fake keys only ever reach ModelRouter construction (no
network), endpoint tests stub the builder. Canary strings must appear in
no response or log.
"""

import logging
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

CANARY_PROV = "gsk-CANARY-CTX-D4E5F6"
CANARY_SEARCH = "tvly-CANARY-CTX-A1B2C3"
CANARY_Q = "Canary context question ZULU-78: why do hummingbirds hum?"


def _ctx(**over):
    from src.api.request_context import build_request_context

    args = {
        "provider_keys": {},
        "search_keys": None,
        "selected": [],
        "pins": {},
        "usage_snapshot": [],
    }
    args.update(over)
    # Keep tests independent of production models.yaml freshness. Offline
    # tests use a temporary, explicit synthetic catalog for provider keys.
    import tempfile
    from pathlib import Path
    from unittest.mock import patch

    from tests.conftest import make_models_yaml

    with tempfile.TemporaryDirectory() as tmp:
        path = make_models_yaml(
            Path(tmp),
            {
                "groq": [
                    {
                        "id": "openai/gpt-oss-20b",
                        "family": "gpt-oss",
                        "roles": ["solver", "critic", "planner"],
                    }
                ],
                "openrouter": [
                    {
                        "id": "google/gemma-4-26b-a4b-it:free",
                        "family": "gemma",
                        "roles": ["solver", "critic", "planner"],
                    }
                ],
                "cerebras": [
                    {
                        "id": "gpt-oss-120b",
                        "family": "qwen",
                        "roles": ["solver", "critic", "planner"],
                    }
                ],
            },
        )
        with patch("src.providers.config.default_catalog_path", return_value=path):
            return build_request_context(
                args["provider_keys"],
                args["search_keys"],
                args["selected"],
                args["pins"],
                args["usage_snapshot"],
            )


def test_builder_empty_keys_is_blocked() -> None:
    from src.api.request_context import _diversity_is_blocked

    ctx = _ctx()
    assert ctx.allowed == set()
    assert ctx.pins == {}
    assert ctx.has_search_key is False
    assert _diversity_is_blocked(ctx.router, ctx.allowed) is True


def test_builder_fake_keys_offline() -> None:
    from src.api.request_context import _diversity_is_blocked

    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV, "openrouter": "sk-CANARY-OPENROUTER"}
    )
    assert _diversity_is_blocked(ctx.router, ctx.allowed) is False
    assert isinstance(ctx.quota_snapshot, list)


def test_builder_selection_and_search_flag() -> None:
    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV},
        search_keys={"tavily": CANARY_SEARCH},
        selected=["openai/gpt-oss-20b"],
        pins={"solver": "openai/gpt-oss-20b"},
    )
    assert ctx.allowed == {"openai/gpt-oss-20b"}
    assert ctx.pins == {"solver": "openai/gpt-oss-20b"}
    assert ctx.has_search_key is True


def test_unknown_selected_model_is_rejected() -> None:
    from src.providers.router import PinViolationError

    with pytest.raises(PinViolationError, match="not in the enabled model catalog"):
        _ctx(
            provider_keys={"groq": CANARY_PROV},
            selected=["not-a-real-model"],
        )


def test_single_family_request_context_is_blocked() -> None:
    from src.api.request_context import _diversity_is_blocked

    ctx = _ctx(provider_keys={"groq": CANARY_PROV})
    assert _diversity_is_blocked(ctx.router, ctx.allowed) is True


def test_builder_empty_search_value_means_keyless() -> None:
    ctx = _ctx(search_keys={"tavily": ""})
    assert ctx.has_search_key is False


def test_cross_provider_pin_uses_matching_provider_adapter() -> None:
    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-123"},
        pins={"critic": "gpt-oss-120b"},
    )

    decision = ctx.router.route("critic")

    assert decision.model == "gpt-oss-120b"
    assert decision.provider_name == "cerebras"
    assert decision.provider is ctx.router._w._providers["cerebras"]
    assert (
        ctx.router.fallback_for(decision, RuntimeError("simulated provider failure"))
        is None
    )


def test_pin_without_provider_key_fails_clearly() -> None:
    from src.providers.router import PinViolationError

    with pytest.raises(PinViolationError, match="not configured or available"):
        _ctx(
            provider_keys={"groq": CANARY_PROV},
            pins={"critic": "gpt-oss-120b"},
        )


def test_pin_excluded_by_model_selection_is_rejected() -> None:
    from src.providers.router import PinViolationError

    with pytest.raises(
        PinViolationError, match="excluded by the current model selection"
    ):
        _ctx(
            provider_keys={"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-123"},
            selected=["openai/gpt-oss-20b"],
            pins={"critic": "gpt-oss-120b"},
        )


def test_critic_pin_sharing_solver_family_is_rejected() -> None:
    from src.providers.router import PinViolationError

    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV, "openrouter": "sk-TEST-KEY-456"},
        pins={
            "solver": "openai/gpt-oss-20b",
            "critic": "openai/gpt-oss-20b",
        },
    )

    with pytest.raises(PinViolationError, match="critic in a solver's family"):
        ctx.router.route_team(
            [
                {"agent_type": "solver", "role_description": "Solve the problem"},
                {"agent_type": "critic", "role_description": "Review the solution"},
            ]
        )


def test_unpinned_routing_keeps_router_choice() -> None:
    ctx = _ctx(provider_keys={"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-123"})

    decision = ctx.router.route("critic")

    assert decision.provider_name == "groq"
    assert decision.model == "openai/gpt-oss-20b"


def test_unpinned_fallback_delegates_to_wrapped_router() -> None:
    """A pin on one role must not break retries for every other role."""
    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-123"},
        pins={"critic": "gpt-oss-120b"},
    )

    decision = ctx.router.route("solver")
    fallback = ctx.router.fallback_for(
        decision, RuntimeError("simulated provider failure")
    )

    assert fallback is not None
    assert (fallback.provider_name, fallback.model) != (
        decision.provider_name,
        decision.model,
    )
    assert "RuntimeError" in fallback.reason


def _ctx_with_catalog(catalog: dict, **over: object) -> object:
    """Build a request context against a custom synthetic catalog."""
    import tempfile
    from pathlib import Path
    from unittest.mock import patch

    from src.api.request_context import build_request_context
    from src.providers.config import load_models_config
    from src.providers.quota import QuotaLimiter
    from tests.conftest import make_models_yaml

    args: dict = {
        "provider_keys": {},
        "search_keys": None,
        "selected": [],
        "pins": {},
        "usage_snapshot": [],
    }
    args.update(over)
    with tempfile.TemporaryDirectory() as tmp:
        path = make_models_yaml(Path(tmp), catalog)
        isolated_limiter = QuotaLimiter(config=load_models_config(path))
        with (
            patch("src.providers.config.default_catalog_path", return_value=path),
            patch("src.providers.router.get_limiter", return_value=isolated_limiter),
            patch("src.api.request_context.get_limiter", return_value=isolated_limiter),
        ):
            return build_request_context(
                args["provider_keys"],
                args["search_keys"],
                args["selected"],
                args["pins"],
                args["usage_snapshot"],
            )


def test_solver_pin_allows_valid_team_when_catalog_first_is_only_critic() -> None:
    """Solver pin on non-critic family must participate before team routing."""
    catalog = {
        "groq": [
            {
                "id": "openai/gpt-oss-20b",
                "family": "gpt-oss",
                "roles": ["solver", "critic", "planner"],
            }
        ],
        "openrouter": [
            {
                "id": "google/gemma-4-26b-a4b-it:free",
                "family": "gemma",
                "roles": ["solver"],
            }
        ],
    }
    ctx = _ctx_with_catalog(
        catalog,
        provider_keys={"groq": CANARY_PROV, "openrouter": "sk-TEST-KEY-456"},
        pins={"solver": "google/gemma-4-26b-a4b-it:free"},
    )
    routing = ctx.router.route_team(
        [
            {"agent_type": "solver", "role_description": "Solve"},
            {"agent_type": "critic", "role_description": "Critique"},
        ]
    )
    assert [(d.role, d.provider_name, d.family) for d in routing.decisions] == [
        ("solver", "openrouter", "gemma"),
        ("critic", "groq", "gpt-oss"),
    ]


def test_critic_pin_on_catalog_first_family_steers_solver_away() -> None:
    """Pinning the catalog-first family to critic routes solvers to other families."""
    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV, "openrouter": "sk-TEST-KEY-456"},
        pins={"critic": "openai/gpt-oss-20b"},
    )
    routing = ctx.router.route_team(
        [
            {"agent_type": "solver", "role_description": "Solve"},
            {"agent_type": "critic", "role_description": "Critique"},
        ]
    )
    assert [(d.role, d.provider_name, d.family) for d in routing.decisions] == [
        ("solver", "openrouter", "gemma"),
        ("critic", "groq", "gpt-oss"),
    ]


def test_solver_pin_on_only_critic_capable_family_raises_pin_violation() -> None:
    """Pinning solver to the only critic-capable family fails loudly."""
    from src.providers.router import PinViolationError

    catalog = {
        "groq": [
            {
                "id": "openai/gpt-oss-20b",
                "family": "gpt-oss",
                "roles": ["solver", "critic", "planner"],
            }
        ],
        "openrouter": [
            {
                "id": "google/gemma-4-26b-a4b-it:free",
                "family": "gemma",
                "roles": ["solver"],
            }
        ],
    }
    ctx = _ctx_with_catalog(
        catalog,
        provider_keys={"groq": CANARY_PROV, "openrouter": "sk-TEST-KEY-456"},
        pins={"solver": "openai/gpt-oss-20b"},
    )
    with pytest.raises(PinViolationError, match="critic in a solver's family"):
        ctx.router.route_team(
            [
                {"agent_type": "solver", "role_description": "Solve"},
                {"agent_type": "critic", "role_description": "Critique"},
            ]
        )


def test_conflicting_pins_reducing_diversity_are_rejected() -> None:
    """Pinning solver and researcher to the same family reduces diversity."""
    from src.providers.router import PinViolationError

    catalog = {
        "groq": [
            {
                "id": "openai/gpt-oss-20b",
                "family": "gpt-oss",
                "roles": ["solver", "researcher", "critic"],
            }
        ],
        "openrouter": [
            {
                "id": "google/gemma-4-26b-a4b-it:free",
                "family": "gemma",
                "roles": ["solver", "researcher", "critic"],
            }
        ],
        "cerebras": [
            {
                "id": "gpt-oss-120b",
                "family": "qwen",
                "roles": ["solver", "researcher", "critic"],
            }
        ],
    }
    ctx = _ctx_with_catalog(
        catalog,
        provider_keys={
            "groq": CANARY_PROV,
            "openrouter": "sk-TEST-KEY-456",
            "cerebras": "csk-TEST-KEY-789",
        },
        pins={
            "solver": "openai/gpt-oss-20b",
            "researcher": "openai/gpt-oss-20b",
        },
    )
    with pytest.raises(
        PinViolationError, match="reduce the team's final model-family diversity"
    ):
        ctx.router.route_team(
            [
                {"agent_type": "solver", "role_description": "Solve"},
                {"agent_type": "researcher", "role_description": "Research"},
                {"agent_type": "critic", "role_description": "Critique"},
            ]
        )


def test_pinned_solver_keeps_unpinned_critic_fallback_independent() -> None:
    """Critic fallback under a pinned solver must never select the solver family."""
    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV, "openrouter": "sk-TEST-KEY-456"},
        pins={"solver": "openai/gpt-oss-20b"},
    )
    routing = ctx.router.route_team(
        [
            {"agent_type": "solver", "role_description": "Solve"},
            {"agent_type": "critic", "role_description": "Critique"},
        ]
    )
    solver, critic = routing.decisions
    assert solver.family == "gpt-oss"
    assert critic.family == "gemma"
    assert ctx.router.fallback_for(critic, RuntimeError("boom")) is None


def test_pin_decision_rejects_expired_metadata_for_agent_and_team_pins() -> None:
    """Pins whose provider metadata expires after construction fail loudly."""
    from datetime import date, timedelta

    from src.providers.config import QUOTA_METADATA_MAX_AGE_DAYS
    from src.providers.router import PinViolationError

    ctx = _ctx(
        provider_keys={"groq": CANARY_PROV, "openrouter": "sk-TEST-KEY-456"},
        pins={"solver": "openai/gpt-oss-20b"},
    )
    # Expire groq's metadata after router construction (simulates clock rollover).
    stale_date = date.today() - timedelta(days=QUOTA_METADATA_MAX_AGE_DAYS + 1)
    live_router = ctx.router._w
    live_router.config.providers["groq"] = live_router.config.providers[
        "groq"
    ].model_copy(update={"quota_last_verified": stale_date})

    with pytest.raises(PinViolationError, match="unroutable"):
        ctx.router.route("solver")

    with pytest.raises(PinViolationError, match="unroutable"):
        ctx.router.route_team(
            [
                {"agent_type": "solver", "role_description": "Solve"},
                {"agent_type": "critic", "role_description": "Critique"},
            ]
        )


def test_preflight_uses_request_keys(monkeypatch, caplog, tmp_path) -> None:
    """Verify preflight receives request keys without echoing or persisting them."""
    from src.core.config import settings

    monkeypatch.setattr(settings, "app_mode", "web")
    monkeypatch.setattr(settings, "app_env", "development")
    monkeypatch.setattr(settings, "debug", False)
    monkeypatch.chdir(tmp_path)

    from types import SimpleNamespace

    import src.api.preflight as preflight_mod
    from src.api.request_context import RequestContext
    from src.main import app

    seen: dict = {}

    def _fake(*args, **kwargs):
        """Capture request keys and return a deterministic preflight context."""
        seen["provider_keys"] = args[0] if args else kwargs.get("provider_keys")
        seen["search_keys"] = args[1] if len(args) > 1 else kwargs.get("search_keys")
        return RequestContext(
            router=SimpleNamespace(
                quota_snapshot=lambda: [
                    {
                        "provider": "p",
                        "rpm_limit": 30,
                        "rpd_remaining": 1000,
                        "tpm_limit": None,
                        "tpd_remaining": None,
                        "cooldown_seconds": 0.0,
                        "scope": "model",
                        "model": "m",
                    }
                ],
                available_families=lambda: ["gemini", "qwen", "gpt-oss"],
                diversity_gate=lambda *_: SimpleNamespace(
                    level="OK",
                    families_count=3,
                    families_ready=["gemini", "qwen", "gpt-oss"],
                    providers_count=2,
                    reasons=["3 distinct solver/critic families ready."],
                    to_dict=lambda: {
                        "level": "OK",
                        "families_count": 3,
                        "families_ready": ["gemini", "qwen", "gpt-oss"],
                        "providers_count": 2,
                        "reasons": ["3 distinct solver/critic families ready."],
                    },
                ),
            ),
            allowed=set(),
            pins={},
            quota_snapshot=[],
            has_search_key=True,
        )

    monkeypatch.setattr(preflight_mod, "build_request_context", _fake)

    async def _fake_verify(provider_keys, selected):
        return dict(provider_keys or {}), list(selected or []), []

    monkeypatch.setattr(preflight_mod, "verify_run_provider_keys", _fake_verify)
    client = TestClient(app)
    with caplog.at_level(logging.INFO, logger="assembly"):
        res = client.post(
            "/api/preflight",
            json={
                "question": CANARY_Q,
                "time_budget_minutes": 5,
                "provider_keys": {"groq": CANARY_PROV},
                "search_keys": {"tavily": CANARY_SEARCH},
                "model_selection": {"selected": [], "pins": {}},
                "usage_snapshot": [],
            },
        )
    assert res.status_code == 200, res.text
    assert res.json()["feasible"] is True
    assert seen.get("provider_keys") == {"groq": CANARY_PROV}
    assert seen.get("search_keys") == {"tavily": CANARY_SEARCH}
    assert CANARY_PROV not in res.text
    assert CANARY_SEARCH not in res.text
    assert CANARY_PROV not in caplog.text
    assert CANARY_SEARCH not in caplog.text
    assert CANARY_Q not in caplog.text
    assert list(tmp_path.rglob("*.db")) == []


def test_preflight_real_context_builder_is_stateless(
    isolated_web_database, caplog
) -> None:
    """Exercise real router/quota initialization without creating a database."""
    from src.main import app

    client = TestClient(app)
    with caplog.at_level(logging.INFO, logger="assembly"):
        response = client.post(
            "/api/preflight",
            json={
                "question": "Can the real context builder remain stateless?",
                "time_budget_minutes": 5,
                "provider_keys": {},
                "search_keys": {},
                "model_selection": {"selected": [], "pins": {}},
                "usage_snapshot": [],
            },
        )

    assert response.status_code == 200, response.text
    assert response.json()["feasible"] is False
    assert response.json()["diversity"]["level"] == "BLOCKED"
    assert not isolated_web_database.exists()


def test_preflight_canary_never_in_422(caplog) -> None:
    from src.main import app

    client = TestClient(app)
    with caplog.at_level(logging.INFO, logger="assembly"):
        res = client.post(
            "/api/preflight",
            json={
                "question": "",
                "time_budget_minutes": 3,
                "provider_keys": {"groq": CANARY_PROV},
                "search_keys": {"tavily": CANARY_SEARCH},
            },
        )
    assert res.status_code == 422
    assert CANARY_PROV not in res.text
    assert CANARY_SEARCH not in res.text
    assert CANARY_PROV not in caplog.text
    assert CANARY_SEARCH not in caplog.text


@pytest.mark.asyncio
async def test_run_verification_filters_each_key_to_its_own_readiness(
    monkeypatch, tmp_path
) -> None:
    from datetime import UTC, datetime

    import src.api.keys as keys_mod
    from src.api.keys import (
        KeyMetadataVerification,
        KeyTestResponse,
        VerifiedModelMetadata,
    )
    from src.api.request_context import verify_run_provider_keys
    from tests.conftest import make_models_yaml

    path = make_models_yaml(
        tmp_path,
        {
            "groq": [
                {
                    "id": "groq-model",
                    "family": "gpt-oss",
                    "roles": ["solver", "critic"],
                }
            ],
            "openrouter": [
                {
                    "id": "openrouter-model",
                    "family": "gemma",
                    "roles": ["solver", "critic"],
                }
            ],
        },
    )
    monkeypatch.setattr("src.providers.config.default_catalog_path", lambda: path)

    async def fake_verify(provider_id, key, *, catalog=None):
        model_id = f"{provider_id}-model"
        ready = provider_id == "groq"
        return KeyTestResponse(
            provider=provider_id,
            valid=True,
            rate_limited=False,
            verification=KeyMetadataVerification(
                checked_at=datetime.now(UTC).isoformat(),
                provider_enabled=True,
                model_catalog_checked=True,
                models=[VerifiedModelMetadata(id=model_id, available=True)],
                observed_quotas=[],
                unverified_fields=[] if ready else ["rpm"],
                quota_metadata_ready=ready,
                quota_metadata_issue=None if ready else "quota metadata is stale",
                note="test only",
            ),
        )

    monkeypatch.setattr(keys_mod, "verify_provider_key", fake_verify)
    raw_keys = {"groq": "fake-groq-key", "openrouter": "fake-openrouter-key"}

    valid_keys, models, issues = await verify_run_provider_keys(raw_keys, [])

    assert valid_keys == {"groq": "fake-groq-key"}
    assert models == ["groq-model"]
    assert len(issues) == 1
    assert issues[0].startswith("openrouter:")
    assert "quota metadata is stale" in issues[0]


@pytest.mark.asyncio
async def test_run_verification_rejects_selected_model_unavailable_for_key(
    monkeypatch, tmp_path
) -> None:
    from datetime import UTC, datetime

    import src.api.keys as keys_mod
    from src.api.keys import (
        KeyMetadataVerification,
        KeyTestResponse,
        VerifiedModelMetadata,
    )
    from src.api.request_context import verify_run_provider_keys
    from src.providers.router import PinViolationError
    from tests.conftest import make_models_yaml

    path = make_models_yaml(
        tmp_path,
        {
            "groq": [
                {
                    "id": "groq-model",
                    "family": "gpt-oss",
                    "roles": ["solver", "critic"],
                }
            ],
        },
    )
    monkeypatch.setattr("src.providers.config.default_catalog_path", lambda: path)

    async def fake_verify(provider_id, key, *, catalog=None):
        return KeyTestResponse(
            provider=provider_id,
            valid=True,
            rate_limited=False,
            verification=KeyMetadataVerification(
                checked_at=datetime.now(UTC).isoformat(),
                provider_enabled=True,
                model_catalog_checked=True,
                models=[VerifiedModelMetadata(id="groq-model", available=False)],
                observed_quotas=[],
                unverified_fields=[],
                quota_metadata_ready=True,
                quota_metadata_issue=None,
                note="test only",
            ),
        )

    monkeypatch.setattr(keys_mod, "verify_provider_key", fake_verify)
    with pytest.raises(
        PinViolationError, match="did not confirm any configured model is available"
    ):
        await verify_run_provider_keys(
            {"groq": "fake-groq-key"},
            ["groq-model"],
        )


@pytest.mark.asyncio
async def test_run_verification_reports_missing_keys() -> None:
    from src.api.request_context import verify_run_provider_keys

    valid_keys, models, issues = await verify_run_provider_keys({}, [])

    assert valid_keys == {}
    assert models == []
    assert issues == ["No API keys were supplied for this run."]


def test_researcher_pin_reducing_diversity_with_researcher_only_family_is_rejected() -> (
    None
):
    from src.providers.router import PinViolationError

    catalog = {
        "groq": [
            {
                "id": "llama-solver-researcher",
                "family": "llama",
                "roles": ["solver", "researcher"],
            }
        ],
        "cerebras": [
            {
                "id": "qwen-critic",
                "family": "qwen",
                "roles": ["critic"],
            }
        ],
        "openrouter": [
            {
                "id": "mistral-researcher",
                "family": "mistral",
                "roles": ["researcher"],
            }
        ],
    }
    keys = {
        "groq": CANARY_PROV,
        "cerebras": "csk-TEST-KEY-123",
        "openrouter": "sk-TEST-KEY-456",
    }
    team = [
        {"agent_type": "solver", "role_description": "Solve"},
        {"agent_type": "critic", "role_description": "Critique"},
        {"agent_type": "researcher", "role_description": "Research"},
    ]

    unpinned_ctx = _ctx_with_catalog(catalog, provider_keys=keys)
    baseline = unpinned_ctx.router.route_team(team)
    assert set(baseline.families) == {"llama", "qwen", "mistral"}

    pinned_ctx = _ctx_with_catalog(
        catalog,
        provider_keys=keys,
        pins={"researcher": "llama-solver-researcher"},
    )
    with pytest.raises(
        PinViolationError, match="reduce the team's final model-family diversity"
    ):
        pinned_ctx.router.route_team(team)


def test_pin_route_team_uses_single_today_snapshot_across_midnight(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import date, timedelta
    from unittest.mock import patch

    import src.api.request_context as req_ctx_mod
    import src.providers.router as router_mod
    from src.providers.config import load_models_config, safe_quota_expiry
    from src.providers.quota import QuotaLimiter
    from tests.conftest import make_models_yaml

    path = make_models_yaml(
        tmp_path,
        {
            "groq": [
                {
                    "id": "llama-solver",
                    "family": "llama",
                    "roles": ["solver", "critic"],
                }
            ],
            "cerebras": [
                {
                    "id": "qwen-critic",
                    "family": "qwen",
                    "roles": ["solver", "critic"],
                }
            ],
        },
    )
    isolated_limiter = QuotaLimiter(config=load_models_config(path))
    keys = {"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-123"}

    with (
        patch("src.providers.config.default_catalog_path", return_value=path),
        patch("src.providers.router.get_limiter", return_value=isolated_limiter),
        patch("src.api.request_context.get_limiter", return_value=isolated_limiter),
    ):
        ctx = req_ctx_mod.build_request_context(
            keys,
            None,
            [],
            {"critic": "qwen-critic"},
            [],
        )

    verified = ctx.router.config.providers["cerebras"].quota_last_verified
    assert verified is not None
    boundary = safe_quota_expiry(verified)
    assert boundary is not None
    stale_day = boundary + timedelta(days=1)

    calls = {"n": 0}

    class _RolloverDate(date):
        @classmethod
        def today(cls) -> date:
            calls["n"] += 1
            return boundary if calls["n"] == 1 else stale_day

    monkeypatch.setattr(req_ctx_mod, "date", _RolloverDate)
    monkeypatch.setattr(router_mod, "date", _RolloverDate)

    routing = ctx.router.route_team(
        [
            {"agent_type": "solver", "role_description": "Solve"},
            {"agent_type": "critic", "role_description": "Critique"},
        ]
    )
    assert calls["n"] == 1
    assert set(routing.families) == {"llama", "qwen"}


def test_pin_route_team_forwards_budget_and_allowed_families() -> None:
    """_PinRouter.route_team forwards time_budget_minutes & allowed_families."""
    catalog = {
        "groq": [
            {
                "id": "llama-solver",
                "family": "llama",
                "roles": ["solver", "critic"],
            },
            {
                "id": "gemini-solver",
                "family": "gemini",
                "roles": ["solver"],
            },
        ],
        "cerebras": [
            {
                "id": "qwen-critic",
                "family": "qwen",
                "roles": ["critic"],
            }
        ],
    }
    keys = {"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-123"}
    ctx = _ctx_with_catalog(
        catalog,
        provider_keys=keys,
        pins={"solver": "llama-solver"},
    )
    seen: list[tuple[int, list[str] | None]] = []
    orig_candidates = ctx.router._w._candidates

    def _spy_candidates(
        role: str,
        time_budget_minutes: int = 5,
        allowed_families: list[str] | None = None,
        **kwargs: object,
    ) -> list[tuple[str, str, str]]:
        if role == "solver":
            seen.append((time_budget_minutes, allowed_families))
        return orig_candidates(
            role,
            time_budget_minutes=time_budget_minutes,
            allowed_families=allowed_families,
            **kwargs,
        )

    ctx.router._w._candidates = _spy_candidates  # type: ignore[method-assign]
    team = [
        {"agent_type": "solver", "role_description": "Solve 1"},
        {"agent_type": "solver", "role_description": "Solve 2"},
        {"agent_type": "critic", "role_description": "Critique"},
    ]

    # Keyword call: allowed_families excludes gemini, so no false PinViolationError.
    res_kw = ctx.router.route_team(
        team,
        time_budget_minutes=12,
        allowed_families=["llama", "qwen"],
    )
    assert seen and all(call == (12, ["llama", "qwen"]) for call in seen)
    assert {d.family for d in res_kw.decisions}.issubset({"llama", "qwen"})

    # Positional call: (problem_type, complexity, time_budget_minutes, allowed_families).
    seen.clear()
    res_pos = ctx.router.route_team(team, "general", "medium", 7, ["llama", "qwen"])
    assert seen and all(call == (7, ["llama", "qwen"]) for call in seen)
    assert {d.family for d in res_pos.decisions}.issubset({"llama", "qwen"})


def test_pin_router_route_for_planning_honors_pin_and_expiry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """_PinRouter.route_for_planning honors planner pin, allowed_families, and expiry."""
    from datetime import date, timedelta
    from unittest.mock import patch

    import src.api.request_context as req_ctx_mod
    import src.providers.router as router_mod
    from src.providers.config import load_models_config, safe_quota_expiry
    from src.providers.quota import QuotaLimiter
    from src.providers.router import PinViolationError
    from tests.conftest import make_models_yaml

    path = make_models_yaml(
        tmp_path,
        {
            "groq": [
                {
                    "id": "llama-plan",
                    "family": "llama",
                    "roles": ["solver", "critic", "planner"],
                }
            ],
            "cerebras": [
                {
                    "id": "qwen-plan",
                    "family": "qwen",
                    "roles": ["solver", "critic", "planner"],
                }
            ],
            "openrouter": [
                {
                    "id": "mistral-plan",
                    "family": "mistral",
                    "roles": ["solver", "critic", "planner"],
                }
            ],
        },
    )
    isolated_limiter = QuotaLimiter(config=load_models_config(path))
    keys = {
        "groq": CANARY_PROV,
        "cerebras": "csk-TEST-KEY-123",
        "openrouter": "sk-TEST-KEY-456",
    }

    with (
        patch("src.providers.config.default_catalog_path", return_value=path),
        patch("src.providers.router.get_limiter", return_value=isolated_limiter),
        patch("src.api.request_context.get_limiter", return_value=isolated_limiter),
    ):
        unpinned_ctx = req_ctx_mod.build_request_context(keys, None, [], {}, [])
        assert unpinned_ctx.router.route_for_planning().model == "llama-plan"

        pinned_ctx = req_ctx_mod.build_request_context(
            keys, None, [], {"planner": "mistral-plan"}, []
        )
        assert pinned_ctx.router.route_for_planning().model == "mistral-plan"
        assert (
            pinned_ctx.router.route_for_planning(allowed_families=["mistral"]).model
            == "mistral-plan"
        )
        with pytest.raises(PinViolationError):
            pinned_ctx.router.route_for_planning(allowed_families=["llama"])

        # Expire only openrouter while groq & cerebras stay fresh so
        # _enforce_minimum passes and _pin_decision raises PinViolationError.
        fresh_verified = date.today()
        old_verified = fresh_verified - timedelta(days=365)
        expired_day = safe_quota_expiry(old_verified)
        assert expired_day is not None
        pinned_ctx.router.config.providers["groq"].quota_last_verified = fresh_verified
        pinned_ctx.router.config.providers[
            "cerebras"
        ].quota_last_verified = fresh_verified
        pinned_ctx.router.config.providers[
            "openrouter"
        ].quota_last_verified = old_verified

        class _CheckDate(date):
            @classmethod
            def today(cls) -> date:
                return fresh_verified

        monkeypatch.setattr(req_ctx_mod, "date", _CheckDate)
        monkeypatch.setattr(router_mod, "date", _CheckDate)
        with pytest.raises(PinViolationError):
            pinned_ctx.router.route_for_planning()


def test_researcher_role_pin_does_not_collide_with_reserved_critic_family(
    tmp_path: Path,
) -> None:
    """Reserving a critic family avoids non-critic pinned families when another critic exists."""
    from unittest.mock import patch

    import src.api.request_context as req_ctx_mod
    from src.providers.config import load_models_config
    from src.providers.quota import QuotaLimiter
    from tests.conftest import make_models_yaml

    path = make_models_yaml(
        tmp_path,
        {
            "gemini": [
                {
                    "id": "gemini-m",
                    "family": "gemini",
                    "roles": ["solver", "researcher"],
                }
            ],
            "groq": [
                {
                    "id": "llama-m",
                    "family": "llama",
                    "roles": ["solver", "critic", "researcher"],
                }
            ],
            "cerebras": [
                {
                    "id": "qwen-m",
                    "family": "qwen",
                    "roles": ["solver", "researcher"],
                }
            ],
            "openrouter": [
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["solver", "critic", "researcher"],
                }
            ],
        },
    )
    isolated_limiter = QuotaLimiter(config=load_models_config(path))
    keys = {
        "gemini": CANARY_PROV,
        "groq": "gsk-TEST-KEY-111",
        "cerebras": "csk-TEST-KEY-222",
        "openrouter": "sk-TEST-KEY-333",
    }
    team = [
        {"agent_type": "solver", "role_description": "s1"},
        {"agent_type": "solver", "role_description": "s2"},
        {"agent_type": "critic", "role_description": "c"},
        {"agent_type": "researcher", "role_description": "r"},
    ]

    with (
        patch("src.providers.config.default_catalog_path", return_value=path),
        patch("src.providers.router.get_limiter", return_value=isolated_limiter),
        patch("src.api.request_context.get_limiter", return_value=isolated_limiter),
    ):
        pinned_ctx = req_ctx_mod.build_request_context(
            keys, None, [], {"researcher": "mistral-m"}, []
        )
        routed = pinned_ctx.router.route_team(team)

    assert len(routed.families) == 4
    by_role = {d.role: d.family for d in routed.decisions}
    solver_fams = {d.family for d in routed.decisions if d.role == "solver"}
    assert by_role["researcher"] == "mistral"
    assert by_role["critic"] == "llama"
    assert by_role["critic"] not in solver_fams
    assert solver_fams == {"gemini", "qwen"}


def test_researcher_pin_on_critic_only_or_thin_quota_family_avoids_false_pin_violation(
    tmp_path: Path,
) -> None:
    """Critic reservation avoids pinned non-critic families across tiers when solver spread holds."""
    from unittest.mock import patch

    import src.api.request_context as req_ctx_mod
    from src.providers.config import load_models_config
    from src.providers.quota import QuotaLimiter
    from tests.conftest import make_models_yaml

    keys = {
        "gemini": CANARY_PROV,
        "groq": "gsk-TEST-KEY-111",
        "cerebras": "csk-TEST-KEY-222",
        "openrouter": "sk-TEST-KEY-333",
    }
    team = [
        {"agent_type": "solver", "role_description": "s1"},
        {"agent_type": "solver", "role_description": "s2"},
        {"agent_type": "critic", "role_description": "c"},
        {"agent_type": "researcher", "role_description": "r"},
    ]

    # Case 1: mistral is critic-only + researcher; llama is solver + critic + researcher.
    dir1 = tmp_path / "critic_only"
    dir1.mkdir()
    path1 = make_models_yaml(
        dir1,
        {
            "gemini": [
                {
                    "id": "gemini-m",
                    "family": "gemini",
                    "roles": ["solver", "researcher"],
                }
            ],
            "groq": [
                {
                    "id": "llama-m",
                    "family": "llama",
                    "roles": ["solver", "critic", "researcher"],
                }
            ],
            "cerebras": [
                {
                    "id": "qwen-m",
                    "family": "qwen",
                    "roles": ["solver", "researcher"],
                }
            ],
            "openrouter": [
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["critic", "researcher"],
                }
            ],
        },
    )
    lim1 = QuotaLimiter(config=load_models_config(path1))
    with (
        patch("src.providers.config.default_catalog_path", return_value=path1),
        patch("src.providers.router.get_limiter", return_value=lim1),
        patch("src.api.request_context.get_limiter", return_value=lim1),
    ):
        ctx1 = req_ctx_mod.build_request_context(
            keys, None, [], {"researcher": "mistral-m"}, []
        )
        routed1 = ctx1.router.route_team(team)
    assert len(routed1.families) == 4
    by_role1 = {d.role: d.family for d in routed1.decisions}
    solver_fams1 = {d.family for d in routed1.decisions if d.role == "solver"}
    assert by_role1["researcher"] == "mistral"
    assert by_role1["critic"] == "llama"
    assert solver_fams1 == {"gemini", "qwen"}

    # Case 2: mistral is non-affordable solver (rpd=1) + critic + researcher.
    dir2 = tmp_path / "thin_quota"
    dir2.mkdir()
    path2 = make_models_yaml(
        dir2,
        {
            "gemini": [
                {
                    "id": "gemini-m",
                    "family": "gemini",
                    "roles": ["solver", "researcher"],
                    "limits": {"rpm": 30, "rpd": 100, "tpm": 100000, "tpd": 1000000},
                }
            ],
            "groq": [
                {
                    "id": "llama-m",
                    "family": "llama",
                    "roles": ["solver", "critic", "researcher"],
                    "limits": {"rpm": 30, "rpd": 100, "tpm": 100000, "tpd": 1000000},
                }
            ],
            "cerebras": [
                {
                    "id": "qwen-m",
                    "family": "qwen",
                    "roles": ["solver", "researcher"],
                    "limits": {"rpm": 30, "rpd": 100, "tpm": 100000, "tpd": 1000000},
                }
            ],
            "openrouter": [
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["solver", "critic", "researcher"],
                    "limits": {"rpm": 30, "rpd": 1, "tpm": 100000, "tpd": 1000000},
                }
            ],
        },
    )
    lim2 = QuotaLimiter(config=load_models_config(path2))
    with (
        patch("src.providers.config.default_catalog_path", return_value=path2),
        patch("src.providers.router.get_limiter", return_value=lim2),
        patch("src.api.request_context.get_limiter", return_value=lim2),
    ):
        ctx2 = req_ctx_mod.build_request_context(
            keys, None, [], {"researcher": "mistral-m"}, []
        )
        routed2 = ctx2.router.route_team(team)
    assert len(routed2.families) == 4
    by_role2 = {d.role: d.family for d in routed2.decisions}
    solver_fams2 = {d.family for d in routed2.decisions if d.role == "solver"}
    assert by_role2["researcher"] == "mistral"
    assert by_role2["critic"] == "llama"
    assert solver_fams2 == {"gemini", "qwen"}

    # Case 3: 3-family catalog with 2 solvers and critic-only mistral keeps solver spread
    # (does not force both solvers onto gemini just to avoid researcher=mistral).
    dir3 = tmp_path / "three_family"
    dir3.mkdir()
    path3 = make_models_yaml(
        dir3,
        {
            "gemini": [
                {
                    "id": "gemini-m",
                    "family": "gemini",
                    "roles": ["solver", "researcher"],
                }
            ],
            "groq": [
                {
                    "id": "llama-m",
                    "family": "llama",
                    "roles": ["solver", "critic", "researcher"],
                }
            ],
            "openrouter": [
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["critic", "researcher"],
                }
            ],
        },
    )
    lim3 = QuotaLimiter(config=load_models_config(path3))
    keys3 = {k: keys[k] for k in ("gemini", "groq", "openrouter")}
    with (
        patch("src.providers.config.default_catalog_path", return_value=path3),
        patch("src.providers.router.get_limiter", return_value=lim3),
        patch("src.api.request_context.get_limiter", return_value=lim3),
    ):
        ctx3 = req_ctx_mod.build_request_context(
            keys3, None, [], {"researcher": "mistral-m"}, []
        )
        routed3 = ctx3.router.route_team(team)
    solver_fams3 = [d.family for d in routed3.decisions if d.role == "solver"]
    assert set(solver_fams3) == {"gemini", "llama"}
    assert len(routed3.families) == 3


def test_filtered_router_empty_keys_with_unmatched_selection_stays_empty() -> None:
    """Unmatched model selection with empty keys still builds an empty router."""
    import src.api.request_context as req_ctx_mod

    router = req_ctx_mod._filtered_router({}, {"nonexistent-model-id"}, {})
    assert router.config.providers == {}
    assert router.get_available_providers() == []


@pytest.mark.parametrize(
    ("catalog", "pins", "expected"),
    [
        (
            # Pinned solver: the researcher must leave the critic its only
            # remaining family.
            {
                "groq": ("qwen", ["solver", "critic", "researcher"]),
                "cerebras": ("mistral", ["researcher"]),
                "openrouter": ("llama", ["solver", "critic", "researcher"]),
            },
            {"solver": "llama-m"},
            {"solver": "llama", "critic": "qwen", "researcher": "mistral"},
        ),
        (
            # Pinned critic: the solver must leave the researcher its only
            # remaining family.
            {
                "groq": ("gemini", ["solver", "researcher"]),
                "cerebras": ("mistral", ["solver", "critic"]),
                "openrouter": ("llama", ["critic", "researcher"]),
            },
            {"critic": "llama-m"},
            {"solver": "mistral", "critic": "llama", "researcher": "gemini"},
        ),
    ],
)
def test_valid_role_pin_is_not_rejected_for_reduced_diversity(
    catalog: dict[str, tuple[str, list[str]]],
    pins: dict[str, str],
    expected: dict[str, str],
) -> None:
    """A pin that still allows a fully diverse team must route, not raise."""
    ctx = _ctx_with_catalog(
        {
            provider: [{"id": f"{family}-m", "family": family, "roles": roles}]
            for provider, (family, roles) in catalog.items()
        },
        provider_keys={
            "groq": CANARY_PROV,
            "cerebras": "csk-TEST-KEY-222",
            "openrouter": "sk-TEST-KEY-333",
        },
        pins=pins,
    )
    routing = ctx.router.route_team(
        [{"agent_type": role, "role_description": role} for role in expected]
    )
    assert {d.role: d.family for d in routing.decisions} == expected


_THIN_LIMITS = {"rpm": 60, "rpd": 1, "tpm": 10000}
_CORE_ROLES = ["solver", "critic", "researcher"]


@pytest.mark.parametrize(
    ("catalog", "expected"),
    [
        (
            # The nearly spent mistral must not hide that qwen is the critic's
            # only affordable family.
            {
                "groq": [("llama", ["solver"])],
                "cerebras": [("qwen", ["critic", "researcher"])],
                "openrouter": [("gemini", ["researcher"])],
                "mistral-thin": [("mistral", _CORE_ROLES)],
            },
            {"solver": "llama", "critic": "qwen", "researcher": "gemini"},
        ),
        (
            # The unpinned team reaches a third family only through the nearly
            # spent gemini.
            {
                "groq": [
                    ("gpt-oss", ["solver", "critic"]),
                    ("llama", ["solver", "researcher"]),
                ],
                "gemini-thin": [("gemini", _CORE_ROLES)],
            },
            {"solver": "llama", "critic": "gpt-oss", "researcher": "llama"},
        ),
        (
            # The unpinned team has three affordable families, but the pin
            # misses the third only because gemini is nearly spent.
            {
                "groq": [("llama", _CORE_ROLES)],
                "cerebras": [("mistral", _CORE_ROLES)],
                "openrouter": [("qwen", ["solver"])],
                "gemini-thin": [("gemini", _CORE_ROLES)],
            },
            {"solver": "llama", "critic": "mistral", "researcher": "mistral"},
        ),
    ],
)
def test_role_pin_is_not_rejected_because_of_thin_quota(
    catalog: dict[str, list[tuple[str, list[str]]]], expected: dict[str, str]
) -> None:
    """A nearly spent provider alone must not turn a valid pin into an error."""
    for thin in (True, False):
        ctx = _ctx_with_catalog(
            {
                provider.removesuffix("-thin"): [
                    {
                        "id": f"{family}-m",
                        "family": family,
                        "roles": roles,
                        **(
                            {"limits": _THIN_LIMITS}
                            if thin and provider.endswith("-thin")
                            else {}
                        ),
                    }
                    for family, roles in models
                ]
                for provider, models in catalog.items()
            },
            provider_keys={
                provider.removesuffix("-thin"): f"sk-TEST-KEY-{index}"
                for index, provider in enumerate(catalog)
            },
            pins={"solver": "llama-m"},
        )
        routing = ctx.router.route_team([{"agent_type": role} for role in expected])
        if thin:
            assert {d.role: d.family for d in routing.decisions} == expected
        else:
            assert len(routing.families) == 3


def test_solver_pin_leaves_the_critic_a_family_of_its_own() -> None:
    """Later roles must not use up the critic's families when the solver is pinned."""
    ctx = _ctx_with_catalog(
        {
            "groq": [
                {"id": "gpt-oss-m", "family": "gpt-oss", "roles": ["solver"]},
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["researcher", "synthesizer", "critic"],
                },
            ],
            "cerebras": [
                {
                    "id": "gemini-m",
                    "family": "gemini",
                    "roles": ["researcher", "synthesizer", "critic"],
                },
                {"id": "qwen-m", "family": "qwen", "roles": ["researcher"]},
            ],
        },
        provider_keys={"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-222"},
        pins={"solver": "gpt-oss-m"},
    )
    routing = ctx.router.route_team(
        [
            {"agent_type": role}
            for role in ("solver", "researcher", "synthesizer", "critic")
        ]
    )
    assert len(routing.families) == 4


@pytest.mark.parametrize("pinned", ["qwen-m", "gemini-m"])
def test_researcher_pin_keeps_two_solvers_in_distinct_families(pinned: str) -> None:
    """A family the pinned researcher uses is still free for the second solver."""
    ctx = _ctx_with_catalog(
        {
            "groq": [
                {
                    "id": "gpt-oss-m",
                    "family": "gpt-oss",
                    "roles": ["solver", "critic"],
                },
                {"id": "qwen-m", "family": "qwen", "roles": ["solver", "researcher"]},
            ],
            "gemini": [{"id": "gemini-m", "family": "gemini", "roles": _CORE_ROLES}],
        },
        provider_keys={"groq": CANARY_PROV, "gemini": "AIza-TEST-KEY-222"},
        pins={"researcher": pinned},
    )
    routing = ctx.router.route_team(
        [{"agent_type": role} for role in ("solver", "solver", "researcher", "critic")]
    )
    solvers = {d.family for d in routing.decisions if d.role == "solver"}
    critics = {d.family for d in routing.decisions if d.role == "critic"}
    assert len(solvers) == 2
    assert not solvers & critics
    assert not any("Solver family reused" in w for w in routing.warnings)


def test_solver_pin_with_two_solvers_is_not_rejected_because_of_thin_quota() -> None:
    """The distinct-solver check must not count a family only thin quota frees."""
    for limits in (_THIN_LIMITS, {}):
        ctx = _ctx_with_catalog(
            {
                "gemini": [
                    {
                        "id": "gemini-m",
                        "family": "gemini",
                        "roles": _CORE_ROLES,
                        "limits": limits,
                    }
                ],
                "groq": [
                    {
                        "id": "llama-m",
                        "family": "llama",
                        "roles": ["solver"],
                        "limits": limits,
                    }
                ],
                "cerebras": [
                    {"id": "qwen-m", "family": "qwen", "roles": ["solver", "critic"]}
                ],
            },
            provider_keys={
                "groq": CANARY_PROV,
                "cerebras": "csk-TEST-KEY-222",
                "gemini": "gm-TEST-KEY-333",
            },
            pins={"solver": "llama-m"},
        )
        routing = ctx.router.route_team(
            [
                {"agent_type": role}
                for role in ("solver", "solver", "critic", "critic", "researcher")
            ]
        )
        assert len(routing.families) == 3


def test_researcher_pin_keeps_solvers_distinct_when_solver_providers_are_thin() -> None:
    """A thin critic family is not held back when the pinned one serves the critic."""
    ctx = _ctx_with_catalog(
        {
            "groq": [
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["solver", "critic"],
                    "limits": _THIN_LIMITS,
                },
                {
                    "id": "llama-m",
                    "family": "llama",
                    "roles": ["solver", "critic"],
                    "limits": _THIN_LIMITS,
                },
            ],
            "cerebras": [
                {"id": "oss-m", "family": "gpt-oss", "roles": ["critic", "researcher"]}
            ],
            "gemini": [
                {
                    "id": "oss-thin",
                    "family": "gpt-oss",
                    "roles": ["solver"],
                    "limits": _THIN_LIMITS,
                }
            ],
        },
        provider_keys={
            "groq": CANARY_PROV,
            "cerebras": "csk-TEST-KEY-222",
            "gemini": "gm-TEST-KEY-333",
        },
        pins={"researcher": "oss-m"},
    )
    routing = ctx.router.route_team(
        [{"agent_type": r} for r in ("solver", "solver", "critic", "researcher")]
    )
    assert [d.family for d in routing.decisions] == [
        "mistral",
        "llama",
        "gpt-oss",
        "gpt-oss",
    ]


def test_solver_pin_check_compares_both_teams_with_ample_quota() -> None:
    """A thin family must not hide that the pin itself makes solvers share one."""
    from src.providers.router import PinViolationError

    ctx = _ctx_with_catalog(
        {
            "groq": [
                {
                    "id": "llama-m",
                    "family": "llama",
                    "roles": _CORE_ROLES,
                    "limits": _THIN_LIMITS,
                }
            ],
            "cerebras": [
                {"id": f"{family}-m", "family": family, "roles": _CORE_ROLES}
                for family in ("mistral", "qwen")
            ],
        },
        provider_keys={"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-222"},
        pins={"solver": "qwen-m"},
    )
    with pytest.raises(PinViolationError, match="solver pin prevents"):
        ctx.router.route_team(
            [
                {"agent_type": role}
                for role in ("solver", "solver", "critic", "researcher")
            ]
        )


def test_role_pin_that_costs_a_family_is_still_rejected_with_thin_quota() -> None:
    """An unrelated nearly spent provider does not excuse a conflicting pin."""
    from src.providers.router import PinViolationError

    ctx = _ctx_with_catalog(
        {
            "groq": [
                {"id": "llama-m", "family": "llama", "roles": ["solver", "researcher"]}
            ],
            "cerebras": [{"id": "qwen-m", "family": "qwen", "roles": ["critic"]}],
            "openrouter": [{"id": "gemini-m", "family": "gemini", "roles": ["solver"]}],
            "mistral": [
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["solver"],
                    "limits": _THIN_LIMITS,
                }
            ],
        },
        provider_keys={
            "groq": CANARY_PROV,
            "cerebras": "csk-TEST-KEY-222",
            "openrouter": "sk-TEST-KEY-333",
            "mistral": "mk-TEST-KEY-444",
        },
        pins={"solver": "llama-m"},
    )
    with pytest.raises(PinViolationError, match="reduce the team's final"):
        ctx.router.route_team([{"agent_type": role} for role in _CORE_ROLES])


def test_pinned_route_rejects_family_outside_allowed_families() -> None:
    """route() applies allowed_families to a pinned role, by keyword or position."""
    from src.providers.router import PinViolationError

    ctx = _ctx_with_catalog(
        {
            "groq": [{"id": "llama-m", "family": "llama", "roles": _CORE_ROLES}],
            "cerebras": [{"id": "qwen-m", "family": "qwen", "roles": _CORE_ROLES}],
        },
        provider_keys={"groq": CANARY_PROV, "cerebras": "csk-TEST-KEY-222"},
        pins={"solver": "llama-m"},
    )
    positional = ("general", "medium", 5, None)
    assert ctx.router.route("solver", allowed_families=["llama"]).family == "llama"
    assert ctx.router.route("solver", *positional, ["llama"]).family == "llama"
    with pytest.raises(PinViolationError):
        ctx.router.route("solver", allowed_families=["qwen"])
    with pytest.raises(PinViolationError):
        ctx.router.route("solver", *positional, ["qwen"])


def test_researcher_pin_check_compares_both_teams_with_ample_quota() -> None:
    """The unpinned team is also judged as if no provider were nearly spent."""
    from src.providers.router import PinViolationError

    ctx = _ctx_with_catalog(
        {
            "groq": [
                {
                    "id": "llama-m",
                    "family": "llama",
                    "roles": _CORE_ROLES,
                    "limits": _THIN_LIMITS,
                }
            ],
            "mistral": [
                {
                    "id": "mistral-m",
                    "family": "mistral",
                    "roles": ["solver"],
                    "limits": _THIN_LIMITS,
                }
            ],
            "cerebras": [
                {"id": "gemini-m", "family": "gemini", "roles": ["researcher"]}
            ],
            "openrouter": [{"id": "qwen-m", "family": "qwen", "roles": ["solver"]}],
        },
        provider_keys={
            "groq": CANARY_PROV,
            "mistral": "mk-TEST-KEY-222",
            "cerebras": "csk-TEST-KEY-333",
            "openrouter": "sk-TEST-KEY-444",
        },
        pins={"researcher": "llama-m"},
    )
    with pytest.raises(PinViolationError, match="reduce the team's final"):
        ctx.router.route_team(
            [
                {"agent_type": role}
                for role in ("solver", "solver", "solver", "critic", "researcher")
            ]
        )


def test_pin_for_a_role_outside_the_team_does_not_block_it() -> None:
    """A planner pin that starts cooling down after planning is irrelevant here."""
    from src.providers.quota import fingerprint_key

    ctx = _ctx_with_catalog(
        {
            "groq": [{"id": "llama-m", "family": "llama", "roles": ["planner"]}],
            "cerebras": [{"id": "qwen-m", "family": "qwen", "roles": ["solver"]}],
            "openrouter": [{"id": "gemini-m", "family": "gemini", "roles": ["critic"]}],
        },
        provider_keys={
            "groq": CANARY_PROV,
            "cerebras": "csk-TEST-KEY-222",
            "openrouter": "sk-TEST-KEY-333",
        },
        pins={"planner": "llama-m"},
    )
    ctx.router._w._limiter.report_429(
        "groq", fingerprint_key(CANARY_PROV), "llama-m", retry_after=600.0
    )
    routing = ctx.router.route_team(
        [{"agent_type": "solver"}, {"agent_type": "critic"}]
    )
    assert set(routing.families) == {"qwen", "gemini"}
