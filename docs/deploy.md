# Deployment Guide

Assembly's default workflow is local-first: the local launcher runs one FastAPI backend process and the Next.js frontend on the user's machine. The optional stateless `APP_MODE=web` backend can still be self-hosted separately.

Assembly has two persistence modes:

- **Hosted website:** stateless FastAPI backend; user history, settings, and keys are owned by the browser. The web backend does not use a database.
- **Local development / future Windows desktop app:** SQLite remains available for local backend history and metadata.

There is no PostgreSQL, Supabase Auth, account system, or server-side conversation database in the current web architecture.

## 1. Hosted architecture

- **Frontend:** Vercel, using the `frontend/` directory as the project root.
- **Backend:** one backend worker process only. Render can use the repository's `render.yaml` blueprint; the included `Dockerfile` also starts one worker. Multi-worker configurations are unsupported and fail at startup (see section 2.1).
- **Persistence:** none on the hosted backend. Do not configure `DATABASE_URL`, Supabase credentials, or JWT authentication secrets.

## 2. Backend deployment (Render)

The included `render.yaml` defines the optional web service. Configure these environment variables:

| Variable | Purpose |
|---|---|
| `APP_ENV` | Set to `production`. |
| `APP_MODE` | Set to `web` to enforce stateless BYOK runs. |
| `DEBUG` | Set to `false`. |
| `FRONTEND_URL` | The deployed frontend origin. |
| `CORS_ALLOW_LIST` | Comma-separated allowed frontend origins; production startup requires this value. |
| `QUOTA_SALT` | A random deployment-specific salt for quota-key fingerprints; Render's blueprint generates it. |
| `ALLOW_SERVER_SEARCH_KEY` | Keep `false`; web requests use per-request search keys by default. |

Users supply provider API keys through the browser for a run. Do not add users' provider keys to hosted environment variables. A server-side Tavily key is optional and is ignored by default in web mode unless `ALLOW_SERVER_SEARCH_KEY` is deliberately enabled.

Hosted mode deliberately disables the local execution-history WebSocket (`/api/executions/ws/{execution_id}`). The hosted frontend must use the stateless `POST /api/run` SSE stream for progress. Do not change the hosted service to `APP_MODE=desktop` or `APP_MODE=dev` to enable the socket. Desktop mode requires the configured token in the first WebSocket message. The local dev browser may connect without that token only when `APP_MODE=dev` and `APP_ENV=development`, and only from an exact, non-wildcard origin in the configured frontend allow-list. Use dev mode only for single-user local development with the backend bound to loopback; it is not suitable for remote or shared deployments.

Deploy the service, then verify its `/health` endpoint before connecting the frontend.

### 2.1 Supported worker topology

Assembly supports exactly **one backend worker process** per deployment in every mode: local dev, desktop sidecar, and the optional self-hosted web backend. The following state is intentionally process-local:

- Per-IP sliding-window rate-limit history and invalid-request counters (`src/core/rate_limit.py`).
- Global and per-IP execution counters (`ExecutionTracker` in `src/core/rate_limit.py`).
- Active web run registry, SSE queues, and run tasks (`src/api/run.py`).
- Attachment-validation concurrency gate (`src/api/run.py`).

No shared store or Redis is used. Browser history and settings stay in IndexedDB. With one worker, the documented limits and concurrency caps are exact for the deployment; with more than one worker, each process would enforce its own limits and hold its own in-flight runs, silently multiplying limits and splitting run state. Therefore multiple workers are rejected instead of silently tolerated:

- `render.yaml` and `Procfile` start gunicorn with `-c gunicorn.conf.py`. That config sets `workers = 1`, makes `on_starting` raise if the resolved config requests more than one worker, and rejects runtime worker increases (including SIGTTIN) before another worker starts.
- `Dockerfile` starts uvicorn with `--workers 1`.
- The FastAPI lifespan calls `validate_single_worker_topology()` (`src/core/worker_topology.py`) and refuses to start if `WEB_CONCURRENCY`, `GUNICORN_WORKERS`, `UVICORN_WORKERS`, a `--workers`/`-w` argument, or the resolved Uvicorn config (including `uvicorn.run(..., workers=2)`) requests more than one worker (or an invalid worker count).

Do not scale this stateless backend to multiple workers or multiple instances while state remains in memory. Supporting more than one worker would require a shared state design and is outside the supported architecture.

Graceful worker reloads (`SIGHUP`) are not supported for deployments with active runs. Gunicorn 22 starts the replacement worker before it stops the old worker, so two workers run briefly with separate rate-limit counters and run registries. Uvicorn drains connections for up to 5 seconds, and Gunicorn sends SIGKILL to the old worker after `graceful_timeout` (30 seconds). Use a full restart instead of `SIGHUP`.

### 2.2 Restart behavior and intentionally ephemeral state

Active runs and limiter state are intentionally ephemeral:

- **Web runs:** each `POST /api/run` SSE stream is bound to the single backend worker. Launch paths set a 5-second graceful-shutdown timeout, so Uvicorn stops waiting for long-lived SSE streams, closes them, and reaches lifespan shutdown. When a stream closes before its run finishes, the stream finalizer cancels the task and keeps its registry entry until the task settles, so the lifespan sweep can await provider-transport cleanup. A teardown watchdog bounds this wait: if provider cleanup is still stalled after 5 seconds, it clears the run's request key maps, cancels the stalled cleanup await again, and drops the registry entry after a short grace while keeping the surviving task tracked. The lifespan hook cancels active run tasks and clears the run registry (`cancel_all_runs()` in `src/api/run.py`). If any run task still ignores cancellation past these bounds, lifespan shutdown flushes logs and forces the worker process to exit so Uvicorn cannot hang waiting for it. On a crash or forced kill, no cleanup runs and the state disappears with the process. In both cases the SSE connection closes, there is no web run re-attach or resume endpoint, and the browser must start a new run.
- **Local desktop/dev executions:** graceful shutdown requests cancellation of in-flight executions. Completed history remains in local SQLite, but an interrupted in-flight execution does not resume after restart.
- **Rate limits and concurrency slots:** counters reset to zero on restart; they are not persisted across restarts.
- **Browser data:** IndexedDB history and settings in the browser are unaffected by a backend restart.

## 3. Frontend deployment (Vercel)

1. Import the repository in Vercel.
2. Set **Root Directory** to `frontend`.
3. Set the Framework Preset to Next.js.
4. Configure:
   - `NEXT_PUBLIC_API_URL`: the backend origin, with no trailing slash (for example, `https://your-backend.onrender.com`). See the [frontend CSP instructions](csp.md) before deploying. If this origin differs from `https://assembly-backend.onrender.com`, update both the HTTPS and WSS entries in `connect-src` in `frontend/vercel.json` and the matching expected origins in `frontend/scripts/csp-policy.test.mjs` before deployment.
   - `NEXT_PUBLIC_APP_MODE`: `web`.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c8eff8699770c5562a8e850bd5f723f2fead8fe4ffaf727337e06e07f7622b96 -->

5. Deploy the frontend and test a full run using browser-supplied provider keys.

<!-- /coderabbit-ai-generated:v1 -->

## 4. Data handling

In web mode, questions, provider keys, and intermediate execution state are processed in memory for the active request/run; there is no database write for user history. The server emits metadata-only operational logs. The browser stores history and settings in IndexedDB (with the app's documented fallback behavior). Browser data can be lost if site data is cleared, so use the Export/Import feature for portable backups.

External model and search providers receive the relevant request data under their own policies. Review the privacy notice before sending sensitive material.

## 5. One-command local web stack

For local R1 development, install root Python dependencies and `frontend/` npm dependencies once, then run `python scripts/dev_web.py` (or `make run-web`) from the repository root. It starts FastAPI and Next.js together, checks both readiness endpoints, applies the selected frontend API URL and local CORS origins to child processes without rewriting `.env`, and stops both on Ctrl+C. See [Hosted Web Rehearsal](hosted-rehearsal.md) for port overrides, the ten-run evidence matrix, hosted duration checks, and recorded replay steps.

## 6. Rollback

Use the Vercel or Render dashboard to promote/redeploy a previous working deployment. The stateless web release has no database migration or database rollback step.

**Browser history after a rollback.** History stays in each user's browser, and an older frontend keeps only the fields it knows. If a rolled-back frontend saves, deletes or imports a run, it rewrites the whole history list and drops newer fields from every saved run. For releases before #182, these are `consensusMetrics` and `critiqueActivity`.

- **Kept:** questions, answers, sources, disagreements, the overall consensus score and all other older fields.
- **Lost:** the metric breakdown and critique counts of runs saved by the newer version. They cannot be recalculated. After upgrading again, those runs show "Not recorded", never an estimate.
- **To keep them:** export the history before the rollback and import that file after upgrading again. Imported runs replace the stored copies, including these fields. A run that finished after the export keeps its newer stored copy, and a backup without these fields does not remove them from a stored run. Export from the newer version, because an older one leaves them out. The import restores whole runs, not only their metrics: a run deleted after the export comes back with its question and answer. Delete it again if it should stay deleted. If the backup and the current history together exceed 50 MiB, the import first leaves out run metrics. If the answers alone do not fit, nothing changes and the message explains how to make room. History keeps at most 200 runs: beyond that, an import keeps the current runs and leaves out backup runs without a message. Keep the export file, and make room before importing if both together have more than 200 runs.

Preserving these fields across a rollback is not supported. See the 2026-12-25 entry on rollback in [decisions.md](decisions.md).

**Saved keys after a rollback.** A frontend from before #186 can't read keys that a newer version encrypted with a passphrase. It shows no saved keys, saves new ones as readable text, and its "Clear all keys" leaves the encrypted ones in place. After upgrading again, the passphrase opens the encrypted keys. Readable keys that were saved in the meantime are then encrypted too. If one of them differs from the encrypted key for the same provider, the unlock stops and both stay. Remove all saved keys in Settings then, and add the right ones again. That turns protection off, so add a passphrase again if you want one. To use the keys during the rollback, turn passphrase protection off in Settings first, or add them again. A frontend from before #156 is different. It can't read keys saved as readable text either, so add them again there. It saves them in an encrypted vault of its own (v3). After upgrading again, that vault isn't opened if IndexedDB already has keys from this version, and the next change can delete it. Keep those keys at hand and add them again.

Rollback must preserve the one-worker launch. Keep `gunicorn -c gunicorn.conf.py src.main:app` (or otherwise configure exactly one worker), and do not restore a pre-#191 `render.yaml` or `Procfile` that starts two workers without the new guard. Verify the rollback configuration requests one worker and the restored backend runs one worker process; a healthy `/health` response does not verify that topology. Rolling back to a release without the guard also removes startup rejection and the graceful-shutdown timeout.
