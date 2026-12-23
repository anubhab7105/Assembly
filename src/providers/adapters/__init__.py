"""Assembly — provider-specific key verification adapters (issue #39 phase 3).

``adapter_for`` is the single dispatch point used by
``src.api.keys.verify_provider_key``: every provider's auth check, model
discovery, and quota-evidence retrieval goes through one
:class:`ProviderAdapter` interface. Each adapter reports its capabilities
through ``src.providers.verification`` — unsupported steps stay
explicitly unsupported, dashboard-only quota requirements stay manual,
and no quota value is ever inferred or fabricated.
"""

from src.providers.adapters.base import (
    AdapterDeps,
    AdapterModel,
    AdapterProviderSpec,
    ProviderAdapter,
)
from src.providers.adapters.gemini import GeminiAdapter
from src.providers.adapters.huggingface import HuggingFaceAdapter
from src.providers.adapters.openai_compat import OpenAICompatibleAdapter
from src.providers.adapters.openrouter import OpenRouterAdapter
from src.providers.adapters.schemas import (
    COPY_HINT,
    KeyMetadataVerification,
    KeyTestResponse,
    ObservedQuota,
    VerifiedModelMetadata,
)

__all__ = [
    "COPY_HINT",
    "AdapterDeps",
    "AdapterModel",
    "AdapterProviderSpec",
    "GeminiAdapter",
    "HuggingFaceAdapter",
    "KeyMetadataVerification",
    "KeyTestResponse",
    "ObservedQuota",
    "OpenAICompatibleAdapter",
    "OpenRouterAdapter",
    "ProviderAdapter",
    "VerifiedModelMetadata",
    "adapter_for",
]


def adapter_for(
    provider_id: str, spec: AdapterProviderSpec, deps: AdapterDeps
) -> ProviderAdapter:
    """Pick the verification adapter for one catalog provider.

    OpenRouter is matched before its openai-compatible base so the key
    metadata step is added. An unknown base raises ``ValueError`` rather
    than probing through an unverified transport path.
    """
    base = getattr(spec, "base", "")
    if base == "openai-compatible":
        if provider_id == "openrouter":
            return OpenRouterAdapter(provider_id, deps)
        return OpenAICompatibleAdapter(provider_id, deps)
    if base == "google-genai":
        return GeminiAdapter(provider_id, deps)
    if base == "huggingface":
        return HuggingFaceAdapter(provider_id, deps)
    raise ValueError(
        f"No verification adapter for provider {provider_id!r} (base {base!r})"
    )
