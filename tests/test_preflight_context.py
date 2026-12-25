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
    assert seen[-1] == (12, ["llama", "qwen"])
    assert {d.family for d in res_kw.decisions}.issubset({"llama", "qwen"})

    # Positional call: (problem_type, complexity, time_budget_minutes, allowed_families).
    res_pos = ctx.router.route_team(team, "general", "medium", 7, ["llama", "qwen"])
    assert seen[-1] == (7, ["llama", "qwen"])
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
