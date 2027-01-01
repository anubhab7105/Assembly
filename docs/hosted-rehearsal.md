# Hosted Web Rehearsal — Issue #37

This runbook distinguishes deterministic CI checks from evidence needed to mark R1 demo-ready. A mock test or local replay is **not** evidence of a hosted live run.

## 1. Release gate

Do not call the deployed website demo-ready until:
- [ ] The deployed frontend and backend URLs are recorded, and `/health` is healthy.
- [ ] A full run with a 5-minute requested budget completes on the actual deployed host and its elapsed time is recorded.
- [ ] Ten rehearsal attempts have been recorded; provider errors never reveal raw provider messages, keys, tracebacks, or internal exceptions.
- [ ] First progress-event latency is measured from the browser's run-submit timestamp to the first SSE progress event and meets the PRD target (<3 seconds).
- [ ] Timeout / hard-cutoff behavior is observed at a budget boundary.
- [ ] The local one-command fallback has been tested from a clean terminal.
- [ ] A real recorded replay has been captured and replayed successfully offline.

If the host times out or terminates streaming before the 5-minute run can finish, mark the hosted rung **unavailable**, preserve the evidence, and use the tested local/replay fallback. Do not silently treat a shorter run as satisfying the five-minute gate.

## 2. Safe execution

Use real provider keys only in the application's browser Settings/Key Vault or a private local environment such as ignored `.env.dev`. Never paste credentials into a command argument, terminal transcript, screenshot, log, CI variable, rehearsal report, or issue/PR comment. Do not use a real provider key in CI.

For each attempt, prepare the browser DevTools Network panel before starting:
1. Filter to `/api/run`; note the start time immediately before submitting.
2. Observe the initial response and subsequent SSE events. Record the timestamp of the first progress event and the timestamp of `run.finished` (or disconnect/error).
3. Record only the requested tier, actual plan/tier if shown, provider/model names or families (no key data), source-rendering result, final status, elapsed time, and sanitized error category.
4. If an error occurs, verify the UI offers an actionable generic outcome and inspect only redacted operational metadata. Do not copy raw provider response bodies into the report.
5. Remove transient test keys from the browser when the rehearsal is over, if they were created solely for rehearsal.

## 3. Scenario matrix

Complete one row per attempt. Use separate keys/accounts or carefully planned quota budgets for negative/quota scenarios, and stop if a test risks consuming a production user's quota.

| Scenario | Setup | Expected observation |
|---|---|---|
| Successful sourced answer | Valid keys, question that needs research, search key configured if required | Completed status, sources actually used render, no source fabrication |
| Transient provider failure / timeout | Use a provider known to fail or a controlled outage window; do not corrupt shared production credentials | Fallback provider/family used when available; otherwise safe partial/failure state |
| Invalid key | Temporarily configure a disposable invalid key in the test browser | Key test/run gets safe actionable status; no raw body or credential leakage |
| 429 / quota exhaustion | Use an already-limited disposable key or wait for natural exhaustion; do not intentionally exhaust a shared key | Reduced capacity or fallback is explained; secrets and raw provider detail remain hidden |
| Refresh / close tab during SSE | Start a safe investigation and refresh/close the test tab | Confirm the web request is cancelled on disconnect; record that web SSE does not reattach |
| Budget boundary | Request 5 minutes and let the host run close to its cutoff (or use a longer supported test with time safely reserved) | No overrun past the application budget; final status is surfaced safely |

Do not perform fake outages, quota exhaustion, or repeated provider calls against production users. If a case cannot safely be run, mark it **not tested** with the reason.

## 4. Ten-run rehearsal record

Copy this template to a private local note or to the release evidence file after each rehearsal. Never include questions containing sensitive information, keys, provider response bodies, or user data.

| # | Date/time (UTC) | Target + deploy ID | Requested tier | Actual tier/plan | First progress (ms) | Elapsed (s) | Final status | Provider families | Sources rendered? | Failure / safe UX notes |
|---:|---|---|---:|---|---:|---:|---|---|---|---|
| 1 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 2 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 3 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 4 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 5 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 6 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 7 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 8 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 9 | NOT RUN | — | — | — | — | — | — | — | — | — |
| 10 | NOT RUN | — | — | — | — | — | — | — | — | — |

## 5. Local fallback: one command

Prerequisites: Python dependencies installed at repository root and frontend dependencies installed under `frontend/`.

- Install once: `python -m pip install -r requirements-dev.txt` and `npm ci --legacy-peer-deps` from `frontend/`.
- Start both services from the root: `python scripts/dev_web.py` (or `make run-web`).
- Open `http://127.0.0.1:3000`. Configure provider keys through the browser UI.
- Stop the stack with Ctrl+C. The launcher checks port availability, waits for both HTTP readiness endpoints, and terminates both child processes on shutdown.

To use alternate ports: `python scripts/dev_web.py --backend-port 8001 --frontend-port 3001`. The launcher injects the selected API URL and local CORS origins for its child processes; it does not edit `.env` or source files. Existing port conflicts fail with a clear error instead of killing an unrelated process.

## 6. Recorded replay fallback

Record a suitable run privately with `python scripts/record_run.py --budget 3 --out recordings/demo-run.json`; use keys loaded from ignored `.env.dev`. Treat recordings as sensitive because they contain prompts, model responses, and possibly source text even though they omit API keys. Do not commit recordings containing non-public prompts or data.

Replay without network access: `python scripts/replay_run.py recordings/demo-run.json`. Confirm it exits with code 0 and the expected answer and sources render. Retain a sanitized, demo-safe recording and know its exact path before the presentation.

## 8. Provider quota metadata refresh (Issue #39)

Quota metadata is release-critical configuration. It must not be refreshed by changing dates alone.

Before each release/demo, and at least every 14 days:
1. Open the provider's own authenticated Limits/Rate Limits dashboard for the exact account/project/tier used for the demo. Public docs are context, not a substitute for project-specific quotas.
2. Run `python scripts/verify_models.py --provider <provider> --timeout 60 --save` with the provider's key loaded from ignored `.env.dev`. This makes a single tiny probe per catalog model; it may consume quota. Do not run against an account whose remaining budget is needed for a demo.
3. Compare source dashboard values with the report and actual model page. Record quota RPM, RPD, TPM (and TPD if enforced), context constraints, scope (model vs account), the exact source URL, UTC check date, plan/tier and any discrepancy in `models.yaml` comments and provider-level `quota_source` / `quota_last_verified`.
4. Never treat a 200 probe as proof of numeric quotas. Use response limit headers only when they specify the limit (not remaining/reset values); if a field cannot be verified, leave it null and the provider must remain unavailable for routing.
5. Stale metadata is over 14 days old. The catalog and router block it with a safe readiness reason until rechecked. Never bump the date without checking the source. The only exception is a single run whose user accepted the old date in Chat (issue #253). It changes nothing in `models.yaml` and doesn't replace this check.
6. After editing quota configuration, run `python -m pytest -q tests/test_verify_models.py tests/test_routing.py`, inspect `GET /api/catalog` and readiness to confirm enabled+fresh providers alone count toward capacity, then review the diff as a configuration change.

Provider-specific source notes:
- **Gemini:** the official rate-limit docs say quotas vary by model, project and usage tier; read the live AI Studio project's Rate Limits page. A successful model-list request or transient 503 does not prove RPM/RPD/TPM.
- **Groq:** the public rate-limits page explicitly calls its table a high-level summary and points to the organization-specific Limits page. Use that page/header evidence for actual account values. The public table may differ from a free account.
- **OpenRouter:** the public pricing page currently advertises 50 requests/day for the Free plan and its rate-limits docs describe free-model RPM/RPD limits. Confirm your key/account status and exact model/context values before recording them; the shared account cap must be counted once.
- **Cerebras, Mistral, NVIDIA, Hugging Face:** disabled entries stay disabled until model IDs, required quota fields, source and verification date are filled and a deliberate config review enables them.

Current audit finding (2026-10-24): Groq and OpenRouter limit notes were checked 2026-10-09 and are stale under this policy. Gemini's quota fields remain unknown pending a live dashboard check. Those values have **not** been relabelled as verified. No live account key/dashboard was available during this code change, so the actual quotas must be re-verified by the operator before those providers can route.

## 7. What CI can and cannot prove

CI should test launcher argument/port checks and docs/runbook invariants without requiring provider keys or reaching external providers. CI does **not** prove live hosted streaming, provider quota behavior, platform timeout limits, ten successful demo runs, or that a real recorded replay is presentation-ready. Those need an operator rehearsal with real deployments and disposable/controlled keys.


## 8. Automatic metadata checks when a user submits a provider key

The Settings **Save & Test** flow performs a read-only provider metadata check after the key is saved locally:

- Gemini: checks the key-scoped model catalogue and records the published input/output token limits for each configured model returned by the API. This does not verify project-specific RPM, RPD, or TPM.
- Groq: checks the model catalogue, reads `context_window` when published, and only interprets the documented `x-ratelimit-limit-requests` (RPD) and `x-ratelimit-limit-tokens` (TPM) response headers. The request limit header is not RPM; these values are organization-scoped.
- OpenRouter: checks the model catalogue and reads `free_model_daily_requests.limit` from `GET /api/v1/key`. This is a conditional account free-model allowance, not a general per-model RPD value or an RPM value. Credit budgets and the deprecated `rate_limit` field are not treated as rate limits.
- Other providers: report model availability and only use explicit model context metadata when the API publishes it. Fields without authoritative values remain unverified.

This check sends no chat/generation prompt and does not spend model-generation tokens. It never writes `models.yaml`, never refreshes `quota_last_verified`, and never enables a disabled provider. Observations are scoped to the API key's account/organization and are shown as evidence for a maintainer review; they are not a replacement for the shared provider dashboard review described above.

A provider remains excluded from routing whenever its shared `models.yaml` source/date/required limit fields are missing or stale, even when the submitted API key is valid. If only the date is too old, the user can accept it in Chat for one run. The key is still tested then, and a passed test says nothing about the limits. A valid credential, a key-specific quota observation, and globally reviewed provider quota metadata are separate states.


## 9. Automatic local provider verification refresh (Issue #39)

The key-test metadata check from [PR #120](https://github.com/anubhab7105/Assembly/pull/120) remains read-only. The local client now caches its result per provider and exact saved key, then refreshes missing or due records after the local KeyVault initializes (and after passphrase-protected keys are unlocked and any legacy encrypted v3/v2 records are migrated or forgotten).

- The browser persists only metadata and a SHA-256 key fingerprint in IndexedDB (with a localStorage fallback). It never persists raw API keys in the verification cache. The fingerprint prevents a replaced key from inheriting the previous key's positive result.
- A fresh verification is reused for at most 24 hours, with successful next-check times jittered within the 22–24 hour window. The background scheduler runs while the tab is open, starts when Settings has loaded the saved keys and the provider catalog, when `/chat` has loaded the saved keys, or after a key is saved, checks visible focus/visibility wakes, and uses at most three concurrent provider checks. It reads the saved keys again right before each check and before it saves a result, while no other tab can change them. So a key that another tab replaced or removed isn't sent, and its late result doesn't replace a newer one. Nothing is sent while localStorage can't be read, or while a passphrase is on and two records have different keys for one provider. It does not run before KeyVault initialization/migration completes, while saved keys are locked, while the tab is hidden, or when the application is closed.
- Rate-limited checks start with a jittered 4–5 minute retry window and unreachable checks with a jittered 1.6–2 minute window. Repeated transient failures use exponential backoff (capped at one hour for rate limits and 30 minutes for unreachable providers). Backend provider probes already have a 15-second HTTP timeout. These controls prevent focus events from repeatedly hammering a failing provider.
- Use **Settings → Active Team Members → Refresh all** to request an immediate refresh. The existing per-provider **Save & Test** action remains the one-provider refresh path.
- The Models page also records its Save & Test result in the same local cache. Removing a provider key or clearing the vault removes its associated verification cache.
- These observations are local to this browser profile. They are not synced across devices and are not written to a backend database. Web mode is intentionally stateless, so SQLite is not appropriate for browser-owned account quota observations.
- Cached key observations never update `models.yaml`, change `quota_last_verified`, enable disabled providers, or prove limits that the provider does not expose. The shared 14-day catalog freshness rule remains separate and authoritative. Manual dashboard confirmation is still required where no supported provider API exposes account-specific quotas.
