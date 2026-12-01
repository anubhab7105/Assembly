# Project notes

> **Current architecture summary, verified 2026-12-01.** For product intent, see
> [`docs/PRD.md`](PRD.md) (v1.4). For the component map, see
> [`docs/architecture.md`](architecture.md). The original Phase-1 log is retained
> below as a **historical, pre-D8 record**; it is not current behaviour.

## Current architecture

### Hosted web mode (stateless, no accounts)

| Area | Current behaviour |
|---|---|
| Accounts and authentication | **None.** There is no signup, login, email/password account, Google OAuth, JWT, session, `get_current_user`, or user table. D8 intentionally makes the hosted API anonymous. |
| Execution | `POST /api/run` starts a run and returns a `text/event-stream` (SSE) response. Run coordination is in memory; the web backend has no application database and does not persist question, answer, attachment, or key content. |
| Progress and cancellation | SSE events stream on the original request. Heartbeats keep the connection alive. A client disconnect cancels the run. Web runs cannot be re-attached after a disconnect; that is a desktop/dev capability. |
| History | Browser IndexedDB with a localStorage fallback (`frontend/src/lib/storage.ts`). History is client-owned, not encrypted by Assembly, and can be erased with site data. Export/Import JSON is the backup path. |
| Provider keys | Saved keys are encrypted in the browser vault (`frontend/src/lib/key-vault.ts`: AES-256-GCM, PBKDF2-HMAC-SHA-256, 600,000 iterations) and sent in request bodies over HTTPS for preflight, key tests, and runs. Legacy plaintext browser records can remain if migration/removal fails. The backend uses them transiently in memory and does not write them to disk or the application database. Hosting/proxy logs and provider handling are outside Assembly's control. |
| Abuse controls | Per-IP rate limits, per-IP and global concurrency caps, body limits, CORS allow-list, and Origin checks (`src/core/rate_limit.py`, `src/api/run.py`, `src/main.py`). These are not user authentication. |
| Persistence | No web database, no SQLite file, and no server-side history. `src/main.py` skips database initialization when `APP_MODE=web`. |

Verified route and limit details are in [`docs/threat-model.md`](threat-model.md) §3.4. In short: `POST /api/run` is 5 requests/min/IP with 2 concurrent runs/IP and 20 concurrent runs per process; `POST /api/preflight` and `POST /api/keys/test` are 10 requests/min/IP each; the `/api/run` body cap is 105 MiB (attachments), while other routes use the 1 MiB cap.

### Desktop and development mode (local storage and a local token)

| Area | Current behaviour |
|---|---|
| Backend location | The Python backend runs locally, either as the desktop sidecar or as the development server. Desktop requests do not pass through the hosted Assembly backend. |
| Accounts and authentication | **None.** Desktop has no login and no user accounts. It uses a local token (per-launch by default; overridable), which is not web authentication. |
| Local token | `Settings.desktop_token` defaults to `secrets.token_hex(32)` generated when the module loads, so it rotates per backend launch unless `DESKTOP_TOKEN` is set in the environment or `.env` (`src/core/config.py`). A fixed override does not rotate, and an empty override allows non-health HTTP requests without a token to pass the middleware comparison; the WebSocket still rejects an empty configured token. By default, desktop HTTP requests must send the token as `Authorization: Bearer …` or `X-Assembly-Token`; the local execution WebSocket sends it in the first message. `/health` and `/ready` are unauthenticated; `/shutdown` has its own token check. Dev HTTP requests are not token-checked, so dev mode must stay loopback-bound. |
| History | Local SQLite through the desktop/dev API (`src/database/models.py`). The schema has execution, agent-run, agent-message, debate, consensus, event, quota, and source tables — **no `User` or `Conversation` table**, and messages are agent-scoped rather than account-scoped. The database is not encrypted at rest by Assembly. |
| Execution routes | `POST /api/executions/`, `GET /api/executions/{id}`, `GET /api/executions/{id}/events`, and `POST /api/executions/{id}/cancel` are desktop/dev-only. In web mode the current response is 500, not the intended 404, because `get_db` rejects the stateless request before `_require_desktop()` runs; no execution data is accessed. The `/api/executions/{id}` routes have no `user_id` ownership check because there are no users. |
| Execution WebSocket | `/api/executions/ws/{execution_id}` is local-only. Hosted web closes it. Desktop requires the first-message token; development mode has a deliberately narrower no-token exception only with `APP_MODE=dev`, `APP_ENV=development`, and an exact configured Origin on a loopback-bound listener. |
| Key storage | The supported web UI saves keys in the passphrase-encrypted browser vault (`frontend/src/lib/key-vault.ts`) and sends them to the hosted backend over HTTPS. Desktop use of that vault and loopback requests depends on integrating the Next.js frontend with the experimental Tauri shell, whose current loader is a placeholder, not the Assembly UI. A Windows Credential Manager (`keyring`) adapter exists in `src/core/keystore.py`, but the current Settings save path does not use it as the primary store. |
| Release status | The Tauri shell under `desktop/` is experimental and not independently supported. The Next.js frontend is not wired into it; release work is tracked by issue #19. |

The local token only limits other local programs from calling the sidecar. It is not a hosted-web credential, does not identify a user, and does not grant access to another machine or to hosted data.

### What does not exist in the current product

- Web signup, login, logout, password reset, email/password credentials, Google OAuth, or any account UI.
- Web JWT issuance/validation, user sessions, refresh tokens, bcrypt password hashes, or a `User` table.
- `src/api/auth.py`, `src/api/conversations.py`, or `src/core/security.py` — these were deleted with the D8 change.
- Per-user server-side history, conversation ownership filters, or per-user web authorization.
- Server-side web persistence of questions, answers, attachments, or provider keys.
- A web endpoint that returns a persisted execution by ID; web progress exists only on the active SSE response.

### Data-handling boundary

Assembly can control what its own application logs and persists. It cannot control what a model provider, search provider, hosting platform, CDN, or reverse proxy does with requests. Provider free tiers may retain or train on submitted data; users should review each provider's terms before sending sensitive material.

For the full threat analysis, see [`docs/threat-model.md`](threat-model.md). For key-handling details, see [`docs/security.md`](security.md) and [`docs/privacy.md`](privacy.md).

---

## Historical Phase-1 log (superseded, pre-D8)

> **Historical record — not current state.** Everything below describes the
> Phase-1 scaffold before decision D8. It lists files, endpoints, database
> models, and auth concepts that no longer exist (`src/api/auth.py`,
> `src/api/conversations.py`, `src/core/security.py`, `src/static/`, JWT,
> bcrypt, user accounts, Google OAuth). It is kept for project history. For
> current behaviour use the sections above, [`docs/architecture.md`](architecture.md),
> and [`docs/PRD.md`](PRD.md).

### Phase 1 — MVP Foundation (Completed)

#### 1. Project Setup
- Initialized project structure under `src/`
- Created `requirements.txt` with all Python dependencies
- Created `.env.example` with environment variable template
- Created `.env` from template (API keys need to be added)

#### 2. Core Layer
- `src/core/config.py` — Pydantic Settings loading from `.env`
- `src/core/security.py` — JWT token management, bcrypt password hashing, FastAPI auth dependency **(historical; deleted by D8)**
- `src/core/logging_config.py` — Structured logging with UTF-8 Windows support

#### 3. Database Layer (SQLite)
- `src/database/base.py` — SQLAlchemy engine, session factory, `init_db()`
- `src/database/models.py` — 11 ORM models: User, Conversation, Message, Execution, AgentRun, AgentMessage, DebateRound, ConsensusEvent, Source, Citation, Usage **(historical; current local schema has no User/Conversation/Message tables)**
- `src/database/schemas.py` — Pydantic request/response schemas for all API endpoints

#### 4. AI Provider Abstraction (5 providers)
- `src/providers/base.py` — Abstract `AIProvider` interface with `generate()` contract
- `src/providers/gemini_provider.py` — Google Gemini integration (2.0 Flash, 2.5 Pro)
- `src/providers/groq_provider.py` — Groq fast inference (LLaMA 3.x)
- `src/providers/cerebras_provider.py` — Cerebras ultra-fast inference (LLaMA 3.3 70b, OpenAI-compatible API)
- `src/providers/openrouter_provider.py` — OpenRouter multi-model aggregation (LLaMA, Mistral, Gemma free tiers)
- `src/providers/huggingface_provider.py` — Hugging Face Inference API (LLaMA 3, Mistral, Phi-3)
- `src/providers/router.py` — Model Router: selects best provider/model per agent role; enforces minimum 3 live providers

#### 5. Agent System (4 MVP agents)
- `src/agents/base_agent.py` — BaseAgent with structured JSON output parsing, provider abstraction, debate lifecycle
- `src/agents/solver.py` — Independent problem-solving with reasoning and evidence
- `src/agents/researcher.py` — Evidence gathering with web search integration
- `src/agents/critic.py` — Adversarial verification, echo chamber prevention
- `src/agents/synthesizer.py` — Final answer synthesis from team consensus

#### 6. Orchestration Engine
- `src/orchestration/orchestrator.py` — Main execution pipeline: Plan → Team → Solve → Debate → Consensus → Synthesize
- `src/orchestration/planner.py` — LLM-based problem classifier (type, complexity, team composition)
- `src/orchestration/agent_manager.py` — Agent creation with provider rotation for diversity
- `src/orchestration/consensus.py` — Multi-factor consensus scoring (agreement, confidence, evidence, contradictions, new-info rate)
- `src/orchestration/debate.py` — Parallel cross-agent debate rounds
- `src/orchestration/budget_controller.py` — Time/token/agent/search budget enforcement
- `src/orchestration/workspace.py` — In-memory event bus (publish/subscribe per execution)

#### 7. Research Engine
- `src/research/search.py` — Web search via Tavily API with graceful fallback
- `src/research/citation_manager.py` — Source deduplication and formatting

#### 8. API Layer
- `src/api/auth.py` — POST `/api/auth/signup`, POST `/api/auth/login`, GET `/api/auth/me` **(historical; deleted by D8)**
- `src/api/conversations.py` — GET/DELETE `/api/conversations/`, GET `/api/conversations/{id}` **(historical; deleted by D8)**
- `src/api/executions.py` — POST `/api/executions/`, GET `/api/executions/{id}`, WebSocket `/ws/{id}` **(the current file exists with the local-only WebSocket at `/api/executions/ws/{execution_id}`; it is desktop/dev history only, while web uses `POST /api/run` SSE)**

#### 9. Frontend (Single-Page App served by FastAPI)
- `src/static/index.html` — Auth views, chat interface, execution progress workspace, conversation sidebar **(historical; `src/static/` no longer exists)**
- `src/static/css/styles.css` — Premium dark-mode design system (glassmorphism, gradients, micro-animations, Inter + JetBrains Mono fonts) **(historical)**
- `src/static/js/app.js` — Auth flow, chat, WebSocket progress, workspace UI, time budget selector **(historical)**

#### 10. Application Entry
- `src/main.py` — FastAPI app mounting all routers, CORS, static files, database init **(current file exists; web mode now skips database init and static file serving depends on configuration)**

### Historical verification results (pre-D8)

| Test | Status |
|---|---|
| Server starts | ✅ Running on http://localhost:8000 |
| Health check | ✅ `{"status":"healthy"}` |
| Frontend serves | ✅ HTML/CSS/JS at `/` |
| Signup API | ✅ User created, JWT returned **(historical; no signup or JWT exists)** |
| Login API | ✅ Authentication works **(historical)** |
| `/me` API | ✅ Returns user profile **(historical)** |
| Conversations API | ✅ List/detail/delete **(historical; deleted)** |
| Database auto-init | ✅ `assembly.db` created **(current: desktop/dev SQLite only; web has no database)** |

### Historical pending list (superseded)

The items below were the Phase-1 backlog. They are not the current roadmap.

- [ ] Add API keys to `.env` (GEMINI_API_KEY, GROQ_API_KEY, CEREBRAS_API_KEY, OPENROUTER_API_KEY, HUGGINGFACE_API_KEY — minimum 3 required)
- [ ] End-to-end execution test (ask question → get AI answer)
- [ ] Add Tavily API key for web search capability
- [ ] Add Google OAuth **(not planned: D8 has no accounts or OAuth)**
- [ ] Add rate limiting and cost tracking **(current: per-IP limits, concurrency caps, and provider quota tracking exist)**
- [ ] Migrate frontend to Next.js + TypeScript **(done)**

### Historical audit fixes applied

These fixes were made during the early scaffold and are kept as history. They are not a statement that the old auth architecture is still present.

#### Fix A — Robust JSON Parsing (`base_agent.py`) ✅
- **Problem:** `_parse_response` used fragile `split("```json")` string splitting. Failed on raw JSON, non-standard code fences, or JSON embedded in text.
- **Fix:** Replaced with `_extract_json()` — a regex + brace-depth-tracking extractor that strips any markdown fence, finds the first `{`, walks forward tracking nested braces/string escapes to find the matching `}`. Falls back gracefully with logging.

#### Fix B — Agent ID Referential Integrity (`base_agent.py`, `solver.py`, `critic.py`, `researcher.py`) ✅
- **Problem:** LLMs were expected to output exact `agent_id` strings in `supports`/`disagrees_with` arrays but prompts never listed the valid IDs, and no validation existed to filter hallucinated ones.
- **Fix:** (1) `critique()` now passes `valid_agent_ids` list in context. (2) All three agent critique prompts (solver, critic, researcher) now explicitly list valid IDs with "You MUST use ONLY these exact IDs". (3) Post-parse validation in `critique()` strips any IDs not in the valid set.

#### Fix C — Context Window Compression (`debate.py`) ✅
- **Problem:** Every debate round fed the full position, reasoning, and evidence of all other agents to each agent — O(N²) context growth caused token cost spikes and potential overflows on small-context models.
- **Fix:** Added `_compress_outputs()` to `DebateManager` which creates truncated copies before passing to critique: positions capped at 1500 chars, evidence at 3 items, reasoning at 500 chars, uncertainties at 2 items. Raw content is stripped. Original outputs remain intact for consensus evaluation.

#### Fix D — Silent Failure Handling (`debate.py`, `consensus.py`) ✅
- **Problem:** When an API call failed during debate, the agent's previous output was silently re-inserted. This made the agent look "stubborn" (unchanged position), artificially lowering `new_info_rate` and prematurely triggering consensus finalization.
- **Fix:** (1) `DebateManager` now tags failed agent outputs with `_failed_round` attribute. (2) `ConsensusEngine._calculate_new_information_rate()` now accepts `round_number` and excludes any agent whose `_failed_round` matches the current round from the stabilization calculation, with a warning log.

#### Fix E — Token Tracking (`base_agent.py`, `orchestrator.py`) ✅
- **Problem:** `total_tokens` was initialized to 0 in `orchestrator.py` but never updated. Providers already reported token counts in `ProviderResponse`, but the data was never propagated.
- **Fix:** (1) Added `tokens_used` field to `AgentOutput` dataclass. (2) `BaseAgent.run()` now copies `response.total_tokens` into the output. (3) `Orchestrator.execute()` now aggregates tokens after each phase (independent solve, each debate round, synthesis) and feeds them to `BudgetController.record_tokens()` for real cost/budget enforcement.
