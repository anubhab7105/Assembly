"""OpenAI-compatible verification adapter (groq/cerebras/mistral/nvidia).

One auth-only GET ``{base}/models`` call. Response headers are retained
only where the provider documents their meaning (Groq's two rate-limit
headers); other providers' headers are not quota evidence.
"""

from collections.abc import Awaitable, Callable

from .base import AdapterProviderSpec, ProviderAdapter
from .schemas import KeyTestResponse


class OpenAICompatibleAdapter(ProviderAdapter):
    """Auth check via the OpenAI-compatible models-list endpoint."""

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
            quota_headers,
        ) = await self.deps.list_openai(spec.url or "", key, dict(spec.headers))
        result = self.deps.classify_list_result(
            self.provider_id,
            self.provider_id,
            model,
            list_status,
            listed,
            invalid_key_signal,
        )
        if list_status == 200:
            result.verification = self.deps.build_key_metadata_verification(
                self.provider_id, spec, listed, model_metadata, quota_headers, {}
            )
        return self._note_if_disabled(spec, result)
