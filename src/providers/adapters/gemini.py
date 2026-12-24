"""Google AI Studio (Gemini) verification adapter."""

from collections.abc import Awaitable, Callable

from .base import AdapterProviderSpec, ProviderAdapter
from .schemas import KeyTestResponse


class GeminiAdapter(ProviderAdapter):
    """models-list auth check; rate limits are dashboard-only today."""

    async def verify(
        self,
        key: str,
        spec: AdapterProviderSpec,
        *,
        authorize: Callable[[], Awaitable[bool]] | None = None,
    ) -> KeyTestResponse:
        model = spec.models[0].id if spec.models else ""
        (
            list_status,
            listed,
            invalid_key_signal,
            model_metadata,
        ) = await self.deps.list_gemini(key)
        result = self.deps.classify_list_result(
            self.provider_id,
            "Google",
            model,
            list_status,
            listed,
            invalid_key_signal,
        )
        if list_status == 200:
            result.verification = self.deps.build_key_metadata_verification(
                self.provider_id, spec, listed, model_metadata, {}, {}
            )
        return self._note_if_disabled(spec, result)
