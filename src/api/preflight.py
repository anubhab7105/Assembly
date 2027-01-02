"""Assembly — capacity preflight (POST /api/preflight).

One shared per-request context (provider keys, search-key presence, model
selection, usage snapshot) with /api/run, so the verdict and the run
cannot diverge. Keys travel in the request body only (never URLs), stay in
memory only, and are never logged or echoed in validation errors.
"""

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from src.api.executions import _build_preflight
from src.api.request_context import (
    StaleQuotaOverrideError,
    accepted_stale_quota,
    build_request_context,
    request_keys,
    stale_quota_payload,
    stale_quota_warning,
    verify_run_provider_keys,
)
from src.core.config import settings
from src.core.rate_limit import check_rate_limit, client_ip
from src.database.schemas import (
    PreflightResponse,
    RunRequest,
    StaleQuotaProvider,
)
from src.providers.quota import get_limiter

router = APIRouter(prefix="/api", tags=["preflight"])


@router.post("/preflight", response_model=PreflightResponse)
async def preflight(req: RunRequest, request: Request):
    """Capacity verdict for this request's keys + selection, without running."""
    ip = client_ip(request)
    await check_rate_limit(
        f"ip:{ip}", "preflight", settings.rate_limit_preflight_per_min_per_ip, 60
    )
    question = (req.question or "").strip()
    if not question:
        return JSONResponse(status_code=422, content={"detail": "Invalid request."})
    if len(question) > settings.max_question_chars:
        return JSONResponse(status_code=422, content={"detail": "Invalid request."})
    if req.time_budget_minutes not in (3, 5, 10, 15):
        return JSONResponse(status_code=422, content={"detail": "Invalid request."})
    from src.providers.router import PinViolationError

    provider_keys, search_keys = await request_keys(req)
    try:
        stale_quota = accepted_stale_quota(req.stale_quota_override_provider_ids)
        (
            verified_keys,
            verified_models,
            provider_issues,
        ) = await verify_run_provider_keys(
            provider_keys,
            list(req.model_selection.selected or []),
            accept_stale_quota=stale_quota,
        )
        ctx = build_request_context(
            verified_keys,
            search_keys,
            verified_models,
            dict(req.model_selection.pins or {}),
            [u.model_dump() for u in (req.usage_snapshot or [])],
            provider_issues,
            stale_quota=stale_quota,
        )
    except StaleQuotaOverrideError as exc:
        return JSONResponse(
            status_code=422,
            content={"code": "stale_quota_override_invalid", "detail": str(exc)},
        )
    except PinViolationError as exc:
        return JSONResponse(
            status_code=422,
            content={"code": "pin_violation", "detail": str(exc)},
        )
    try:
        result = _build_preflight(
            question,
            req.time_budget_minutes,
            router_override=ctx.router,
        )
        if result.diversity.level == "BLOCKED":
            result = result.model_copy(
                update={
                    "feasible": False,
                    "explanation": (
                        (
                            result.diversity.reasons[0]
                            if result.diversity.reasons
                            else "At least 2 distinct usable solver/critic model families are required."
                        )
                        + (
                            (
                                " Provider readiness: "
                                + "; ".join(ctx.provider_issues[:4])
                            )
                            if ctx.provider_issues
                            else ""
                        )
                    ),
                }
            )
        if ctx.provider_issues:
            result = result.model_copy(
                update={"warnings": [*result.warnings, *ctx.provider_issues]}
            )
        if ctx.stale_quota:
            result = result.model_copy(
                update={
                    "warnings": [
                        *result.warnings,
                        stale_quota_warning(ctx.stale_quota),
                    ],
                    "stale_quota": [
                        StaleQuotaProvider(**item)
                        for item in stale_quota_payload(ctx.stale_quota)
                    ],
                }
            )
        return result
    finally:
        await ctx.aclose()
        if ctx.quota_snapshot_token is not None:
            get_limiter().reset_usage_snapshot(ctx.quota_snapshot_token)
            ctx.quota_snapshot_token = None
