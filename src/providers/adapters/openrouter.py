"""OpenRouter verification adapter (models list + per-key metadata)."""

from collections.abc import Awaitable, Callable

from .base import AdapterProviderSpec
from .openai_compat import OpenAICompatibleAdapter
from .schemas import COPY_HINT, KeyTestResponse


class OpenRouterAdapter(OpenAICompatibleAdapter):
    """Adds the authorize-gated ``/api/v1/key`` metadata step.

    The metadata request reports a per-key free-model daily *allowance*
    (key scope), not the account RPM/RPD/TPM quota — see the capability
    notes in ``src/providers/verification.py``: account quota stays
    dashboard-only and is never inferred from the allowance.
    """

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
        openrouter_key_info: dict[str, int] = {}
        openrouter_key_status: int | None = 200
        # Distinct from the helper's transport-failure ``None`` status:
        # this marks "the metadata step was deliberately skipped" only.
        metadata_skipped = False
        if list_status == 200:
            if authorize is not None and not await authorize():
                # The credential may have been replaced/removed locally
                # while the list call was outstanding: never send it on the
                # follow-up metadata request. The list result stands
                # without key metadata.
                metadata_skipped = True
            else:
                (
                    openrouter_key_status,
                    openrouter_key_info,
                ) = await self.deps.openrouter_key_info(key)
        result = self.deps.classify_list_result(
            self.provider_id,
            self.provider_id,
            model,
            list_status,
            listed,
            invalid_key_signal,
        )
        if list_status == 200 and not metadata_skipped:
            if openrouter_key_status in (401, 403):
                result = KeyTestResponse(
                    provider=self.provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="auth_error",
                    model=model or None,
                    model_available=None,
                    message=f"Key was rejected by {self.provider_id}. {COPY_HINT}",
                )
            elif openrouter_key_status != 200:
                # Transient, rate-limited, malformed and unexpected
                # responses are retryable rather than evidence that the
                # credential is invalid.
                result = KeyTestResponse(
                    provider=self.provider_id,
                    valid=False,
                    rate_limited=openrouter_key_status == 429,
                    error_code=(
                        "rate_limited"
                        if openrouter_key_status == 429
                        else "unreachable"
                    ),
                    model=model or None,
                    model_available=None,
                    message=(
                        "OpenRouter key verification was rate-limited; "
                        "try again shortly."
                        if openrouter_key_status == 429
                        else "Couldn't verify the OpenRouter key right now; try again."
                    ),
                )
            else:
                result.verification = self.deps.build_key_metadata_verification(
                    self.provider_id,
                    spec,
                    listed,
                    model_metadata,
                    quota_headers,
                    openrouter_key_info,
                )
        elif list_status == 200:
            # Metadata was deliberately skipped; the list result stands
            # without key metadata.
            result.verification = self.deps.build_key_metadata_verification(
                self.provider_id,
                spec,
                listed,
                model_metadata,
                quota_headers,
                openrouter_key_info,
            )
        return self._note_if_disabled(spec, result)
