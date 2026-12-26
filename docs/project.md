# Project notes

> **Current architecture summary, verified 2026-12-01.** For product intent, see
> [`docs/PRD.md`](PRD.md); for the component map, see
> [`docs/architecture.md`](architecture.md). The original Phase-1 log remains
> below as a historical, pre-D8 record and is not current behaviour.

## Current public and supported workspace

| Area | Current behaviour |
|---|---|
| Public website | The hosted Vercel site is an introduction, product overview, legal pages, and local setup guide. It does not host the default investigation workspace. |
| Supported workspace | Clone the repository and run `start_assembly.bat` or `start_assembly.sh`. The launcher bootstraps dependencies and starts the Next.js frontend and FastAPI backend together. |
| Orchestration and model calls | The local FastAPI backend runs planning, Solver/Researcher/Critic/Synthesizer orchestration, debate, heuristic consensus evaluation, and synthesis. Model inference is performed by external providers configured by the user. |
| Accounts | No Assembly registration, login, or user account is required. |
| BYOK | Users configure their own model-provider keys. A Tavily search key is optional. Provider availability, billing, and quotas are controlled by each provider. |
| Browser storage | The supported chat UI stores history, settings, usage information, and provider keys in IndexedDB with a localStorage fallback. By default, none of these browser-held records are encrypted by Assembly; browser-profile or same-origin script access can expose saved keys. A passphrase added in Settings encrypts the saved keys and nothing else. Vault records encrypted by older versions have a one-time migration path. |
| Active request data | The normal local chat path processes active investigations in FastAPI memory. Preflight/run requests include all saved model-provider keys; key tests send only the tested provider key. The optional Tavily key is included only when Web Sources is active. |
| Research | The active SearchRouter can try Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo in question-type-dependent order. It may fall back after failures or return no external sources. The full question may be used as the search query. |
| Optional hosted backend | `APP_MODE=web` remains supported for a separately deployed stateless FastAPI backend. It handles active runs in memory and does not create server-side web history. It is an optional self-hosted/remote configuration, not the default public website experience. |
| Experimental desktop | The Tauri shell under `desktop/` is experimental and not a released or independently supported product. The repository's regular launcher starts the browser-based local workspace, not a Tauri installer. |
| Other local persistence | Separate desktop/development execution-history API routes can use local SQLite. That database is not encrypted at rest by Assembly and is not the normal browser chat history store. |

### Key-vault details

`frontend/src/lib/key-vault.ts` stores new credentials locally in IndexedDB
with a localStorage fallback, by default without application-level encryption or a
user-created passphrase. Anyone with access to the browser profile/OS account
or same-origin JavaScript may be able to read saved keys. A passphrase added in
Settings encrypts the keys in both stores. Each tab is then unlocked separately
until it is locked, refreshed or closed, and same-origin JavaScript can still
read the keys while they are unlocked. Existing encrypted
v3/v2 vault records can be unlocked once with the previous passphrase and
migrated, or forgotten and re-added. The Windows Credential Manager adapter
is not yet the primary Settings save path.

### Product scope and implementation limits

The implemented core roles are Solver (independent problem-solving),
Researcher (evidence gathering when research runs), Critic (assumption and
weakness challenge), and Synthesizer (combines team outputs). The consensus
score is a heuristic based on agreement, confidence, evidence quality,
contradictions, and new information; it is not a calibrated probability.
Research is conditional and can fail or return no results. Distinct model
families do not guarantee absence of shared bias.

There is no dedicated coding mode, shared code/test artifact, or specialized
security/performance reviewer. Those items remain deferred/optional in the PRD;
domain-specific subjects can be posed as general-purpose investigations.

For the active model/provider catalog and family metadata, use `models.yaml`.
Seven configured model families do not mean seven are required for a run: the
gate requires at least two available families to start and recommends three.
Actual availability depends on valid keys, selected models, and current
provider capacity.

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
