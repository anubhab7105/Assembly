"""Assembly — provider verification capabilities (issue #39 scope C).

Declares, per provider, which verification steps Assembly can actually
perform today: key validation, model discovery, and where account quota
evidence can come from. Capabilities are *reported*, never simulated:
an unsupported step stays explicitly unsupported, and a value Assembly
cannot observe programmatically stays "manual confirmation required"
instead of being guessed.

This registry is the seam that later phases plug provider adapters
into; `src/api/keys.py` already implements the underlying probes
(model-list, OpenRouter key info, Groq headers), so the declarations
below must stay consistent with that code.
"""

from enum import Enum

from pydantic import BaseModel, Field


class QuotaEvidenceType(str, Enum):
    """Where account-specific quota evidence comes from for a provider."""

    #: No automated evidence exists; the dashboard must be checked manually.
    none = "none"
    #: A documented per-key/account API endpoint (e.g. OpenRouter /api/v1/key).
    account_api = "account_api"
    #: Response headers with provider-documented meanings (e.g. Groq limits).
    response_headers = "response_headers"
    #: Only visible in the provider's dashboard/console by a human.
    dashboard_manual = "dashboard_manual"


class ProviderVerificationCapabilities(BaseModel):
    """What Assembly can verify for one provider without fabricating data."""

    provider_id: str
    key_validation: bool
    model_discovery: bool
    quota_evidence: QuotaEvidenceType
    #: Quota fields an automated check can legitimately observe for this
    #: provider (subset of rpm/rpd/tpm). Anything else stays unknown.
    observable_quota_fields: list[str] = Field(default_factory=list)
    #: What a human must confirm manually, shown in the setup/readiness UI.
    manual_confirmation: str | None = None


_MANUAL_DASHBOARD = (
    "Free-tier RPM/RPD/TPM for this provider are only visible in its "
    "dashboard/console; check them there before relying on capacity."
)

#: Declared capabilities for the providers currently configured in
#: models.yaml. Kept in sync with the probes in src/api/keys.py:
#: - groq: list call + the two Groq-documented rate-limit headers.
#: - openrouter: list call + /api/v1/key per-key free-model daily limit.
#: - gemini: models-list auth check; limits are dashboard-only today.
#: - cerebras/mistral/nvidia: openai-compatible list for auth/discovery,
#:   but their headers are not documented quota evidence.
#: - huggingface: per-model probe (no list endpoint); dashboard limits.
_CAPABILITIES: dict[str, ProviderVerificationCapabilities] = {
    "groq": ProviderVerificationCapabilities(
        provider_id="groq",
        key_validation=True,
        model_discovery=True,
        quota_evidence=QuotaEvidenceType.response_headers,
        observable_quota_fields=["rpd", "tpm"],
        manual_confirmation=(
            "Groq documents x-ratelimit-limit-requests (RPD) and "
            "x-ratelimit-limit-tokens (TPM) on list responses; RPM still "
            "needs the Groq console limits page."
        ),
    ),
    "gemini": ProviderVerificationCapabilities(
        provider_id="gemini",
        key_validation=True,
        model_discovery=True,
        quota_evidence=QuotaEvidenceType.dashboard_manual,
        observable_quota_fields=[],
        manual_confirmation=(
            "AI Studio shows per-key rate limits only in its usage "
            "dashboard; record observed values there "
            "(see docs/hosted-rehearsal.md)."
        ),
    ),
    "openrouter": ProviderVerificationCapabilities(
        provider_id="openrouter",
        key_validation=True,
        model_discovery=True,
        quota_evidence=QuotaEvidenceType.account_api,
        # Deliberately empty: /api/v1/key reports a per-key free-model
        # daily *allowance*, which is not the account/catalog RPD quota.
        # Reporting it as rpd would conflate key-scope with account-scope
        # limits, so RPM/RPD/TPM all stay unknown until confirmed in the
        # OpenRouter dashboard.
        observable_quota_fields=[],
        manual_confirmation=(
            "OpenRouter /api/v1/key reports a per-key free-model daily "
            "request allowance (key scope, not the account RPD quota); "
            "account RPM/RPD/TPM are not exposed per key and stay unknown."
        ),
    ),
    "cerebras": ProviderVerificationCapabilities(
        provider_id="cerebras",
        key_validation=True,
        model_discovery=True,
        quota_evidence=QuotaEvidenceType.dashboard_manual,
        observable_quota_fields=[],
        manual_confirmation=_MANUAL_DASHBOARD,
    ),
    "mistral": ProviderVerificationCapabilities(
        provider_id="mistral",
        key_validation=True,
        model_discovery=True,
        quota_evidence=QuotaEvidenceType.dashboard_manual,
        observable_quota_fields=[],
        manual_confirmation=_MANUAL_DASHBOARD,
    ),
    "nvidia": ProviderVerificationCapabilities(
        provider_id="nvidia",
        key_validation=True,
        model_discovery=True,
        quota_evidence=QuotaEvidenceType.dashboard_manual,
        observable_quota_fields=[],
        manual_confirmation=_MANUAL_DASHBOARD,
    ),
    "huggingface": ProviderVerificationCapabilities(
        provider_id="huggingface",
        key_validation=True,
        model_discovery=False,
        quota_evidence=QuotaEvidenceType.dashboard_manual,
        observable_quota_fields=[],
        manual_confirmation=(
            "HuggingFace has no list endpoint; models are probed one at a "
            "time. Free-tier rate limits are only in the HF settings page."
        ),
    ),
}

#: Quota fields any automated check may legitimately report.
ALLOWED_QUOTA_FIELDS = frozenset({"rpm", "rpd", "tpm"})


def provider_capabilities(
    provider_id: str,
) -> ProviderVerificationCapabilities:
    """Declared capabilities for a provider, conservatively defaulted.

    Unknown providers get a fully manual profile rather than assumptions:
    no key validation, no discovery, no observable quota fields. Adding a
    provider to models.yaml without registering capabilities therefore
    degrades gracefully instead of overstating what Assembly can verify.
    """
    declared = _CAPABILITIES.get(provider_id)
    if declared is not None:
        return declared
    return ProviderVerificationCapabilities(
        provider_id=provider_id,
        key_validation=False,
        model_discovery=False,
        quota_evidence=QuotaEvidenceType.none,
        observable_quota_fields=[],
        manual_confirmation=(
            f"No automated verification adapter exists for {provider_id!r} "
            "yet; its quota metadata must be confirmed manually in the "
            "provider dashboard before it can contribute capacity."
        ),
    )
