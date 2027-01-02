# Assembly architecture

Assembly coordinates a temporary team of AI agents around a user question and time budget. Agents first work independently, then compare evidence and disagreement, and finally synthesize a response with remaining uncertainty.

## Deployment and runtime modes

- **Public website:** the Vercel site introduces Assembly and explains the local setup. It does not run investigations: workspace pages such as `/chat` only say that the workspace runs locally, because the site is built without `NEXT_PUBLIC_ASSEMBLY_LOCAL=true`.
- **Supported workspace:** users clone the repository; `start_assembly.bat` or `start_assembly.sh` runs the local bootstrap and starts the Next.js frontend with FastAPI. The orchestrator runs in the local backend; model inference calls the configured external providers using the user's BYOK credentials.
- **Remote backend mode (optional):** the stateless `APP_MODE=web` API can be deployed separately for self-hosting. Configure the frontend API URL to point to that backend. It processes active requests in memory and does not persist web investigation content. The public website does not run investigations through it.
- **Experimental desktop:** the Tauri shell is experimental and is not a released or independently supported application. Do not describe it as the supported launcher.
- **Data ownership:** the normal local chat path stores history and settings in browser IndexedDB with localStorage fallback. The active run is processed by the local API. Optional desktop/development execution-history routes can persist records to local SQLite; that database is not encrypted at rest by Assembly.

## Component overview

```mermaid
flowchart TD
    User[User] --> Frontend[Next.js / React frontend]
    Frontend -->|HTTP API + streamed run events| API[FastAPI backend]
    API --> Preflight[Preflight and capacity checks]
    Preflight --> Orchestrator[Orchestrator]
    Orchestrator --> Planner[Planner]
    Planner --> Manager[Agent manager and role assignment]
    Manager --> Router[Model router]
    Router --> Config[models.yaml]
    Router --> ModelAPIs[External model provider APIs]
    Manager --> Solve[Independent solve phase]
    Solve --> Consensus[Consensus and evidence scoring]
    Consensus --> Debate[Debate / research / adversarial check]
    Debate --> Consensus
    Consensus --> Synthesis[Synthesis and uncertainty notes]
    Synthesis --> Frontend
```

## Main components

| Component | Responsibility |
|---|---|
| `frontend/` | Next.js static-export frontend; user settings, provider-key configuration, execution controls, progress display, and results. |
| `src/main.py` | FastAPI app setup, middleware, health endpoints, and API router registration. |
| `src/api/` | HTTP endpoints for preflight, catalog, provider-key testing, run execution, event streaming, and cancellation. |
| `src/orchestration/` | Capacity checks, planning, temporary agent teams, independent solving, debate, consensus scoring, and synthesis. |
| `src/providers/` | Provider adapters, model routing, quota handling, mock/replay providers, and configuration validation. |
| `src/research/` | Search-provider routing plus bounded static-page fetching/extraction; web text is sanitized as untrusted evidence before prompt use. |
| `models.yaml` | Configured provider/model catalog, family/role assignments, and model-specific quota metadata. |
| `tests/` | Python unit/regression tests designed to use mock providers and local test fixtures. |
| `frontend/tests/` | Playwright browser regression tests. |

## Request lifecycle

1. **Preflight and capacity:** Assembly checks the requested budget and the models/quotas available to the caller.
2. **Planning:** a planner estimates the task and proposes roles and strategy.
3. **Team formation:** the router selects configured models, accounting for model families and available keys.
4. **Independent solving:** agents generate first-pass answers without seeing one another's responses.
5. **Consensus scoring:** the engine compares agreement, evidence, confidence, contradictions, and new information.
6. **Challenge rounds:** if needed and time remains, agents debate, research, or challenge premature agreement; the engine scores the result again.
7. **Synthesis:** a final answer is assembled with supporting sources and explicit uncertainty where possible. Runs may also end due to a time limit, cancellation, or provider failure.

A consensus score is a heuristic, not a calibrated probability that an answer is correct. Distinct model families may still share training data, incentives, or blind spots.

## Interfaces and events

The frontend calls FastAPI endpoints for the model catalog, preflight checks, key testing, and run execution. Run execution streams progress events to the browser; cancellation is exposed separately. The frontend API client in `frontend/src/lib/api-client.ts` is the best starting point for understanding request and event payloads. The backend route modules in `src/api/` define server-side behavior.

## Configuration and provider boundaries

Model IDs, family classification, roles, and quota metadata belong in `models.yaml`; do not duplicate them as hard-coded values in application code. Provider limits change over time. Verify changes against the provider's current dashboard or documentation and include a source/date note when updating configuration.

Limits that were last verified more than 14 days ago are not used for routing or capacity. If the date is the only problem, the user can accept it in Chat for one run. The request then names these providers in `stale_quota_override_provider_ids`, and the backend checks that itself, for the preflight and again for the run. Missing, invalid or incomplete quota metadata always blocks a provider.

Normal tests should use mock or replay providers. Tests that need live provider access must be explicitly marked `@pytest.mark.live` and must not run as part of the default suite.

## Storage and secrets

- **Web backend:** `POST /api/run` keeps request/run coordination in memory while work is active. It must not persist question/answer/key content in a server database or log raw keys, questions, or provider exceptions.
- **Browser UI storage:** `frontend/src/lib/storage.ts` owns history, settings, and usage. It uses IndexedDB first and localStorage only as a fallback. If both layers fail for a write/delete, it raises `StorageError`; callers must show the failure rather than claim that data was saved. History export/import uses a versioned JSON envelope and normalizes imported records before mutation. Clearing browser/site data can erase this client-owned data.
- **Provider keys in browser UI:** `frontend/src/lib/key-vault.ts` stores new keys as local browser-profile values in IndexedDB with a localStorage fallback; by default, new records are not encrypted by Assembly and do not require a user-created passphrase. Anyone with access to the browser profile/OS account or same-origin JavaScript (including injected code in an XSS incident) may be able to read them. When the user adds a passphrase in Settings (`frontend/src/components/key-protection.tsx`), Assembly saves the keys only as ciphertext, in IndexedDB or the localStorage fallback (AES-256-GCM, encryption key derived with PBKDF2-HMAC-SHA-256, 600,000 iterations; exceptions in I3 of the [threat model](threat-model.md)). Assembly never saves the passphrase. Each tab is unlocked separately until it is locked, refreshed or closed, and same-origin JavaScript can still read the keys while they are unlocked. A change that can't be saved encrypted shows an error; readable text is never saved instead. Settings and `/chat` both load the saved keys, and show an unlock prompt when they are locked. Existing passphrase-encrypted v3/v2 records are unlocked once with the previous passphrase and saved with or without one, or forgotten and re-added. The browser sends keys to the configured backend for preflight, key-test and run requests. The backend uses them transiently and does not write them to the Assembly application database or disk; search-provider logs record query lengths rather than raw search-query text; request handlers avoid logging raw request bodies and a key-masking filter scrubs key-like values. Hosting providers may retain separate network/operational logs.
- **Provider keys in desktop UI:** the experimental Tauri shell (`desktop/`) opens the web frontend, but its keys are in Windows Credential Manager, not in the WebView profile. Settings sends a new key once through the Rust shell to the local backend, which saves it with `KeyringKeyStore` (`src/core/keystore.py`). For each preflight and run, the backend reads the keys itself. The page only learns which providers have one. Desktop execution history is stored separately in local SQLite.
- **Development and desktop backend:** local executions are stored in SQLite through the desktop/dev API. The `KeyringKeyStore` adapter (`src/core/keystore.py`) uses the OS credential store (Windows Credential Manager on Windows) in desktop mode. Settings in the browser workspace does not use it. Keys must not be written into SQLite, ordinary files, logs, URLs, or API responses.
- **Failure coverage:** browser storage tests use fake browser storage APIs; key-vault tests simulate reloads and storage failure; backend keyring tests use a fake keyring and scan API/database/log output for canary keys; provider tests mock auth, quota/rate-limit, timeout, and connection failures. Windows installer/WebView restart checks and live provider calls are separate environment-dependent verification, not claims made by these unit tests.

Do not describe Assembly as end-to-end encrypted or as a guarantee of privacy. Provider APIs receive the data necessary to complete requests, and each provider's own terms and privacy practices apply.

## Where to make changes

- User experience and accessible UI: `frontend/src/`
- API behavior and request validation: `src/api/`
- Core execution pipeline: `src/orchestration/`
- Model/provider catalog and routing: `models.yaml`, `src/providers/`
- Regressions and deterministic fixtures: `tests/`, `frontend/tests/`

See [CONTRIBUTING.md](../CONTRIBUTING.md) for local setup, test commands, and the pull-request workflow.

## File attachments

The v1 attachment boundary is implemented in `src/research/attachments.py` and the `RunRequest.attachments` schema. The current chat composer accepts up to five supported UTF-8 text files (256 KiB each, 384 KiB combined). The shared frontend attachment validator and backend define larger limits of 100 files (10 MiB each, 50 MiB combined). Frontend validation provides early feedback; server validation is authoritative. Separately from these byte limits, formatted attachment prompt context is capped at 24,000 characters, including context wrappers, and may be truncated. It is held in memory for the run, delimiter-escaped, marked as untrusted, and shared with analysis agents. Search queries use the original question rather than attachment bodies.

Attachment bodies must not enter server logs, SSE events, database rows or error text. Local browser history may retain attachment metadata (sanitized filename, MIME type and size), but not the original file bodies. Saved investigation answers and other saved run details, including disagreement descriptions and the activity feed, may contain excerpts or other information derived from attachments. PDF/DOCX, binary parsing and OCR are outside v1. See [attachment documentation](attachments.md).
