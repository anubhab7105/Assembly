"""Hugging Face verification adapter (per-model auth probes)."""

from collections.abc import Awaitable, Callable

from .base import AdapterProviderSpec, ProviderAdapter
from .schemas import KeyTestResponse


class HuggingFaceAdapter(ProviderAdapter):
    """Per-model auth probes (no list endpoint); limits are dashboard-only.

    ``authorize`` is honoured between probes so a stored credential that
    was replaced or removed while an earlier probe was outstanding is
    never sent again.
    """

    async def verify(
        self,
        key: str,
        spec: AdapterProviderSpec,
        *,
        authorize: Callable[[], Awaitable[bool]] | None = None,
    ) -> KeyTestResponse:
        model = spec.models[0].id if spec.models else ""
        result = await self.deps.test_huggingface(self.provider_id, model, key)
        if result.valid:
            model_availability: dict[str, bool | None] = {model: result.model_available}
            authorization_lapsed = False
            for configured in spec.models[1:]:
                if authorize is not None and not await authorize():
                    # Stop probing: the stored credential may have changed
                    # while the previous probe was outstanding.
                    authorization_lapsed = True
                    break
                probe = await self.deps.test_huggingface(
                    self.provider_id, configured.id, key
                )
                model_availability[configured.id] = (
                    probe.model_available
                    if probe.valid or probe.error_code == "model_not_found"
                    else None
                )
            if authorization_lapsed:
                lapse_result = KeyTestResponse(
                    provider=self.provider_id,
                    valid=result.valid,
                    rate_limited=False,
                    error_code=result.error_code,
                    model=model or None,
                    model_available=result.model_available,
                    message=(
                        "Stored key changed during verification; remaining "
                        "model checks were skipped."
                    ),
                )
                if not spec.enabled and lapse_result.valid:
                    # Narrow handling (maintainer review): compose the
                    # disabled note here rather than changing the shared
                    # ``_note_if_disabled`` contract, so both facts — the
                    # reauthorization stop AND the disabled-provider
                    # warning — reach the caller.
                    lapse_result.message = (
                        f"{lapse_result.message} {self._disabled_note()}"
                    )
                return lapse_result
            available_models = [
                model_id
                for model_id, available in model_availability.items()
                if available is True
            ]
            result.available_models = available_models
            result.verification = self.deps.build_key_metadata_verification(
                self.provider_id,
                spec,
                available_models,
                {},
                {},
                {},
                model_availability=model_availability,
            )
        return self._note_if_disabled(spec, result)
