"""Assembly — key verification response schemas (issue #39 phase 3).

Moved verbatim from ``src/api/keys.py`` so the provider adapters can build
responses without importing the API layer (no circular import). ``keys.py``
re-exports everything, so ``from src.api.keys import KeyTestResponse`` and
friends keep working.
"""

from pydantic import BaseModel

#: Plain-language hint shared by the API layer and the adapters.
COPY_HINT = "Check the key was copied without spaces."


class VerifiedModelMetadata(BaseModel):
    id: str
    available: bool | None
    context_tokens: int | None = None
    output_tokens: int | None = None


class ObservedQuota(BaseModel):
    field: str
    value: int
    unit: str
    scope: str
    source: str


class KeyMetadataVerification(BaseModel):
    checked_at: str
    provider_enabled: bool
    model_catalog_checked: bool
    models: list[VerifiedModelMetadata]
    observed_quotas: list[ObservedQuota]
    unverified_fields: list[str]
    quota_metadata_ready: bool
    quota_metadata_issue: str | None = None
    note: str


class KeyTestResponse(BaseModel):
    provider: str
    valid: bool
    rate_limited: bool
    error_code: str | None = None
    model: str | None = None
    #: Plain-language reason for the UI (never contains key material).
    message: str | None = None
    #: Key validity vs model availability are reported separately: valid
    #: answers "does the provider accept this key", model_available answers
    #: "can this key use the configured model".
    model_available: bool | None = None
    #: Model ids the key can use (set when the configured model is
    #: unavailable but the key is valid).
    available_models: list[str] | None = None
    verification: KeyMetadataVerification | None = None
