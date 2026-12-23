"""Assembly — provider verification adapter contracts (issue #39 phase 3).

Adapters put the existing per-provider probes (model list, OpenRouter key
metadata, Hugging Face per-model probes) behind one interface so every
caller gets uniform behaviour, while each adapter reports — via
``src.providers.verification`` — exactly what it can and cannot verify.
Capabilities are never overstated: unsupported steps stay explicitly
unsupported, dashboard-only requirements stay manual, and quota values
are never inferred or fabricated.

Transport code is NOT duplicated here: ``src/api/keys.py`` injects its own
module-level probe functions through :class:`AdapterDeps` on every call, so
the existing test patch seams keep working unchanged.
"""

from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Mapping, Protocol

from src.providers.verification import ProviderVerificationCapabilities
from src.providers.verification import provider_capabilities

from .schemas import KeyMetadataVerification, KeyTestResponse


class AdapterModel(Protocol):
    """Structural subset of a models.yaml model entry used by adapters."""

    id: str


class AdapterProviderSpec(Protocol):
    """Structural subset of a models.yaml provider entry used by adapters."""

    base: str
    enabled: bool
    headers: Mapping[str, str]
    models: Sequence[AdapterModel]
    url: str | None


#: Auth-only model-list probe result:
#: (status, listed ids, invalid-key signal, per-model metadata).
ListProbeResult = tuple[int | None, list[str], bool, dict[str, dict[str, int]]]

#: OpenAI-compatible model-list probe result: the list probe plus the two
#: Groq-documented rate-limit headers.
OpenAIListProbeResult = tuple[
    int | None, list[str], bool, dict[str, dict[str, int]], dict[str, str]
]


@dataclass(frozen=True)
class AdapterDeps:
    """Transport and interpretation callables injected from src.api.keys.

    The dispatcher binds the *current* module attributes on every call, so
    ``monkeypatch.setattr(keys_mod, "_list_gemini", ...)`` style seams keep
    working and no transport code is duplicated here.
    """

    list_gemini: Callable[[str], Awaitable[ListProbeResult]]
    list_openai: Callable[
        [str, str, Mapping[str, str]], Awaitable[OpenAIListProbeResult]
    ]
    openrouter_key_info: Callable[[str], Awaitable[tuple[int | None, dict[str, int]]]]
    test_huggingface: Callable[[str, str, str], Awaitable[KeyTestResponse]]
    classify_list_result: Callable[..., KeyTestResponse]
    build_key_metadata_verification: Callable[..., KeyMetadataVerification]


class ProviderAdapter(ABC):
    """Common interface for one provider's key-verification behaviour."""

    def __init__(self, provider_id: str, deps: AdapterDeps) -> None:
        self.provider_id = provider_id
        self.deps = deps

    @property
    def capabilities(self) -> ProviderVerificationCapabilities:
        """Declared capabilities; never overstated (see verification.py)."""
        return provider_capabilities(self.provider_id)

    def _note_if_disabled(
        self, spec: AdapterProviderSpec, result: KeyTestResponse
    ) -> KeyTestResponse:
        """A valid key for a disabled provider must not be routed silently.

        The note is *appended* to any existing message rather than replacing
        it, so caller-relevant facts (e.g. the HF authorize-lapse
        "remaining model checks were skipped" explanation) survive alongside
        the disabled-provider note.
        """
        if not spec.enabled and result.valid:
            note = (
                f"Key verified; {self.provider_id} is still disabled in "
                "models.yaml and will not be used for runs."
            )
            if result.message:
                result.message = f"{result.message} {note}"
            else:
                result.message = note
        return result

    @abstractmethod
    async def verify(
        self,
        key: str,
        spec: AdapterProviderSpec,
        *,
        authorize: Callable[[], Awaitable[bool]] | None = None,
    ) -> KeyTestResponse:
        """Verify one cleaned key; never store, log, or echo key material."""
