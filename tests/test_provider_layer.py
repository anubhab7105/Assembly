"""Tests for the config-driven provider layer (all offline via respx)."""

import time
from collections import deque
from datetime import date
from typing import Any, Self

import httpx
import pytest
import respx
from pydantic import ValidationError

from src.core.config import settings
from src.providers.base import ChatMessage
from src.providers.config import load_models_config
from src.providers.errors import (
    AuthError,
    BadResponse,
    ProviderDown,
    RateLimited,
    classify_exception,
    parse_retry_after,
)
from src.providers.gemini_provider import GeminiProvider
from src.providers.openai_compat import OpenAICompatibleProvider
from src.providers.quota import get_limiter
from src.providers.registry import ProviderDisabledError, get_provider
from src.providers.router import ModelRouter
from tests.conftest import make_models_yaml


@pytest.fixture(autouse=True)
def _fresh_quota_state() -> None:
    """generate() reports 429s into the shared limiter; reset per test."""
    get_limiter().reset()


def _custom_providers() -> dict:
    return {
        "groq": [
            {
                "id": "groq-custom-fast",
                "family": "gpt-oss",
                "roles": ["solver", "planner"],
            }
        ],
        "cerebras": [
            {
                "id": "cerebras-custom-strong",
                "family": "qwen",
                "roles": ["solver", "critic"],
            }
        ],
        "openrouter": [
            {
                "id": "or-custom-research",
                "family": "gemini",
                "roles": ["researcher", "planner"],
            }
        ],
    }


SUCCESS_BODY = {
    "id": "chatcmpl-test",
    "choices": [
        {
            "message": {"role": "assistant", "content": "hello"},
            "finish_reason": "stop",
        }
    ],
    "usage": {"prompt_tokens": 5, "completion_tokens": 7, "total_tokens": 12},
}


def _messages():
    from src.providers.base import ChatMessage

    return [ChatMessage(role="user", content="hi")]


def _provider(**kwargs):
    args = {
        "provider_id": "test",
        "api_key": "k",
        "base_url": "https://api.test/v1",
        "default_model": "m",
    }
    args.update(kwargs)
    return OpenAICompatibleProvider(**args)


# ── Catalog loading & validation ──────────────────────────────────────


def test_repo_catalog_loads_with_sane_entries() -> None:
    config = load_models_config()
    assert set(config.providers) >= {"gemini", "groq", "cerebras", "openrouter"}
    for provider_id, spec in config.providers.items():
        for model in spec.models:
            assert model.id and model.family and model.roles, provider_id


def test_groq_project_dashboard_tpd_is_loaded_for_each_configured_model() -> None:
    config = load_models_config()
    groq = config.providers["groq"]
    assert {model.id: model.limits.tpd for model in groq.models} == {
        "openai/gpt-oss-20b": 200_000,
        "openai/gpt-oss-120b": 200_000,
        "qwen/qwen3.8-27b": 200_000,
    }


def test_catalog_freshness_gate_keeps_unknown_or_stale_providers_unroutable() -> None:
    from src.providers.config import provider_limits_issue

    config = load_models_config()
    gemini_today = date(2026, 12, 22)
    groq_today = date(2026, 12, 20)
    today = date(2026, 12, 6)

    # These dashboard-backed entries have all four required fields and a
    # fresh verification date. Use a controlled date for each snapshot:
    # Gemini was refreshed on Dec 22, while Groq remains fresh through Dec 20.
    # Optional TPD must not block either provider.
    gemini_issue = provider_limits_issue(
        "gemini", config.providers["gemini"], today=gemini_today
    )
    groq_issue = provider_limits_issue(
        "groq", config.providers["groq"], today=groq_today
    )
    assert gemini_issue is None
    assert groq_issue is None

    # Unknown required fields and stale verification dates must remain visible
    # as readiness issues rather than being silently treated as unlimited.
    mistral_issue = provider_limits_issue(
        "mistral", config.providers["mistral"], today=today
    )
    assert mistral_issue is not None and "rpd" in mistral_issue
    openrouter_issue = provider_limits_issue(
        "openrouter", config.providers["openrouter"], today=today
    )
    assert openrouter_issue is not None and "STALE" in openrouter_issue
    for provider_id in ("cerebras", "nvidia", "huggingface"):
        assert (
            provider_limits_issue(
                provider_id, config.providers[provider_id], today=today
            )
            is not None
        )


def test_unknown_family_fails_loudly(tmp_path) -> None:
    providers = _custom_providers()
    providers["groq"][0]["family"] = "skynet"
    with pytest.raises(ValidationError, match="unknown model family"):
        load_models_config(make_models_yaml(tmp_path, providers))


def test_missing_field_fails_loudly(tmp_path) -> None:
    providers = _custom_providers()
    del providers["groq"][0]["id"]
    with pytest.raises(ValidationError):
        load_models_config(make_models_yaml(tmp_path, providers))


def test_missing_file_fails_loudly(tmp_path) -> None:
    with pytest.raises(FileNotFoundError):
        load_models_config(tmp_path / "nope.yaml")


def test_legacy_provider_limits_rejected(tmp_path) -> None:
    """One shape only: provider-level `limits:` fails validation."""
    path = tmp_path / "models.yaml"
    path.write_text(
        "providers:\n"
        "  groq:\n"
        "    base: openai-compatible\n"
        "    url: http://127.0.0.1:9/v1\n"
        "    enabled: true\n"
        "    models:\n"
        "      - id: m\n"
        "        family: gpt-oss\n"
        "        roles: [solver]\n"
        "        scope: model\n"
        "        limits: {rpm: 1, rpd: 1, tpm: 1, context_tokens: 100}\n"
        "    limits: {rpm: 1, rpd: 1, tpm: 1}\n",
        encoding="utf-8",
    )
    with pytest.raises(ValidationError):
        load_models_config(path)


def test_unlimited_literal_accepted(tmp_path) -> None:
    providers = _custom_providers()
    providers["groq"][0]["limits"] = {"tpm": "unlimited"}
    config = load_models_config(make_models_yaml(tmp_path, providers))
    assert config.limits_of("groq", "groq-custom-fast").tpm == "unlimited"


def test_tpd_optional_forms_accepted(tmp_path) -> None:
    """tpd accepts int / "unlimited" / absent / null — none fail validation."""
    from src.providers.config import validate_limits_filled

    providers = _custom_providers()
    providers["groq"][0]["limits"] = {"tpd": 50000}
    providers["cerebras"][0]["limits"] = {"tpd": "unlimited"}
    providers["openrouter"][0]["limits"] = {"tpd": None}
    config = load_models_config(make_models_yaml(tmp_path, providers))
    assert config.limits_of("groq", "groq-custom-fast").tpd == 50000
    assert config.limits_of("cerebras", "cerebras-custom-strong").tpd == "unlimited"
    assert config.limits_of("openrouter", "or-custom-research").tpd is None
    validate_limits_filled(config)  # tpd never blocks enabled providers


def test_limit_scope_defaults_to_model(tmp_path) -> None:
    config = load_models_config(make_models_yaml(tmp_path, _custom_providers()))
    assert config.scope_of("groq", "groq-custom-fast") == "model"


def test_model_spec_unknown_ids_raise_key_error(tmp_path) -> None:
    config = load_models_config(make_models_yaml(tmp_path, _custom_providers()))
    with pytest.raises(KeyError):
        config.model_spec("nope", "groq-custom-fast")
    with pytest.raises(KeyError):
        config.model_spec("groq", "nope")


def test_validate_filled_passes_on_filled_catalog(tmp_path) -> None:
    from src.providers.config import validate_limits_filled

    validate_limits_filled(
        load_models_config(make_models_yaml(tmp_path, _custom_providers()))
    )


def test_validate_filled_ignores_disabled_providers(tmp_path) -> None:
    from src.providers.config import validate_limits_filled

    providers = _custom_providers()
    providers["groq"][0]["limits"] = {"rpm": None}
    validate_limits_filled(
        load_models_config(make_models_yaml(tmp_path, providers, enabled=False))
    )


def test_validate_filled_raises_on_enabled_nulls(tmp_path) -> None:
    from src.providers.config import LimitsNotFilledError, validate_limits_filled

    providers = _custom_providers()
    providers["groq"][0]["limits"] = {"rpm": None}
    with pytest.raises(LimitsNotFilledError, match="groq-custom-fast"):
        validate_limits_filled(
            load_models_config(make_models_yaml(tmp_path, providers))
        )


def test_provider_without_verification_date_is_rejected() -> None:
    from src.providers.config import (
        LimitsNotFilledError,
        ProviderSpec,
        validate_provider_limits,
    )

    incomplete = ProviderSpec.model_validate(
        {
            "base": "openai-compatible",
            "url": "https://provider.example/v1",
            "enabled": True,
            "quota_source": "https://provider.example/limits",
            "quota_last_verified": None,
            "models": [
                {
                    "id": "fixture-model",
                    "family": "gemini",
                    "roles": ["solver"],
                    "limits": {
                        "rpm": 10,
                        "rpd": 100,
                        "tpm": 1000,
                        "context_tokens": 32000,
                    },
                }
            ],
        }
    )
    with pytest.raises(LimitsNotFilledError, match="quota_last_verified"):
        validate_provider_limits(
            "fixture-provider", incomplete, today=date(2026, 12, 22)
        )


def test_provider_limits_issue_is_safe_and_actionable(tmp_path) -> None:
    from src.providers.config import provider_limits_issue

    providers = _custom_providers()
    providers["groq"][0]["limits"] = {"rpm": None, "rpd": None, "tpm": None}
    config = load_models_config(make_models_yaml(tmp_path, providers))
    spec = config.providers["groq"].model_copy(
        update={"quota_source": None, "quota_last_verified": None}
    )
    issue = provider_limits_issue("groq", spec)
    assert issue is not None
    assert "quota_source" in issue
    assert "test-key" not in issue


def test_provider_limits_issue_is_none_when_filled_or_disabled(tmp_path) -> None:
    from src.providers.config import provider_limits_issue

    config = load_models_config(make_models_yaml(tmp_path, _custom_providers()))
    assert provider_limits_issue("groq", config.providers["groq"]) is None

    providers = _custom_providers()
    providers["groq"][0]["limits"] = {"rpm": None}
    disabled = load_models_config(
        make_models_yaml(tmp_path, providers, enabled=False, filename="disabled.yaml")
    )
    assert provider_limits_issue("groq", disabled.providers["groq"]) is None


def test_router_skips_provider_with_unfilled_limits(tmp_path, monkeypatch) -> None:
    from src.providers.config import LimitsNotFilledError, validate_provider_limits

    providers = _custom_providers()
    providers["groq"][0]["limits"] = {"rpm": None}
    config = load_models_config(make_models_yaml(tmp_path, providers))
    for pid in ("groq", "cerebras", "openrouter"):
        monkeypatch.setattr(settings, f"{pid}_api_key", "test-key")
    router = ModelRouter(config=config)
    assert "groq" not in router.get_available_providers()
    assert router.get_live_count() == 2
    # Source/date validation is checked before per-model limits, so remove
    # the evidence fields too to specifically exercise unfilled numeric limits.
    spec = config.providers["groq"].model_copy(
        update={
            "quota_source": "https://test.invalid/limits",
            "quota_last_verified": date.today(),
        }
    )
    with pytest.raises(LimitsNotFilledError, match="LIMITS NOT FILLED"):
        validate_provider_limits("groq", spec)


# ── Generic provider: success ─────────────────────────────────────────


@respx.mock
async def test_success_extracts_content_and_usage() -> None:
    route = respx.post("https://api.test/v1/chat/completions").mock(
        return_value=httpx.Response(200, json=SUCCESS_BODY)
    )
    response = await _provider().generate(_messages())

    assert route.called
    assert response.content == "hello"
    assert (response.input_tokens, response.output_tokens, response.total_tokens) == (
        5,
        7,
        12,
    )
    assert response.provider == "test" and response.model == "m"

    import json as jsonlib

    sent = jsonlib.loads(respx.calls[0].request.content.decode())
    assert sent["model"] == "m" and sent["messages"] == [
        {"role": "user", "content": "hi"}
    ]
    assert respx.calls[0].request.headers["authorization"] == "Bearer k"


# ── Generic provider: error taxonomy ──────────────────────────────────


@respx.mock
async def test_429_surfaces_immediately_for_router_failover() -> None:
    route = respx.post("https://api.test/v1/chat/completions").mock(
        side_effect=[
            httpx.Response(
                429,
                headers={"retry-after": "99999"},
                json={"error": {"message": "quota exhausted"}},
            ),
            httpx.Response(200, json=SUCCESS_BODY),
        ]
    )
    # Even with retries configured and a huge Retry-After, the adapter must
    # not sleep/retry the same rate-limited model. generate() reports cooldown.
    with pytest.raises(RateLimited) as exc_info:
        await _provider(max_retries=2).generate(_messages())
    assert exc_info.value.retry_after == 99999.0
    assert route.call_count == 1
    assert get_limiter().is_exhausted("test", _provider()._fingerprint, "m")


@respx.mock
async def test_persistent_429_raises_rate_limited_with_retry_after() -> None:
    respx.post("https://api.test/v1/chat/completions").mock(
        return_value=httpx.Response(429, headers={"retry-after": "3"})
    )
    with pytest.raises(RateLimited) as exc_info:
        await _provider(max_retries=0).generate(_messages())
    assert exc_info.value.retry_after == 3.0


@respx.mock
async def test_401_raises_auth_error_without_retry() -> None:
    route = respx.post("https://api.test/v1/chat/completions").mock(
        return_value=httpx.Response(401, json={"error": {"message": "bad key"}})
    )
    with pytest.raises(AuthError):
        await _provider(max_retries=2).generate(_messages())
    assert route.call_count == 1


@respx.mock
async def test_connection_error_raises_provider_down() -> None:
    respx.post("https://api.test/v1/chat/completions").mock(
        side_effect=httpx.ConnectError("boom")
    )
    with pytest.raises(ProviderDown) as excinfo:
        await _provider(max_retries=1).generate(_messages())
    assert len(respx.calls) == 2
    # Never left the machine: quota may free the reservation.
    assert excinfo.value.dispatched is False


@respx.mock
async def test_timeout_retries_only_within_configured_bound() -> None:
    route = respx.post("https://api.test/v1/chat/completions").mock(
        side_effect=[
            httpx.ReadTimeout("upstream timed out"),
            httpx.ReadTimeout("upstream timed out"),
        ]
    )
    with pytest.raises(ProviderDown, match="timed out") as excinfo:
        await _provider(max_retries=1).generate(_messages())
    assert route.call_count == 2
    # A read timeout happens after dispatch, so usage is unknown: None.
    assert excinfo.value.dispatched is None


@respx.mock
async def test_retry_connect_error_after_read_timeout_keeps_reservation() -> None:
    """A later connect error must not erase an earlier dispatched timeout."""
    route = respx.post("https://api.test/v1/chat/completions").mock(
        side_effect=[
            httpx.ReadTimeout("upstream timed out"),
            httpx.ConnectError("boom"),
        ]
    )
    with pytest.raises(ProviderDown) as excinfo:
        await _provider(max_retries=1).generate(_messages())
    assert route.call_count == 2
    # First attempt may have been dispatched; reservation must be retained.
    assert excinfo.value.dispatched is None


@respx.mock
async def test_malformed_body_raises_bad_response() -> None:
    respx.post("https://api.test/v1/chat/completions").mock(
        return_value=httpx.Response(200, text="not json")
    )
    with pytest.raises(BadResponse):
        await _provider(max_retries=2).generate(_messages())


@respx.mock
async def test_missing_choices_raises_bad_response() -> None:
    respx.post("https://api.test/v1/chat/completions").mock(
        return_value=httpx.Response(200, json={"usage": {}})
    )
    with pytest.raises(BadResponse):
        await _provider().generate(_messages())


def test_retry_after_parsing() -> None:
    assert parse_retry_after("120") == 120.0
    assert parse_retry_after(None) is None
    assert parse_retry_after("garbage") is None


# ── Shared error classification (Gemini conformance) ──────────────────


class _StubStatusError(Exception):
    def __init__(self, status_code: int) -> None:
        super().__init__(f"HTTP {status_code}")
        self.status_code = status_code


def test_classify_exception_shapes() -> None:
    assert isinstance(classify_exception("p", _StubStatusError(429)), RateLimited)
    assert isinstance(classify_exception("p", _StubStatusError(401)), AuthError)
    assert isinstance(classify_exception("p", _StubStatusError(503)), ProviderDown)
    assert isinstance(classify_exception("p", TimeoutError("slow")), ProviderDown)
    original = RateLimited("p", "x", retry_after=1.0)
    assert classify_exception("p", original) is original
    assert isinstance(classify_exception("p", RuntimeError("weird")), ProviderDown)


@pytest.mark.asyncio
async def test_gemini_uses_google_genai_async_client(monkeypatch) -> None:
    from types import SimpleNamespace

    import src.providers.gemini_provider as gemini_module

    class Lease:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, traceback):
            return False

    class Limiter:
        async def acquire(self, *args, **kwargs):
            return Lease()

    class AsyncModels:
        def __init__(self):
            self.request = None

        async def generate_content(self, **kwargs):
            self.request = kwargs
            return SimpleNamespace(
                candidates=[
                    SimpleNamespace(
                        finish_reason="STOP",
                        content=SimpleNamespace(
                            parts=[SimpleNamespace(text="Gemini response")]
                        ),
                    )
                ],
                usage_metadata=SimpleNamespace(
                    prompt_token_count=3,
                    candidates_token_count=4,
                ),
            )

    async_models = AsyncModels()
    cleanup = {"calls": 0}

    async def close_async_client():
        cleanup["calls"] += 1

    client = SimpleNamespace(
        aio=SimpleNamespace(models=async_models, aclose=close_async_client)
    )
    monkeypatch.setattr(gemini_module.genai, "Client", lambda api_key: client)
    monkeypatch.setattr("src.providers.quota.get_limiter", lambda: Limiter())

    provider = GeminiProvider(api_key="test-key", default_model="gemini-test")
    assert provider.is_available()
    response = await provider._generate_inner(
        [
            ChatMessage(role="system", content="Be concise"),
            ChatMessage(role="user", content="Hello"),
        ],
        "gemini-test",
        0.3,
        256,
    )

    assert response.content == "Gemini response"
    assert response.finish_reason == "STOP"
    assert response.input_tokens == 3
    assert response.output_tokens == 4
    assert async_models.request["model"] == "gemini-test"
    assert async_models.request["contents"] == [
        {"role": "user", "parts": [{"text": "Hello"}]}
    ]
    assert async_models.request["contents"][0]["role"] == "user"
    assert async_models.request["config"].system_instruction == "Be concise"
    assert async_models.request["config"].max_output_tokens == 256

    await provider.aclose()
    await provider.aclose()
    assert cleanup["calls"] == 1
    assert provider.is_available() is False


def test_nvidia_example_placeholder_is_not_treated_as_a_real_key(monkeypatch) -> None:
    from pydantic import SecretStr

    monkeypatch.setattr(
        settings, "nvidia_api_key", SecretStr("nvapi-your-nvidia-api-key")
    )
    assert settings.has_provider("nvidia") is False


def test_nvidia_and_mistral_env_keys_are_mapped() -> None:
    from src.core.keystore import EnvKeyStore

    attrs = EnvKeyStore._key_attrs()
    assert attrs["mistral"] == "mistral_api_key"
    assert attrs["nvidia"] == "nvidia_api_key"


# ── Registry ──────────────────────────────────────────────────────────


def test_registry_builds_generic_and_gemini() -> None:
    groq = get_provider("groq", "k")
    assert isinstance(groq, OpenAICompatibleProvider)
    assert groq.get_available_models()[0] == "openai/gpt-oss-20b"

    gemini = get_provider("gemini", "k")
    assert isinstance(gemini, GeminiProvider)
    assert gemini.default_model == "gemini-3.8-flash"


def test_registry_rejects_unknown_and_disabled() -> None:
    with pytest.raises(KeyError):
        get_provider("skynet", "k")
    catalog = load_models_config()
    disabled = catalog.providers["huggingface"].model_copy(update={"enabled": False})
    config = catalog.model_copy(
        update={"providers": {**catalog.providers, "huggingface": disabled}}
    )
    with pytest.raises(ProviderDisabledError):
        get_provider("huggingface", "k", config=config)


def test_mistral_is_available_for_key_setup_but_not_routing_without_limits() -> None:
    from src.providers.config import provider_limits_issue

    catalog = load_models_config()
    spec = catalog.providers["mistral"]
    assert spec.enabled is True
    assert provider_limits_issue("mistral", spec) is not None
    provider = get_provider("mistral", "test-key", config=catalog)
    assert isinstance(provider, OpenAICompatibleProvider)
    assert provider.get_available_models() == [model.id for model in spec.models]


# ── Switching a model id = editing only models.yaml ───────────────────


def test_model_ids_come_from_yaml_only(tmp_path, monkeypatch) -> None:
    path = make_models_yaml(tmp_path, _custom_providers())
    # Runtime provider keys are read from the live process environment;
    # Settings remains a startup snapshot.
    for pid in ("groq", "cerebras", "openrouter"):
        monkeypatch.setenv(f"{pid.upper()}_API_KEY", "test-key")

    config = load_models_config(path)
    router = ModelRouter(config=config)
    assert router.get_live_count() == 3
    assert router.route("solver").model == "groq-custom-fast"

    path.write_text(
        path.read_text(encoding="utf-8").replace("groq-custom-fast", "groq-turbo"),
        encoding="utf-8",
    )
    router2 = ModelRouter(config=load_models_config(path))
    assert router2.route("solver").model == "groq-turbo"
    assert router2.route("solver").family == "gpt-oss"


def test_repo_router_uses_catalog_ids() -> None:
    config = load_models_config()
    known = {m.id for spec in config.providers.values() for m in spec.models}
    # Live providers come from the real .env; every routed id must be catalogued.
    router = ModelRouter(config=config)
    for role in ("solver", "researcher", "critic", "synthesizer", "planner"):
        try:
            assignment = router.route(role)
        except RuntimeError:
            pytest.skip("fewer than 3 live providers in this environment")
        assert assignment.model in known


async def test_gemini_provider_acquires_quota_once_per_generate(monkeypatch) -> None:
    """GeminiProvider.generate must acquire exactly one quota lease per call."""
    from types import SimpleNamespace

    import src.providers.gemini_provider as gemini_module

    acquire_calls = 0

    class Lease:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

    class CountingLimiter:
        async def acquire(
            self, provider: str, fingerprint: str, model_id: str, est_tokens: int = 0
        ) -> Lease:
            nonlocal acquire_calls
            acquire_calls += 1
            return Lease()

        def report_429(self, *args: object, **kwargs: object) -> None:
            return None

    class FakeAsyncModels:
        async def generate_content(self, **kwargs):
            return SimpleNamespace(
                candidates=[
                    SimpleNamespace(
                        finish_reason="STOP",
                        content=SimpleNamespace(
                            parts=[SimpleNamespace(text="Single lease response")]
                        ),
                    )
                ],
                usage_metadata=SimpleNamespace(
                    prompt_token_count=2, candidates_token_count=3
                ),
            )

    client = SimpleNamespace(aio=SimpleNamespace(models=FakeAsyncModels()))
    monkeypatch.setattr(gemini_module.genai, "Client", lambda api_key: client)
    monkeypatch.setattr("src.providers.quota.get_limiter", lambda: CountingLimiter())

    provider = GeminiProvider(api_key="test-key", default_model="gemini-3.8-flash")
    resp = await provider.generate([ChatMessage(role="user", content="Hello")])
    assert resp.content == "Single lease response"
    assert acquire_calls == 1


async def test_gemini_empty_generation_preserves_measured_usage(monkeypatch) -> None:
    """An empty Gemini turn must settle its measured tokens, not zero them.

    Usage metadata is read before the empty-content raise, so the quota
    lease must settle that usage instead of the failure path zeroing the
    reservation (which would let later calls exceed the free-tier TPM limit).
    """
    from types import SimpleNamespace

    import src.providers.gemini_provider as gemini_module
    from src.providers.errors import TruncatedResponse

    settled: list[int] = []

    class Lease:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, exc_type: object, *args: object) -> None:
            # Mirrors QuotaLease.__aexit__: never auto-settle on failure.
            return None

        def settle(self, actual_tokens: int) -> None:
            settled.append(int(actual_tokens))

    class FakeLimiter:
        async def acquire(
            self, provider: str, fingerprint: str, model_id: str, est_tokens: int = 0
        ) -> Lease:
            return Lease()

        def report_429(self, *args: object, **kwargs: object) -> None:
            return None

    class EmptyAsyncModels:
        async def generate_content(self, **kwargs: Any) -> Any:
            return SimpleNamespace(
                candidates=[
                    SimpleNamespace(
                        finish_reason="MAX_TOKENS",
                        content=SimpleNamespace(parts=[]),
                    )
                ],
                usage_metadata=SimpleNamespace(
                    prompt_token_count=5, candidates_token_count=7
                ),
            )

    client = SimpleNamespace(aio=SimpleNamespace(models=EmptyAsyncModels()))
    monkeypatch.setattr(gemini_module.genai, "Client", lambda api_key: client)
    monkeypatch.setattr("src.providers.quota.get_limiter", lambda: FakeLimiter())

    provider = GeminiProvider(api_key="test-key", default_model="gemini-3.8-flash")
    with pytest.raises(TruncatedResponse):
        await provider.generate([ChatMessage(role="user", content="Hello")])

    # Measured usage (5 + 7) is settled; the failure path must not add a 0.
    assert settled == [12]


async def test_gemini_missing_usage_keeps_reservation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Non-empty Gemini response with no usage metadata must keep reservation."""
    from types import SimpleNamespace

    import src.providers.gemini_provider as gemini_module

    settled: list[int] = []

    class Lease:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, exc_type: object, *args: object) -> None:
            return None

        def settle(self, actual_tokens: int) -> None:
            settled.append(int(actual_tokens))

    class FakeLimiter:
        async def acquire(
            self, provider: str, fingerprint: str, model_id: str, est_tokens: int = 0
        ) -> Lease:
            return Lease()

        def report_429(self, *args: object, **kwargs: object) -> None:
            return None

    class NoUsageModels:
        async def generate_content(self, **kwargs: Any) -> Any:
            return SimpleNamespace(
                candidates=[
                    SimpleNamespace(
                        finish_reason="STOP",
                        content=SimpleNamespace(parts=[SimpleNamespace(text="ok")]),
                    )
                ],
                usage_metadata=None,
            )

    client = SimpleNamespace(aio=SimpleNamespace(models=NoUsageModels()))
    monkeypatch.setattr(gemini_module.genai, "Client", lambda api_key: client)
    monkeypatch.setattr("src.providers.quota.get_limiter", lambda: FakeLimiter())

    provider = GeminiProvider(api_key="test-key", default_model="gemini-3.8-flash")
    resp = await provider.generate([ChatMessage(role="user", content="Hello")])
    assert resp.content == "ok"
    assert settled == []


def test_router_model_load_prioritizes_token_pressure() -> None:
    """Fallback sort should prefer lower TPM pressure over lower request count."""
    from src.providers.router import ModelRouter

    router = object.__new__(ModelRouter)

    class _Limiter:
        def bucket_load(self, provider, key_id, model_id):
            return {("a", "a"): (1, 6500), ("b", "b"): (2, 100)}[(provider, model_id)]

    router._limiter = _Limiter()
    router._fingerprints = {"a": "k", "b": "k"}
    # No limits configured: falls back to raw token pressure, lower first.
    assert router._model_load("a", "a") == 6500.0
    assert router._model_load("b", "b") == 100.0
    assert sorted(["a", "b"], key=lambda x: router._model_load(x, x)) == ["b", "a"]


def test_router_fallback_prefers_headroom_over_raw_tokens(tmp_path: Any) -> None:
    """Fallback sort prefers normalized utilization (headroom), not raw tokens.

    gpt-oss sits near a tiny TPM (high utilization); gemini has headroom
    despite more raw tokens. Sort must prefer gemini.
    """
    from src.providers.config import load_models_config
    from src.providers.quota import QuotaLimiter

    providers = {
        "groq": [
            {
                "id": "gpt-oss",
                "family": "gpt-oss",
                "roles": ["solver"],
                "limits": {"rpm": 20, "tpm": 1000},
            },
            {
                "id": "gemini",
                "family": "gemini",
                "roles": ["solver"],
                "limits": {"rpm": 20, "tpm": 100000},
            },
        ],
    }
    path = make_models_yaml(tmp_path, providers)
    config = load_models_config(path)
    limiter = QuotaLimiter(config=config)
    router = ModelRouter(config=config, keys={"groq": "k1"}, limiter=limiter)
    router._fingerprints = {"groq": "k1"}

    # Inject usage: gpt-oss at 900/1000 (0.9), gemini at 1000/100000 (0.01).
    now = time.monotonic()
    limiter._minute_tokens[("groq", "k1", "gpt-oss")] = deque([(now, 900)])
    limiter._minute_tokens[("groq", "k1", "gemini")] = deque([(now, 1000)])

    assert router._model_load("groq", "gemini") < router._model_load("groq", "gpt-oss")
    assert sorted(
        ["gpt-oss", "gemini"], key=lambda m: router._model_load("groq", m)
    ) == ["gemini", "gpt-oss"]


@respx.mock
async def test_ambiguous_retry_then_success_without_usage_keeps_reservation(
    monkeypatch,
) -> None:
    """A timeout then a 200 with no usage must not free the quota reservation."""

    settled: list[int] = []

    class Lease:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, *args):
            return None

        def settle(self, actual_tokens: int) -> None:
            settled.append(int(actual_tokens))

    class FakeLimiter:
        async def acquire(self, provider, fingerprint, model_id, est_tokens=0):
            return Lease()

        def report_429(self, *args, **kwargs):
            return None

    route = respx.post("https://api.test/v1/chat/completions").mock(
        side_effect=[
            httpx.ReadTimeout("upstream timed out"),
            httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}),
        ]
    )
    monkeypatch.setattr("src.providers.quota.get_limiter", lambda: FakeLimiter())
    provider = _provider(max_retries=1)
    resp = await provider.generate(_messages())
    assert resp.content == "ok"
    assert route.call_count == 2
    # No usage reported after an ambiguous prior attempt: keep reservation (no settle).
    assert settled == []
