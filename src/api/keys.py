"""Assembly — key management API (BYOK, no accounts).

- POST /api/keys/test: one auth-only models-list call; reports key
  validity without ever echoing the key. Only an authentication
  failure reports "invalid"; quota, model-availability, and
  transport problems each report their own state.
- POST /api/keys (desktop): store a key and automatically verify it in
  the same request — no separate Test press. The key is persisted
  before verification so a failed check never loses it.
- POST /api/keys/{provider}/verify (desktop): manually re-verify one
  stored key (retry after a transient failure).
- POST /api/keys/verify-all (desktop): re-verify every stored key with
  bounded concurrency and per-key timeouts; catalog providers without a
  stored key are reported as skipped.
- GET /api/providers/status: available providers, model families, and a
  rough capacity estimate for the current APP_MODE key set.
"""

import asyncio
import hashlib
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, SecretStr

from src.core.config import settings
from src.core.keystore import (
    CatalogUnavailableError,
    KeyringAccessError,
    clean_key,
    get_keystore,
)
from src.core.logging_config import logger
from src.core.rate_limit import check_rate_limit, client_ip
from src.providers.config import (
    ModelsConfig,
    load_models_config,
    provider_limits_issue,
)
from src.providers.router import DiversityGateResponse


router = APIRouter(prefix="/api", tags=["keys"])

#: Auth-only list endpoints (no generation, no quota-lease side effects).
_GEMINI_LIST_URL = "https://generativelanguage.googleapis.com/v1beta/models"
_HF_MODEL_URL = "https://huggingface.co/api/models/{model}"

#: List probe budget: auth answers fast; anything slower is reported as
#: unreachable instead of hanging the setup UI (the old generation probe
#: took 45-120 s and timed out the page).
_LIST_TIMEOUT_SECONDS = 15.0

_COPY_HINT = "Check the key was copied without spaces."


class KeySaveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: str
    key: SecretStr


class KeyMaskedResponse(BaseModel):
    provider: str
    masked_key: str


class KeyTestRequest(BaseModel):
    """A key to probe. SecretStr: never serialized, never logged."""

    model_config = ConfigDict(extra="forbid")

    provider: str
    key: SecretStr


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
    #: answers "does Google accept this key", model_available answers
    #: "can this key use the configured model".
    model_available: bool | None = None
    #: Model ids the key can use (set when the configured model is
    #: unavailable but the key is valid).
    available_models: list[str] | None = None
    verification: KeyMetadataVerification | None = None


class KeySaveResponse(BaseModel):
    """Result of saving (and automatically verifying) a desktop key.

    ``verification`` is None only when the automatic check could not run
    (catalog unavailable or an unexpected internal error). The key stays
    stored either way and can be re-checked with
    POST /api/keys/{provider}/verify.
    """

    provider: str
    masked_key: str
    verification: KeyTestResponse | None = None


class VerifyAllResponse(BaseModel):
    """Result of re-verifying every stored desktop key.

    ``skipped`` lists catalog providers that have no stored key, so the
    caller can tell "checked and failed" apart from "nothing to check".
    """

    results: list[KeyTestResponse]
    skipped: list[str]


class ProviderStatus(BaseModel):
    id: str
    available: bool
    models: list[str]
    families: list[str]
    rpm_remaining: int | None = None
    rpd_remaining: int | None = None
    cooldown_seconds: float = 0.0
    estimated_calls_3min: int | None = None


class ProvidersStatusResponse(BaseModel):
    mode: str
    providers: list[ProviderStatus]
    families: list[str]
    capacity_3min_estimate: int | None = None
    diversity: DiversityGateResponse = DiversityGateResponse()


async def verify_provider_key(
    provider_id: str,
    raw_key: str | SecretStr,
    *,
    catalog=None,
    authorize: Callable[[], Awaitable[bool]] | None = None,
) -> KeyTestResponse:
    """Verify this exact key against the provider model catalogue.

    Performs only provider-authenticated model-list/metadata checks. It never
    generates content, stores the key, or logs/returns key material.

    ``authorize`` is an optional re-authorization hook for stored-key flows:
    multi-step providers (OpenRouter's metadata call, Hugging Face's per-model
    probes) call it before every outbound step after the first, so a
    credential that was replaced or removed locally while an earlier request
    was outstanding is never sent again (PR #207 review: per-step authority).
    """
    key = clean_key(raw_key)
    if not key:
        return KeyTestResponse(
            provider=provider_id,
            valid=False,
            rate_limited=False,
            error_code="auth_error",
            message=f"No key entered. {_COPY_HINT}",
        )
    try:
        catalog = catalog or load_models_config()
    except (FileNotFoundError, ValueError, TypeError):
        return KeyTestResponse(
            provider=provider_id,
            valid=False,
            rate_limited=False,
            error_code="error",
            message="Server catalog is unavailable; try again.",
        )
    spec = catalog.providers.get(provider_id)
    if spec is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Unknown provider: {provider_id}",
        )
    model = spec.models[0].id if spec.models else ""
    label = "Google" if spec.base == "google-genai" else provider_id
    model_metadata: dict[str, dict[str, int]] = {}
    quota_headers: dict[str, str] = {}
    openrouter_key_info: dict[str, int] = {}
    openrouter_key_status: int | None = 200
    # Distinct from the helper's transport-failure ``None`` status: this
    # marks "the metadata step was deliberately skipped" only (PR #207
    # review: per-step authority).
    openrouter_metadata_skipped = False
    if spec.base == "google-genai":
        list_status, listed, invalid_key_signal, model_metadata = await _list_gemini(
            key
        )
    elif spec.base == "openai-compatible":
        (
            list_status,
            listed,
            invalid_key_signal,
            model_metadata,
            quota_headers,
        ) = await _list_openai(spec.url or "", key, dict(spec.headers))
        if provider_id == "openrouter" and list_status == 200:
            if authorize is not None and not await authorize():
                # The credential may have been replaced/removed locally while
                # the list call was outstanding: never send it on the
                # follow-up metadata request. The list result stands without
                # key metadata.
                openrouter_metadata_skipped = True
            else:
                openrouter_key_status, openrouter_key_info = await _openrouter_key_info(
                    key
                )
    elif spec.base == "huggingface":
        result = await _test_huggingface(provider_id, model, key)
        if result.valid:
            model_availability: dict[str, bool | None] = {model: result.model_available}
            authorization_lapsed = False
            for configured in spec.models[1:]:
                if authorize is not None and not await authorize():
                    # Stop probing: the stored credential may have changed
                    # while the previous probe was outstanding.
                    authorization_lapsed = True
                    break
                probe = await _test_huggingface(provider_id, configured.id, key)
                model_availability[configured.id] = (
                    probe.model_available
                    if probe.valid or probe.error_code == "model_not_found"
                    else None
                )
            if authorization_lapsed:
                return KeyTestResponse(
                    provider=provider_id,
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
            available_models = [
                model_id
                for model_id, available in model_availability.items()
                if available is True
            ]
            result.available_models = available_models
            result.verification = _build_key_metadata_verification(
                provider_id,
                spec,
                available_models,
                {},
                {},
                {},
                model_availability=model_availability,
            )
        if not spec.enabled and result.valid:
            result.message = (
                f"Key verified; {provider_id} is still disabled in models.yaml "
                "and will not be used for runs."
            )
        return result
    else:  # Unreachable: config validation restricts base to known backends.
        return KeyTestResponse(
            provider=provider_id,
            valid=False,
            rate_limited=False,
            error_code="error",
            message="Server catalog is unavailable; try again.",
        )

    result = _classify_list_result(
        provider_id, label, model, list_status, listed, invalid_key_signal
    )
    if (
        provider_id == "openrouter"
        and list_status == 200
        and not openrouter_metadata_skipped
    ):
        if openrouter_key_status in (401, 403):
            result = KeyTestResponse(
                provider=provider_id,
                valid=False,
                rate_limited=False,
                error_code="auth_error",
                model=model or None,
                model_available=None,
                message=f"Key was rejected by {provider_id}. {_COPY_HINT}",
            )
        elif openrouter_key_status != 200:
            # Transient, rate-limited, malformed and unexpected responses are
            # retryable rather than evidence that the credential is invalid.
            result = KeyTestResponse(
                provider=provider_id,
                valid=False,
                rate_limited=openrouter_key_status == 429,
                error_code=(
                    "rate_limited" if openrouter_key_status == 429 else "unreachable"
                ),
                model=model or None,
                model_available=None,
                message=(
                    "OpenRouter key verification was rate-limited; try again shortly."
                    if openrouter_key_status == 429
                    else "Couldn't verify the OpenRouter key right now; try again."
                ),
            )
        else:
            result.verification = _build_key_metadata_verification(
                provider_id,
                spec,
                listed,
                model_metadata,
                quota_headers,
                openrouter_key_info,
            )
    elif list_status == 200:
        result.verification = _build_key_metadata_verification(
            provider_id,
            spec,
            listed,
            model_metadata,
            quota_headers,
            openrouter_key_info,
        )
    if not spec.enabled and result.valid:
        result.message = (
            f"Key verified; {provider_id} is still disabled in models.yaml "
            "and will not be used for runs."
        )
    return result


@router.post("/keys/test", response_model=KeyTestResponse)
async def test_key(req: KeyTestRequest, request: Request) -> KeyTestResponse:
    """Validate one key with an auth-only model-list call; echo nothing."""
    ip = client_ip(request)
    await check_rate_limit(
        f"ip:{ip}", "test_keys", settings.rate_limit_key_test_per_min_per_ip, 60
    )
    return await verify_provider_key(req.provider, req.key)


async def _list_gemini(
    key: str,
) -> tuple[int | None, list[str], bool, dict[str, dict[str, int]]]:
    """List Gemini models and retain documented per-model token limits.

    API-key authentication stays in the header. This is a read-only catalogue
    request: it does not consume generation quota or verify project rate limits.
    """
    try:
        async with httpx.AsyncClient(timeout=_LIST_TIMEOUT_SECONDS) as client:
            response = await client.get(
                _GEMINI_LIST_URL,
                headers={"x-goog-api-key": key, "Content-Type": "application/json"},
            )
    except Exception:  # noqa: BLE001 — any transport failure reads as unreachable
        return None, [], False, {}
    if response.status_code != 200:
        invalid_key_signal = (
            _provider_invalid_key_signal(response)
            if response.status_code == 400
            else False
        )
        return response.status_code, [], invalid_key_signal, {}
    try:
        data = response.json()
    except ValueError:
        return response.status_code, [], False, {}
    models = data.get("models", []) if isinstance(data, dict) else []
    ids: list[str] = []
    metadata: dict[str, dict[str, int]] = {}
    for item in models:
        if not isinstance(item, dict) or not item.get("name"):
            continue
        model_id = str(item["name"]).removeprefix("models/")
        ids.append(model_id)
        limits: dict[str, int] = {}
        for source, target in (
            ("inputTokenLimit", "context_tokens"),
            ("outputTokenLimit", "output_tokens"),
        ):
            value = _positive_int(item.get(source))
            if value is not None:
                limits[target] = value
        if limits:
            metadata[model_id] = limits
    return response.status_code, sorted(ids), False, metadata


def _provider_invalid_key_signal(response: httpx.Response) -> bool:
    """Extract an invalid-key marker without retaining provider diagnostics."""
    try:
        payload = response.json()
    except ValueError:
        return False
    error = payload.get("error") if isinstance(payload, dict) else None
    if not isinstance(error, dict):
        return False

    # Google uses API_KEY_INVALID in ErrorInfo details[].reason; some
    # OpenAI-compatible APIs use invalid_api_key in top-level code fields.
    # Google may put API_KEY_INVALID in details[].reason. Avoid retaining or
    # scanning free-form provider messages and discard the payload.
    candidates = [error.get(field) for field in ("code", "status")]
    details = error.get("details")
    if isinstance(details, list):
        candidates.extend(
            detail.get("reason") for detail in details if isinstance(detail, dict)
        )

    for value in candidates:
        if not isinstance(value, str):
            continue
        normalized = value.lower().replace("-", "_").replace(" ", "_")
        if "api_key_invalid" in normalized or "invalid_api_key" in normalized:
            return True
    return False


def _is_safe_catalog_url(base_url: str) -> bool:
    """True only for HTTPS transport, or loopback HTTP for local setups.

    A catalog entry whose URL would send the user's Bearer key over
    remote cleartext must never be probed: the check reads as
    unreachable instead of leaking the credential on the wire.
    """
    try:
        parsed = urlparse(base_url)
    except ValueError:
        return False
    if parsed.scheme == "https":
        return True
    return parsed.scheme == "http" and (parsed.hostname or "") in {
        "127.0.0.1",
        "::1",
        "localhost",
    }


async def _list_openai(
    base_url: str, key: str, extra_headers: dict[str, str]
) -> tuple[int | None, list[str], bool, dict[str, dict[str, int]], dict[str, str]]:
    """GET {base}/models once; retain only safe, allowlisted metadata."""
    if not _is_safe_catalog_url(base_url):
        # Refuse before any transport: a misconfigured cleartext catalog
        # URL must never receive the Authorization header. The host is
        # only for the log line, so a URL too malformed to parse again
        # (the guard already rejected it) logs a fixed placeholder — a
        # broken catalog entry reports unreachable, never a 500.
        try:
            host = urlparse(base_url).hostname or "unknown-host"
        except ValueError:
            host = "malformed-catalog-url"
        logger.error(
            f"Refusing key check over insecure transport to {host!r}: "
            "catalog base url must be HTTPS or loopback HTTP"
        )
        return None, [], False, {}, {}
    try:
        async with httpx.AsyncClient(timeout=_LIST_TIMEOUT_SECONDS) as client:
            response = await client.get(
                base_url.rstrip("/") + "/models",
                headers={"Authorization": f"Bearer {key}", **extra_headers},
            )
    except Exception:  # noqa: BLE001 — any transport failure reads as unreachable
        return None, [], False, {}, {}
    if response.status_code != 200:
        invalid_key_signal = (
            _provider_invalid_key_signal(response)
            if response.status_code == 400
            else False
        )
        return response.status_code, [], invalid_key_signal, {}, {}
    try:
        data = response.json()
    except ValueError:
        return response.status_code, [], False, {}, {}
    items = data.get("data", []) if isinstance(data, dict) else []
    ids: list[str] = []
    metadata: dict[str, dict[str, int]] = {}
    for item in items:
        if not isinstance(item, dict) or not item.get("id"):
            continue
        model_id = str(item["id"])
        ids.append(model_id)
        # OpenAI-compatible model APIs may publish a context_window. Do not
        # infer it from max output tokens or other similarly named fields.
        context_tokens = _positive_int(item.get("context_window"))
        if context_tokens is not None:
            metadata[model_id] = {"context_tokens": context_tokens}
    # Keep only the two Groq headers whose meanings are documented by Groq.
    # In particular x-ratelimit-limit-requests is RPD, not RPM.
    allowed_headers = {
        "x-ratelimit-limit-requests",
        "x-ratelimit-limit-tokens",
    }
    safe_headers = {
        name.lower(): value
        for name, value in response.headers.items()
        if name.lower() in allowed_headers and _positive_int(value) is not None
    }
    return response.status_code, sorted(ids), False, metadata, safe_headers


async def _openrouter_key_info(key: str) -> tuple[int | None, dict[str, int]]:
    """Verify an OpenRouter key and read its per-key free-model allowance.

    Preserve the response status so an auth rejection is distinguishable from
    transient outages. Non-auth failures block routing until a retry succeeds,
    but do not mark the user's credential invalid.
    """
    try:
        async with httpx.AsyncClient(timeout=_LIST_TIMEOUT_SECONDS) as client:
            response = await client.get(
                "https://openrouter.ai/api/v1/key",
                headers={"Authorization": f"Bearer {key}"},
            )
    except (httpx.TimeoutException, httpx.NetworkError, httpx.HTTPError):
        return None, {}

    if response.status_code != 200:
        return response.status_code, {}
    try:
        payload = response.json()
    except ValueError:
        return None, {}

    data = payload.get("data", {}) if isinstance(payload, dict) else {}
    if not isinstance(data, dict):
        return None, {}
    free_limits = data.get("free_model_daily_requests", {})
    limit = (
        _positive_int(free_limits.get("limit"))
        if isinstance(free_limits, dict)
        else None
    )
    return response.status_code, (
        {"free_model_requests_per_day": limit} if limit is not None else {}
    )


def _positive_int(value: object) -> int | None:
    """Parse an actual positive integer (or digit-only header) without coercion."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, str) and value.strip().isascii() and value.strip().isdecimal():
        try:
            parsed = int(value.strip())
        except ValueError:
            return None
        return parsed if parsed > 0 else None
    return None


def _build_key_metadata_verification(
    provider_id: str,
    spec: object,
    listed: list[str] | None,
    model_metadata: dict[str, dict[str, int]],
    quota_headers: dict[str, str],
    openrouter_key_info: dict[str, int],
    *,
    model_availability: dict[str, bool | None] | None = None,
) -> KeyMetadataVerification:
    """Create a redacted, per-key observation; never modify models.yaml."""
    from src.providers.config import ProviderSpec

    if not isinstance(spec, ProviderSpec):
        raise TypeError("spec must be a ProviderSpec")
    listed_set = set(listed or [])
    models = [
        VerifiedModelMetadata(
            id=model.id,
            available=(
                model_availability.get(model.id)
                if model_availability is not None
                else ((model.id in listed_set) if listed is not None else None)
            ),
            context_tokens=model_metadata.get(model.id, {}).get("context_tokens"),
            output_tokens=model_metadata.get(model.id, {}).get("output_tokens"),
        )
        for model in spec.models
    ]
    observations: list[ObservedQuota] = []
    if provider_id == "groq":
        documented = (
            ("x-ratelimit-limit-requests", "rpd", "requests/day"),
            ("x-ratelimit-limit-tokens", "tpm", "tokens/minute"),
        )
        for header, field, unit in documented:
            value = _positive_int(quota_headers.get(header))
            if value is not None:
                observations.append(
                    ObservedQuota(
                        field=field,
                        value=value,
                        unit=unit,
                        scope="organization",
                        source=f"Groq response header: {header}",
                    )
                )
    if provider_id == "openrouter":
        value = _positive_int(openrouter_key_info.get("free_model_requests_per_day"))
        if value is not None:
            observations.append(
                ObservedQuota(
                    field="free_model_requests_per_day",
                    value=value,
                    unit="requests/day",
                    scope="account (free-model policy)",
                    source="OpenRouter GET /api/v1/key data.free_model_daily_requests.limit",
                )
            )

    observed_fields = {item.field for item in observations}
    context_verified = (
        bool(models)
        and all(model.context_tokens is not None for model in models if model.available)
        and all(model.available for model in models)
    )
    unverified_fields: list[str] = []
    if provider_id == "gemini":
        unverified_fields.extend(["rpm", "rpd", "tpm"])
    elif provider_id == "groq":
        if "rpd" not in observed_fields:
            unverified_fields.append("rpd")
        if "tpm" not in observed_fields:
            unverified_fields.append("tpm")
        unverified_fields.append("rpm")
    elif provider_id == "openrouter":
        unverified_fields.extend(["rpm", "rpd", "tpm"])
    else:
        unverified_fields.extend(["rpm", "rpd", "tpm"])
    if not context_verified:
        unverified_fields.append("context_tokens")

    limits_issue = (
        provider_limits_issue(provider_id, spec)
        if spec.enabled
        else "Provider is disabled in models.yaml; a valid key does not enable routing."
    )
    return KeyMetadataVerification(
        checked_at=datetime.now(UTC).isoformat(),
        provider_enabled=spec.enabled,
        model_catalog_checked=True,
        models=models,
        observed_quotas=observations,
        unverified_fields=unverified_fields,
        quota_metadata_ready=spec.enabled and limits_issue is None,
        quota_metadata_issue=limits_issue,
        note=(
            "These are observations for this API key/account only. They do not "
            "change shared models.yaml values or refresh quota_last_verified. "
            "Review the provider dashboard before making a shared configuration change."
        ),
    )


async def _test_huggingface(provider: str, model: str, key: str) -> KeyTestResponse:
    """HuggingFace has no key-scoped list endpoint: probe model existence."""
    try:
        async with httpx.AsyncClient(timeout=_LIST_TIMEOUT_SECONDS) as client:
            response = await client.get(
                _HF_MODEL_URL.format(model=model),
                headers={"Authorization": f"Bearer {key}"},
            )
    except Exception:  # noqa: BLE001 — any transport failure reads as unreachable
        return KeyTestResponse(
            provider=provider,
            valid=False,
            rate_limited=False,
            error_code="unreachable",
            model=model or None,
            model_available=None,
            message="Couldn't reach Hugging Face; try again.",
        )
    if response.status_code == 200:
        return KeyTestResponse(
            provider=provider,
            valid=True,
            rate_limited=False,
            error_code=None,
            model=model or None,
            model_available=True,
            message=f"Key verified for {provider}.",
        )
    if response.status_code in (401, 403):
        return KeyTestResponse(
            provider=provider,
            valid=False,
            rate_limited=False,
            error_code="auth_error",
            model=model or None,
            model_available=None,
            message=f"Key was rejected by {provider}. {_COPY_HINT}",
        )
    if response.status_code == 429:
        return KeyTestResponse(
            provider=provider,
            valid=False,
            rate_limited=True,
            error_code="rate_limited",
            model=model or None,
            model_available=None,
            message="Key is valid; quota or rate limit reached right now. Try again in a minute.",
        )
    if response.status_code == 404:
        return KeyTestResponse(
            provider=provider,
            valid=True,
            rate_limited=False,
            error_code="model_not_found",
            model=model or None,
            model_available=False,
            available_models=[],
            message=f"Key is valid; model {model} is not available to this key.",
        )
    return KeyTestResponse(
        provider=provider,
        valid=False,
        rate_limited=False,
        error_code="unreachable",
        model=model or None,
        model_available=None,
        message=f"Couldn't reach {provider}; try again.",
    )


def _classify_list_result(
    provider: str,
    label: str,
    model: str,
    list_status: int | None,
    listed: list[str],
    invalid_key_signal: bool = False,
) -> KeyTestResponse:
    """Classify using status plus a redacted provider invalid-key signal."""
    if list_status is None:
        return KeyTestResponse(
            provider=provider,
            valid=False,
            rate_limited=False,
            error_code="unreachable",
            model=model or None,
            model_available=None,
            message=f"Couldn't reach {label}; try again.",
        )
    if list_status == 200:
        if model and model not in listed:
            return KeyTestResponse(
                provider=provider,
                valid=True,
                rate_limited=False,
                error_code="model_not_found",
                model=model,
                model_available=False,
                available_models=listed,
                message=f"Key is valid; model {model} is not available to this key.",
            )
        return KeyTestResponse(
            provider=provider,
            valid=True,
            rate_limited=False,
            error_code=None,
            model=model or None,
            model_available=True if model else None,
            message=f"Key verified for {provider}.",
        )
    if list_status in (401, 403) or (list_status == 400 and invalid_key_signal):
        return KeyTestResponse(
            provider=provider,
            valid=False,
            rate_limited=False,
            error_code="auth_error",
            model=model or None,
            model_available=None,
            message=f"Key was rejected by {label}. {_COPY_HINT}",
        )
    if list_status == 429:
        return KeyTestResponse(
            provider=provider,
            valid=False,
            rate_limited=True,
            error_code="rate_limited",
            model=model or None,
            model_available=None,
            message="Key is valid; quota or rate limit reached right now. Try again in a minute.",
        )
    if list_status == 404:
        return KeyTestResponse(
            provider=provider,
            valid=True,
            rate_limited=False,
            error_code="model_not_found",
            model=model or None,
            model_available=False,
            available_models=listed,
            message=f"Key is valid; model {model} is not available to this key.",
        )
    if list_status == 400:
        return KeyTestResponse(
            provider=provider,
            valid=False,
            rate_limited=False,
            error_code="bad_response",
            model=model or None,
            model_available=None,
            message=f"{label} refused the request; try again.",
        )
    return KeyTestResponse(
        provider=provider,
        valid=False,
        rate_limited=False,
        error_code="unreachable",
        model=model or None,
        model_available=None,
        message=f"Couldn't reach {label}; try again.",
    )


def _diversity_for_keys(held: object) -> DiversityGateResponse:
    """Family gate for this mode's key set. Fail-open to BLOCKED."""
    try:
        from src.core.keystore import reveal
        from src.providers.router import ModelRouter

        raw = held if isinstance(held, dict) else {}
        revealed = {p: reveal(k) for p, k in raw.items() if reveal(k)}
        gate = ModelRouter(keys=revealed).diversity_gate()
        return DiversityGateResponse(**gate.to_dict())  # type: ignore[arg-type]
    except Exception:  # noqa: BLE001 — status must answer, never 500
        return DiversityGateResponse()


@router.get("/providers/status", response_model=ProvidersStatusResponse)
async def providers_status() -> ProvidersStatusResponse:
    """Available providers, families, and rough capacity for this mode's keys."""
    from src.core.keystore import reveal
    from src.providers.quota import fingerprint_key, get_limiter

    store = get_keystore()
    held = store.get_keys()
    catalog = load_models_config()
    limiter = get_limiter()

    entries: list[ProviderStatus] = []
    families: set[str] = set()
    capacity: int | None = None
    for provider_id, spec in catalog.providers.items():
        available = (
            spec.enabled
            and provider_id in held
            and provider_limits_issue(provider_id, spec) is None
        )
        provider_families = sorted({model.family for model in spec.models})
        entry = ProviderStatus(
            id=provider_id,
            available=available,
            models=[model.id for model in spec.models],
            families=provider_families,
        )
        entries.append(entry)
        if available:
            families.update(provider_families)
            fingerprint = fingerprint_key(reveal(held[provider_id]))
            rpm_left: list[int] = []
            rpd_left: list[int] = []
            worst_cooldown = 0.0
            for model in spec.models:
                remaining = limiter.remaining(provider_id, fingerprint, model.id)
                if remaining["rpm_remaining"] is not None:
                    rpm_left.append(remaining["rpm_remaining"])
                if remaining["rpd_remaining"] is not None:
                    rpd_left.append(remaining["rpd_remaining"])
                worst_cooldown = max(
                    worst_cooldown, float(remaining["cooldown_seconds"] or 0.0)
                )
            entry.rpm_remaining = min(rpm_left) if rpm_left else None
            entry.rpd_remaining = min(rpd_left) if rpd_left else None
            entry.cooldown_seconds = worst_cooldown
            known = [
                value
                for value in (entry.rpm_remaining, entry.rpd_remaining)
                if value is not None
            ]
            if known:
                entry.estimated_calls_3min = min(known)
                capacity = (capacity or 0) + entry.estimated_calls_3min

    return ProvidersStatusResponse(
        mode=settings.app_mode,
        providers=entries,
        families=sorted(families),
        capacity_3min_estimate=capacity,
        diversity=_diversity_for_keys(held),
    )


@router.post("/keys", response_model=KeySaveResponse)
async def save_key(req: KeySaveRequest, request: Request) -> KeySaveResponse:
    """Store a desktop key and automatically verify it — no separate Test.

    Issue #39 scope B.2: key insertion/update triggers verification. The
    key is persisted *before* any check so a failed or unreachable
    verification can never lose the credential; the result rides along
    in the response. Unknown providers — and an unreadable catalog —
    are rejected before any side effect. The save consumes the same
    per-IP test budget as POST /api/keys/test because it performs the
    same auth-only probe.
    """
    if settings.app_mode != "desktop":
        raise HTTPException(
            status_code=400, detail="Key saving is only supported in desktop mode"
        )
    ip = client_ip(request)
    await check_rate_limit(
        f"ip:{ip}", "test_keys", settings.rate_limit_key_test_per_min_per_ip, 60
    )
    # An unreadable catalog must not weaken the reject-before-side-effects
    # guarantee: without it an unknown provider could be stored unverified.
    catalog = _load_catalog_or_retryable_error()
    if req.provider not in catalog.providers:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Unknown provider: {req.provider}",
        )
    store = get_keystore()
    key = clean_key(req.key)
    if not key:
        # Empty key is the legacy clear form: apply the same strict removal
        # contract as DELETE — a failed OS-keyring delete must never be
        # acknowledged while the credential may still exist, because the
        # stored-key refresh paths could then silently reuse it (PR #207
        # review: deletion honesty on the empty-key save path).
        try:
            if hasattr(store, "delete_strict"):
                await asyncio.to_thread(store.delete_strict, req.provider)
            elif hasattr(store, "delete"):
                await asyncio.to_thread(store.delete, req.provider)
            else:
                await asyncio.to_thread(store.set_key, req.provider, key)
        except KeyringAccessError as exc:
            logger.error(f"OS keyring delete failed for {req.provider!r}: {exc}")
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=(
                    "The OS keyring is unavailable (locked or access denied); "
                    "the key may still be stored. Try again shortly."
                ),
            ) from exc
        return KeySaveResponse(provider=req.provider, masked_key="***")
    # Store first: never lose the credential because a probe failed.
    await asyncio.to_thread(store.set_key, req.provider, key)
    # The already-validated catalog is passed through so the probe's
    # transport destination is by construction the one this request
    # validated — no second, unvalidated catalog reload (PR #207
    # review: destination binding). Recording the pair lets a pending
    # verify-all task know this exact (key, destination) pair is
    # approved (PR #207 review: credential-version binding).
    _record_validated_pair(req.provider, key, catalog)

    # Per-step authority, same contract as the manual verify path
    # (POST /api/keys/{provider}/verify) and verify-all: once the stored
    # credential is replaced or removed while a multi-step check
    # (OpenRouter metadata, HF probes) is outstanding, the follow-up step
    # is never sent (PR #207 review: authorize on the save path too).
    async def _authorize_current() -> bool:
        try:
            current = await asyncio.to_thread(store.get_key_strict, req.provider)
        except KeyringAccessError:
            return False
        return current == key

    try:
        result = await verify_provider_key(
            req.provider, key, catalog=catalog, authorize=_authorize_current
        )
    except Exception as exc:  # noqa: BLE001 — a failed check must not lose the key
        logger.warning(
            f"Automatic verification after save failed for {req.provider!r}: {exc}"
        )
        return KeySaveResponse(provider=req.provider, masked_key="***")
    return KeySaveResponse(provider=req.provider, masked_key="***", verification=result)


def _load_catalog_or_retryable_error() -> ModelsConfig:
    """Load the catalog or fail with a retryable error, before side effects.

    The desktop keyring enumeration (KeyringKeyStore.get_keys) is
    catalog-filtered and silently reads as empty when models.yaml is
    unavailable, so the key handlers must never interpret an empty
    enumeration as "no stored key" without first confirming the catalog
    itself is readable. A 503 keeps 404 meaning "genuinely absent".
    """
    try:
        return load_models_config()
    except (OSError, ValueError, TypeError) as exc:
        # OSError covers every unreadable-catalog variant a local run can
        # hit (missing file, PermissionError) so each surfaces as the
        # retryable 503 below instead of an unhandled 500.
        logger.error(f"Server catalog unavailable during key handling: {exc}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Server catalog is unavailable; try again shortly.",
        ) from exc


@router.post("/keys/{provider}/verify", response_model=KeyTestResponse)
async def verify_stored_key(provider: str, request: Request) -> KeyTestResponse:
    """Manually re-verify one stored desktop key (retry path).

    Reads the key from the local keyring and never echoes it; reports
    the same structured result as POST /api/keys/test.
    """
    if settings.app_mode != "desktop":
        raise HTTPException(
            status_code=400, detail="Key verification is only supported in desktop mode"
        )
    ip = client_ip(request)
    await check_rate_limit(
        f"ip:{ip}", "test_keys", settings.rate_limit_key_test_per_min_per_ip, 60
    )
    # Confirm the catalog is readable first: a catalog-filtered keyring
    # enumeration would otherwise misreport a stored key as absent.
    catalog = _load_catalog_or_retryable_error()
    store = get_keystore()
    # Strict read: an unreadable OS keyring must surface as a retryable
    # error (503), never as a false "no stored key" (404). Only a
    # genuinely absent entry is a 404 (issue #39 review).
    try:
        key = await asyncio.to_thread(store.get_key_strict, provider)
    except KeyringAccessError as exc:
        logger.error(f"OS keyring read failed for {provider!r}: {exc}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "The OS keyring is unavailable (locked or access denied); "
                "try again shortly."
            ),
        ) from exc
    if not key:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"No stored key for provider: {provider}",
        )

    # Destination binding: probe against the catalog this request just
    # validated, not a second unvalidated reload (PR #207 review).
    # Recording the pair lets a pending verify-all task know this exact
    # (key, destination) pair is approved, and the authorize hook stops
    # multi-step follow-ups (OpenRouter metadata, HF probes) once the
    # stored credential is replaced or removed locally (PR #207 review:
    # per-step authority).
    async def _authorize_current() -> bool:
        try:
            return await asyncio.to_thread(store.get_key_strict, provider) == key
        except KeyringAccessError:
            return False

    _record_validated_pair(provider, key, catalog)
    return await verify_provider_key(
        provider, key, catalog=catalog, authorize=_authorize_current
    )


#: Bounded concurrency for verify-all: providers are checked in parallel
#: but never all at once (issue #39 scope B.4).
_VERIFY_ALL_CONCURRENCY = 3
#: Outer ceiling per outbound step: every probe already carries a 15 s
#: httpx timeout, so 30 s per step is the safe worst case, never a
#: target. The verify-all deadline is this ceiling scaled to the
#: provider's step count (see _provider_probe_steps) — a single fixed
#: ceiling would cancel an otherwise-successful multi-model Hugging
#: Face check and misreport it as unreachable (PR #207 review).
_VERIFY_ALL_TIMEOUT_SECONDS = 30.0


def _provider_destination(spec: object) -> tuple[str, str | None]:
    """Catalog-controlled transport identity for one provider spec.

    The binding covers the backend identity *and* its catalog-controlled
    URL: only openai-compatible providers route through a catalog URL
    (``spec.url``), while google-genai and huggingface destinations are
    baked into their client libraries — a catalog edit cannot repoint
    them to a URL, but it *can* switch the backend itself (e.g. a spec
    changing from google-genai to huggingface), which is why the base is
    part of the tuple and never reduced to ``None == None`` (PR #207
    review: backend identity binding).
    """
    base = getattr(spec, "base", None)
    if base != "openai-compatible":
        return (base, None)
    return (base, getattr(spec, "url", None))


def _provider_probe_steps(provider_id: str, spec: object) -> int:
    """Outbound steps one verification of this provider can make.

    Hugging Face probes every configured model serially; OpenRouter adds
    a key-metadata call after its list request; every other backend
    makes a single auth-only call. The verify-all outer deadline is
    scaled to this count — every step already carries its own 15 s httpx
    timeout, so the outer bound only guards against a stuck coroutine
    and must never cancel a legitimate multi-step check mid-flight
    (PR #207 review).
    """
    base = getattr(spec, "base", None)
    if base == "huggingface":
        models = getattr(spec, "models", None) or ()
        try:
            return max(1, len(models))
        except TypeError:
            return 1
    if base == "openai-compatible" and provider_id == "openrouter":
        return 2
    return 1


#: Latest (credential fingerprint, destination) pair each stored-key check
#: was dispatched against, per provider. The desktop app is a single local
#: process, so this in-memory record closes the mid-sweep swap window: a
#: queued verify-all task may only send a pair that either is unchanged
#: since sweep start or was itself validated by a later save/verify
#: request. Fingerprints only — never key material (PR #207 review).
_VALIDATED_PAIRS: dict[str, tuple[str, tuple[str, str | None]]] = {}


def _fingerprint(key: str) -> str:
    """Stable non-reversible id for a credential (hashes only, never logged)."""
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def _record_validated_pair(provider_id: str, key: str, catalog: object) -> None:
    """Record that this exact (key, destination) pair is being dispatched."""
    spec = getattr(catalog, "providers", {}).get(provider_id)
    if spec is None:
        return
    _VALIDATED_PAIRS[provider_id] = (_fingerprint(key), _provider_destination(spec))


def _pair_is_validated(provider_id: str, key: str, catalog: object) -> bool:
    """Whether a later request validated this exact (key, destination) pair."""
    spec = getattr(catalog, "providers", {}).get(provider_id)
    if spec is None:
        return False
    return _VALIDATED_PAIRS.get(provider_id) == (
        _fingerprint(key),
        _provider_destination(spec),
    )


@router.post("/keys/verify-all", response_model=VerifyAllResponse)
async def verify_all_keys(request: Request) -> VerifyAllResponse:
    """Re-verify every stored desktop key (bounded concurrency + timeouts).

    One provider's timeout or crash never aborts the sweep, and catalog
    providers without a stored key are reported in ``skipped`` instead
    of silently disappearing.
    """
    if settings.app_mode != "desktop":
        raise HTTPException(
            status_code=400, detail="Key verification is only supported in desktop mode"
        )
    ip = client_ip(request)
    await check_rate_limit(
        f"ip:{ip}", "test_keys", settings.rate_limit_key_test_per_min_per_ip, 60
    )
    # Catalog first: an unreadable catalog makes the catalog-filtered
    # keyring enumeration read as empty, which must surface as a
    # retryable error — never as "no keys stored".
    catalog = _load_catalog_or_retryable_error()
    catalog_providers = set(catalog.providers)
    store = get_keystore()

    # Enumerate via strict per-provider reads against this validated
    # catalog, never via KeyringKeyStore.get_keys(): that helper re-loads
    # the catalog internally and silently yields an empty map when the
    # catalog or keyring misbehaves, which would report every stored key
    # as "skipped" with a misleading 200 instead of a retryable error.
    # Fingerprints (never values) are captured so the execution-time pair
    # check can bind the credential version, not just the destination
    # (PR #207 review). The keyring reads run off the event loop (PR #207
    # review: the planning loop must not block the server).
    class _EnumerateError(RuntimeError):
        pass

    def _enumerate() -> dict[str, str]:
        fingerprints: dict[str, str] = {}
        for provider_id in catalog_providers:
            try:
                value = store.get_key_strict(provider_id)
            except KeyringAccessError as exc:
                logger.error(f"OS keyring read failed for {provider_id!r}: {exc}")
                raise _EnumerateError(str(exc)) from exc
            if value:
                fingerprints[provider_id] = _fingerprint(value)
        return fingerprints

    try:
        held: dict[str, str] = await asyncio.to_thread(_enumerate)
    except _EnumerateError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "The OS keyring is unavailable (locked or access denied); "
                "try again shortly."
            ),
        ) from exc
    # Destination + credential-version binding (PR #207 review): snapshot
    # the exact (fingerprint, destination) pair each held provider's check
    # was dispatched against at sweep start. Every queued task re-reads
    # the live catalog and the live credential at execution time and
    # refuses to send unless the pair either is unchanged since sweep
    # start or was itself validated by a later save/verify request —
    # closing the swap window where a replaced key meets a reverted
    # catalog under the same provider id. The fingerprints come from the
    # enumeration above; no second keyring read runs on the event loop.
    validated_pairs = {
        provider_id: (
            fingerprint,
            _provider_destination(catalog.providers[provider_id]),
        )
        for provider_id, fingerprint in held.items()
    }
    semaphore = asyncio.Semaphore(_VERIFY_ALL_CONCURRENCY)

    async def _one(provider_id: str) -> KeyTestResponse:
        async with semaphore:
            # 1) Fresh credential read at execution time: the sweep never
            #    acts on a value captured before this task's turn arrived.
            try:
                key = await asyncio.to_thread(store.get_key_strict, provider_id)
            except KeyringAccessError as exc:
                logger.error(f"OS keyring read failed for {provider_id!r}: {exc}")
                return KeyTestResponse(
                    provider=provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="error",
                    message=(
                        "The OS keyring is unavailable (locked or access "
                        "denied); try again shortly."
                    ),
                )
            if not key:
                # The key was deleted or emptied while this task was queued.
                return KeyTestResponse(
                    provider=provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="error",
                    message="Stored key was removed during the sweep; no check was sent.",
                )
            # 2) Destination revalidation: the catalog entry is re-read and
            #    confirmed before any credential leaves the machine, so a
            #    provider removed between dispatch and execution is never
            #    probed with stored credentials.
            try:
                live_catalog = load_models_config()
            except (OSError, ValueError, TypeError) as exc:
                logger.error(f"Catalog unavailable during verify-all: {exc}")
                return KeyTestResponse(
                    provider=provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="error",
                    message="Server catalog is unavailable; try again shortly.",
                )
            if provider_id not in live_catalog.providers:
                return KeyTestResponse(
                    provider=provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="error",
                    message=(
                        "Provider is no longer in the catalog; no check was sent."
                    ),
                )
            # 3) Pair binding: the live (credential, destination) pair must
            #    still be the one this sweep dispatched against — or a pair
            #    a later save/verify request itself validated. Checking
            #    each part alone leaves a swap window where a key replaced
            #    during the sweep meets a reverted catalog edit, pairing a
            #    credential with a destination it was never approved for
            #    (PR #207 review: bind the pair, not each part).
            live_pair = (
                _fingerprint(key),
                _provider_destination(live_catalog.providers[provider_id]),
            )
            if live_pair != validated_pairs[provider_id] and not _pair_is_validated(
                provider_id, key, live_catalog
            ):
                if live_pair[1] != validated_pairs[provider_id][1]:
                    message = (
                        "Provider destination changed while the check was "
                        "queued; no credential was sent. Retry verification "
                        "to confirm the new destination."
                    )
                else:
                    message = (
                        "Stored key changed while the check was queued; "
                        "no credential was sent. Retry verification to "
                        "approve the new combination."
                    )
                return KeyTestResponse(
                    provider=provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="error",
                    message=message,
                )

            # The just-validated live catalog is passed through so the
            # probe uses exactly this destination — no third unvalidated
            # reload between the checks above and the network call. The
            # authorize hook stops multi-step follow-ups (OpenRouter
            # metadata, HF probes) the moment the stored credential is
            # replaced or removed locally (PR #207 review: per-step
            # authority).
            async def _authorize_current() -> bool:
                try:
                    current = await asyncio.to_thread(store.get_key_strict, provider_id)
                except KeyringAccessError:
                    return False
                return current == key

            # Outer deadline scaled to the provider's step count: every
            # outbound step already carries its own 15 s httpx timeout,
            # so a fixed 30 s ceiling would cancel an otherwise-successful
            # multi-model Hugging Face check and misreport it as
            # unreachable (PR #207 review).
            steps = _provider_probe_steps(
                provider_id, live_catalog.providers[provider_id]
            )
            try:
                return await asyncio.wait_for(
                    verify_provider_key(
                        provider_id,
                        key,
                        catalog=live_catalog,
                        authorize=_authorize_current,
                    ),
                    timeout=_VERIFY_ALL_TIMEOUT_SECONDS * steps,
                )
            except asyncio.TimeoutError:
                return KeyTestResponse(
                    provider=provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="unreachable",
                    message="Verification timed out; try again shortly.",
                )
            except Exception as exc:  # noqa: BLE001 — one provider must not abort the sweep
                logger.warning(f"Verify-all failed for {provider_id!r}: {exc}")
                return KeyTestResponse(
                    provider=provider_id,
                    valid=False,
                    rate_limited=False,
                    error_code="error",
                    message="Verification failed unexpectedly; try again.",
                )

    results = await asyncio.gather(*(_one(pid) for pid in sorted(held)))
    skipped = sorted(catalog_providers - set(held))
    return VerifyAllResponse(results=list(results), skipped=skipped)


@router.get("/keys", response_model=list[KeyMaskedResponse])
async def list_keys():
    if settings.app_mode != "desktop":
        raise HTTPException(
            status_code=400, detail="Key listing is only supported in desktop mode"
        )
    store = get_keystore()
    keys = await asyncio.to_thread(store.get_keys)
    return [KeyMaskedResponse(provider=p, masked_key="***") for p in keys]


@router.delete("/keys/{provider}")
async def delete_key(provider: str):
    if settings.app_mode != "desktop":
        raise HTTPException(
            status_code=400, detail="Key deletion is only supported in desktop mode"
        )
    store = get_keystore()
    # Strict delete where available: a failed OS-keyring operation must
    # never answer success while the credential still exists (PR #207
    # review: deletion honesty). Fakes and non-keyring stores keep the
    # lenient path.
    try:
        if hasattr(store, "delete_strict"):
            await asyncio.to_thread(store.delete_strict, provider)
        elif hasattr(store, "delete"):
            await asyncio.to_thread(store.delete, provider)
        else:
            await asyncio.to_thread(store.set_key, provider, None)
    except KeyringAccessError as exc:
        logger.error(f"OS keyring delete failed for {provider!r}: {exc}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "The OS keyring is unavailable (locked or access denied); "
                "the key may still be stored. Try again shortly."
            ),
        ) from exc
    return {"detail": "Key deleted"}


@router.delete("/keys")
async def delete_all_keys():
    """Clear every key from the local keyring. Keys persist until this is called."""
    if settings.app_mode != "desktop":
        raise HTTPException(
            status_code=400, detail="Key deletion is only supported in desktop mode"
        )
    store = get_keystore()
    try:
        if hasattr(store, "clear_strict"):
            # Strict bulk clear: the catalog is loaded strictly (an
            # unreadable catalog must surface, never silently enumerate
            # nothing) and one failing entry never stops the sweep over
            # the rest (PR #207 review: bulk deletion honesty).
            await asyncio.to_thread(store.clear_strict)
        else:
            await asyncio.to_thread(store.clear)
    except CatalogUnavailableError as exc:
        # An unreadable catalog makes strict enumeration impossible —
        # never answer "All keys deleted" over what may be a non-empty
        # keyring, and diagnose the catalog (not the keyring) so users
        # repair the right thing (PR #207 codex review).
        logger.error(f"Catalog unavailable while deleting all keys: {exc}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The server catalog is unavailable; try again shortly.",
        ) from exc
    except KeyringAccessError as exc:
        # One failed entry must not report the whole keyring cleared while
        # credentials may still exist (PR #207 review: deletion honesty).
        logger.error(f"OS keyring delete failed while clearing keys: {exc}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "The OS keyring is unavailable (locked or access denied); "
                "some keys may still be stored. Try again shortly."
            ),
        ) from exc
    return {"detail": "All keys deleted"}
