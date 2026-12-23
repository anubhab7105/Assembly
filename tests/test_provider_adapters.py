"""Offline regression tests for the provider verification adapters (issue #39).

Every test is fully offline: transports are fakes injected through
``AdapterDeps``, so no request ever leaves the machine. They pin the
behaviour extracted from ``src/api/keys.py`` when the adapters were
introduced — including the PR #207 hardening (per-step ``authorize``,
retryable metadata failures, disabled-provider notes) and the issue #39
rule that unsupported capabilities are reported, never simulated.
"""

from types import SimpleNamespace
from typing import Any

import pytest

from src.providers.adapters import (
    GeminiAdapter,
    HuggingFaceAdapter,
    OpenAICompatibleAdapter,
    OpenRouterAdapter,
    adapter_for,
)
from src.providers.adapters.base import AdapterDeps
from src.providers.adapters.schemas import (
    KeyMetadataVerification,
    KeyTestResponse,
)
from src.providers.verification import (
    ALLOWED_QUOTA_FIELDS,
    QuotaEvidenceType,
    provider_capabilities,
)

FAKE_KEY = "sk-ADAPTER-TEST-KEY"

#: The seven providers configured in models.yaml today, with the adapter
#: each must dispatch to (groq/cerebras/mistral/nvidia share the
#: openai-compatible base; openrouter is matched before that base).
EXPECTED_ADAPTERS: dict[str, type] = {
    "groq": OpenAICompatibleAdapter,
    "gemini": GeminiAdapter,
    "openrouter": OpenRouterAdapter,
    "cerebras": OpenAICompatibleAdapter,
    "mistral": OpenAICompatibleAdapter,
    "nvidia": OpenAICompatibleAdapter,
    "huggingface": HuggingFaceAdapter,
}


def _spec(
    base: str = "openai-compatible",
    *,
    url: str | None = "https://api.example/v1",
    enabled: bool = True,
    models: list[str] | None = None,
) -> Any:
    return SimpleNamespace(
        base=base,
        url=url,
        enabled=enabled,
        headers={},
        models=[SimpleNamespace(id=m) for m in (models or ["model-a"])],
    )


def _verification() -> KeyMetadataVerification:
    return KeyMetadataVerification(
        checked_at="2026-12-23T00:00:00Z",
        provider_enabled=True,
        model_catalog_checked=True,
        models=[],
        observed_quotas=[],
        unverified_fields=[],
        quota_metadata_ready=False,
        note="fake",
    )


class _Transports:
    """Recording fakes for every callable in AdapterDeps."""

    def __init__(
        self,
        *,
        list_status: int = 200,
        listed: list[str] | None = None,
        metadata_status: int = 200,
        probe_results: dict[str, KeyTestResponse] | None = None,
    ) -> None:
        self.list_status = list_status
        self.listed = listed or ["model-a"]
        self.metadata_status = metadata_status
        self.probe_results = probe_results or {}
        self.calls: list[str] = []
        self.labels: list[str] = []
        # Recorded metadata-builder arguments so tests can assert the
        # adapter forwarded the transport's evidence verbatim (CodeRabbit:
        # the fake must not silently accept wrong arguments).
        self.metadata_args: list[tuple[Any, ...]] = []
        self.metadata_kwargs: list[dict[str, Any]] = []

    async def list_gemini(self, key: str) -> Any:
        self.calls.append(f"list_gemini:{key}")
        return (self.list_status, self.listed, False, {})

    async def list_openai(self, url: str, key: str, headers: Any) -> Any:
        self.calls.append(f"list_openai:{url}:{key}")
        return (self.list_status, self.listed, False, {}, {"x-limit": "5"})

    async def openrouter_key_info(self, key: str) -> Any:
        self.calls.append(f"openrouter_key_info:{key}")
        return (self.metadata_status, {"limit": 50})

    async def test_huggingface(
        self, provider: str, model: str, key: str
    ) -> KeyTestResponse:
        self.calls.append(f"test_huggingface:{model}:{key}")
        return self.probe_results.get(
            model,
            KeyTestResponse(
                provider=provider, valid=True, rate_limited=False, model_available=True
            ),
        )

    def classify_list_result(
        self, provider: str, label: str, model: str, *args: Any
    ) -> KeyTestResponse:
        self.labels.append(label)
        return KeyTestResponse(
            provider=provider,
            valid=self.list_status == 200,
            rate_limited=False,
            model=model or None,
        )

    def build_key_metadata_verification(self, *args: Any, **kwargs: Any) -> Any:
        self.calls.append("build_metadata")
        self.metadata_args.append(args)
        self.metadata_kwargs.append(kwargs)
        return _verification()

    def deps(self) -> AdapterDeps:
        return AdapterDeps(
            list_gemini=self.list_gemini,
            list_openai=self.list_openai,
            openrouter_key_info=self.openrouter_key_info,
            test_huggingface=self.test_huggingface,
            classify_list_result=self.classify_list_result,
            build_key_metadata_verification=self.build_key_metadata_verification,
        )


# ── Dispatch ──────────────────────────────────────────────────────────


def test_adapter_for_covers_every_configured_provider() -> None:
    """All seven models.yaml providers dispatch to the expected adapter
    without a ValueError (issue #39 phase 3: seven-provider coverage)."""
    for provider_id, expected_cls in EXPECTED_ADAPTERS.items():
        base = {
            GeminiAdapter: "google-genai",
            HuggingFaceAdapter: "huggingface",
        }.get(expected_cls, "openai-compatible")
        adapter = adapter_for(provider_id, _spec(base), _Transports().deps())
        assert type(adapter) is expected_cls, provider_id


def test_adapter_for_unknown_base_raises_value_error() -> None:
    """An unknown base never probes through an unverified transport path;
    it raises so the dispatcher can answer its retryable catalog message."""
    with pytest.raises(ValueError, match="No verification adapter"):
        adapter_for("mystery", _spec("webrtc"), _Transports().deps())


# ── Declared capabilities are honest ─────────────────────────────────


def test_capabilities_are_declared_and_conservative() -> None:
    """Each configured provider declares real capabilities; nothing is
    overstated and observable quota fields stay within the allowed set."""
    caps = {pid: provider_capabilities(pid) for pid in EXPECTED_ADAPTERS}
    assert all(c.key_validation for c in caps.values())
    # Gemini / HF limits are dashboard-only; HF has no list endpoint.
    assert caps["gemini"].quota_evidence is QuotaEvidenceType.dashboard_manual
    assert caps["huggingface"].model_discovery is False
    assert caps["huggingface"].quota_evidence is QuotaEvidenceType.dashboard_manual
    # OpenRouter's key API reports a key-scope allowance, NOT account
    # quota, so no observable quota fields may be claimed.
    assert caps["openrouter"].observable_quota_fields == []
    assert caps["openrouter"].quota_evidence is QuotaEvidenceType.account_api
    # Groq headers are documented evidence for exactly two fields.
    assert set(caps["groq"].observable_quota_fields) <= ALLOWED_QUOTA_FIELDS
    # Dashboard-only providers still tell the user what to confirm.
    assert all(caps[pid].manual_confirmation for pid in caps)


def test_unknown_provider_capabilities_fully_manual() -> None:
    """An unregistered provider degrades to a fully manual profile rather
    than inheriting optimistic defaults."""
    caps = provider_capabilities("not-a-provider")
    assert caps.key_validation is False
    assert caps.model_discovery is False
    assert caps.quota_evidence is QuotaEvidenceType.none
    assert caps.observable_quota_fields == []
    assert caps.manual_confirmation is not None


# ── Gemini / OpenAI-compatible flows ─────────────────────────────────


@pytest.mark.asyncio
async def test_gemini_adapter_attaches_verification_with_google_label() -> None:
    transports = _Transports()
    result = await GeminiAdapter("gemini", transports.deps()).verify(
        FAKE_KEY, _spec("google-genai", url=None)
    )
    assert result.valid is True
    assert result.verification is not None
    assert transports.labels == ["Google"]  # classify label preserved


@pytest.mark.asyncio
async def test_openai_compat_adapter_forwards_quota_headers() -> None:
    transports = _Transports()
    result = await OpenAICompatibleAdapter("groq", transports.deps()).verify(
        FAKE_KEY, _spec("openai-compatible", url="https://api.groq.example/v1")
    )
    assert result.valid is True
    assert result.verification is not None
    assert transports.calls == [
        "list_openai:https://api.groq.example/v1:sk-ADAPTER-TEST-KEY",
        "build_metadata",
    ]
    # The transport's quota headers must reach the metadata builder verbatim
    # (CodeRabbit: the fake previously discarded arguments, so a broken
    # forwarding pass would still look green).
    assert transports.metadata_args, "metadata builder was never called"
    assert transports.metadata_args[-1][4] == {"x-limit": "5"}


@pytest.mark.asyncio
async def test_disabled_provider_with_valid_key_gets_note() -> None:
    """A valid key for a disabled provider must not look silently usable."""
    transports = _Transports()
    result = await OpenAICompatibleAdapter("mistral", transports.deps()).verify(
        FAKE_KEY, _spec("openai-compatible", enabled=False)
    )
    assert result.valid is True
    assert "still disabled in models.yaml" in (result.message or "")


# ── OpenRouter: authorize-gated metadata step ─────────────────────────


@pytest.mark.asyncio
async def test_openrouter_metadata_success_builds_verification() -> None:
    transports = _Transports(metadata_status=200)
    result = await OpenRouterAdapter("openrouter", transports.deps()).verify(
        FAKE_KEY, _spec("openai-compatible", url="https://openrouter.ai/api/v1")
    )
    assert result.valid is True
    assert result.verification is not None
    assert "openrouter_key_info:sk-ADAPTER-TEST-KEY" in transports.calls


@pytest.mark.asyncio
async def test_openrouter_authorize_lapse_skips_metadata_request() -> None:
    """A credential replaced while the list call was outstanding is never
    sent on the follow-up metadata request (PR #207: per-step authority)."""
    transports = _Transports(metadata_status=200)

    async def _deny() -> bool:
        return False

    result = await OpenRouterAdapter("openrouter", transports.deps()).verify(
        FAKE_KEY, _spec("openai-compatible"), authorize=_deny
    )
    # List result stands; no metadata call was made and no key echoed.
    assert result.valid is True
    assert result.verification is not None
    assert not any(c.startswith("openrouter_key_info") for c in transports.calls)
    assert FAKE_KEY not in (result.message or "")


@pytest.mark.asyncio
async def test_openrouter_metadata_auth_failure_rejects_key() -> None:
    transports = _Transports(metadata_status=401)
    result = await OpenRouterAdapter("openrouter", transports.deps()).verify(
        FAKE_KEY, _spec("openai-compatible")
    )
    assert result.valid is False
    assert result.error_code == "auth_error"
    assert FAKE_KEY not in (result.message or "")


@pytest.mark.asyncio
async def test_openrouter_metadata_rate_limit_is_retryable() -> None:
    """A rate-limited metadata step is retryable, never evidence the key
    is invalid."""
    transports = _Transports(metadata_status=429)
    result = await OpenRouterAdapter("openrouter", transports.deps()).verify(
        FAKE_KEY, _spec("openai-compatible")
    )
    assert result.valid is False
    assert result.rate_limited is True
    assert result.error_code == "rate_limited"


# ── Hugging Face: per-model probes ────────────────────────────────────


@pytest.mark.asyncio
async def test_huggingface_probes_every_configured_model() -> None:
    transports = _Transports(
        probe_results={
            "model-b": KeyTestResponse(
                provider="huggingface",
                valid=True,
                rate_limited=False,
                model_available=False,
            )
        }
    )
    result = await HuggingFaceAdapter("huggingface", transports.deps()).verify(
        FAKE_KEY,
        _spec("huggingface", url=None, models=["model-a", "model-b"]),
    )
    assert result.valid is True
    assert result.available_models == ["model-a"]
    assert result.verification is not None
    assert transports.calls.count("test_huggingface:model-b:sk-ADAPTER-TEST-KEY") == 1


@pytest.mark.asyncio
async def test_huggingface_authorize_lapse_stops_remaining_probes() -> None:
    """After the credential changes mid-sweep, no further probe is sent and
    the response says why (PR #207: per-step authority)."""
    transports = _Transports()

    async def _deny() -> bool:
        return False

    adapter = HuggingFaceAdapter("huggingface", transports.deps())
    result = await adapter.verify(
        FAKE_KEY,
        _spec("huggingface", url=None, models=["model-a", "model-b", "model-c"]),
        authorize=_deny,
    )
    assert result.valid is True
    assert result.message is not None
    assert result.message.startswith("Stored key changed during verification")
    probe_calls = [c for c in transports.calls if c.startswith("test_huggingface")]
    assert probe_calls == ["test_huggingface:model-a:sk-ADAPTER-TEST-KEY"]
    assert FAKE_KEY not in result.message


@pytest.mark.asyncio
async def test_huggingface_authorize_lapse_on_disabled_provider_keeps_note() -> None:
    """A valid key for a *disabled* provider that also hit an authorize
    lapse must still surface the disabled-provider note (CodeRabbit: the
    lapse return previously bypassed ``_note_if_disabled``)."""
    transports = _Transports()

    async def _deny() -> bool:
        return False

    result = await HuggingFaceAdapter("huggingface", transports.deps()).verify(
        FAKE_KEY,
        _spec("huggingface", url=None, enabled=False, models=["model-a", "model-b"]),
        authorize=_deny,
    )
    assert result.valid is True
    # Both facts must survive (CodeRabbit: preserve the reauthorization-stop
    # explanation AND the disabled-provider notice in the same message).
    assert "remaining model checks were skipped" in (result.message or "")
    assert "still disabled in models.yaml" in (result.message or "")


@pytest.mark.asyncio
async def test_huggingface_failed_probe_is_not_availability_evidence() -> None:
    """A probe that errors (rather than answering 404) must not count as
    either available or unavailable."""
    transports = _Transports(
        probe_results={
            "model-b": KeyTestResponse(
                provider="huggingface",
                valid=False,
                rate_limited=False,
                error_code="unreachable",
            )
        }
    )
    result = await HuggingFaceAdapter("huggingface", transports.deps()).verify(
        FAKE_KEY,
        _spec("huggingface", url=None, models=["model-a", "model-b"]),
    )
    assert result.valid is True
    assert "model-b" not in (result.available_models or [])
    assert "build_metadata" in transports.calls  # partial evidence recorded
    # A failed probe is recorded as unknown (None), never as evidence of
    # unavailability (CodeRabbit: asserted on the forwarded arguments).
    assert transports.metadata_kwargs[-1]["model_availability"]["model-b"] is None


# ── Dispatcher seam: keys.py monkeypatch seams survive ─────────────────


@pytest.mark.asyncio
async def test_verify_provider_key_uses_patched_transport() -> None:
    """``monkeypatch.setattr(keys_mod, "_list_gemini", ...)`` style seams
    keep working through adapter dispatch: the binder picks up the patched
    module attribute at call time, not import time."""
    import src.api.keys as keys_mod

    calls: list[str] = []

    async def _patched_list_gemini(key: str) -> Any:
        calls.append(f"patched_list_gemini:{key}")
        return (200, ["model-a"], False, {})

    original = keys_mod._list_gemini
    keys_mod._list_gemini = _patched_list_gemini  # type: ignore[method-assign]
    try:
        result = await keys_mod.verify_provider_key("gemini", FAKE_KEY)
    finally:
        keys_mod._list_gemini = original  # type: ignore[method-assign]
    assert result.valid is True
    assert calls == ["patched_list_gemini:sk-ADAPTER-TEST-KEY"]
    assert FAKE_KEY not in (result.message or "")
