# Assembly — Product Requirements Document

*Multi-Agent AI Consensus Platform · v1.4 · November 28, 2026 (corrected December 30, 2026) · Owner: Anubhab Das · Supersedes v1.3 (November 8, 2026)*

## Status key

| Status | Meaning |
| --- | --- |
| Done | Built as specified. |
| Done-different | Deliberately changed; cites the superseding decision ID. The old text stays quoted for traceability. |
| Deferred | Post-demo; not required for the demo or the web deploy. |
| Optional | Stretch; not required for demo or deploy. |
| Out of scope | Will not be built in this release. |

## 1. Summary

Assembly turns one question into a temporary team of AI agents. The agents solve the problem independently, challenge each other, verify evidence, and only converge when the evidence supports it. The user sees one thing: a final answer with sources, produced inside a time budget they chose (3, 5, 10 or 15 minutes).

**Core promise:** Ask once. Assembly builds a temporary expert team that researches, solves, challenges and verifies, then gives you the strongest answer it can within your time.

### What changed from v0.1

| Topic | v0.1 | v1.0 baseline |
| --- | --- | --- |
| Model access | OpenAI, Gemini, Groq, open-source | **Current configured catalog:** Gemini, Groq, Cerebras, OpenRouter, Mistral, NVIDIA, and Hugging Face. See `models.yaml`; only model access available under provider free tiers is in scope for this release. Catalog presence does not mean every provider or model offers free access or is currently routable. |
| Who supplies capacity | Unspecified (implied: the operator) | **BYOK: each user brings their own free API keys.** |
| Primary goal | General product launch | **Hackathon / competition demo first**, product later. |
| Platforms | Website | **Website + Windows app** from one codebase (v1.0; superseded, see section 9: the public website only introduces Assembly, investigations run in the local browser workspace, and the Windows app is experimental). |
| Agent independence | Different providers | Different **model families** (two providers serving the same Llama model are not independent). |
| Infrastructure | PostgreSQL, Redis, Kubernetes-style scale | **SQLite + in-memory event bus** for the demo; Postgres only for the hosted website (v1.0; superseded in v1.1 — no database for the stateless web backend, local SQLite for desktop and development, D8). Redis dropped from MVP. |
| Time tiers | Fixed agent counts | **Capacity-aware**: the plan adapts to the free quota the user's keys actually have. |
| Accounts (v1.1, D8) | Login + per-user server history (v1.0 FR-41) | **No accounts, no login, no per-user server history.** The browser workspace saves chat history in the browser (IndexedDB with a localStorage fallback). The stateless `APP_MODE=web` backend has no database. Desktop and development backends keep execution history and quota counters in local SQLite. |

## 2. Problem and core hypothesis

A single model answer is fast but has no built-in self-correction: a confident wrong answer looks identical to a confident right one. Asking several models and blending the outputs does not fix this; it averages unverified answers.

**Hypothesis to prove:** a temporary team that reasons independently, cross-examines, and verifies produces measurably better answers than the best single free model on the same question.

Everything in the MVP exists to test and demonstrate this one hypothesis.

## 3. Goals and success metrics

### 3.1 Goals (in priority order)

1. **Win a live demo.** A judge types a hard question, watches the team work, and gets a visibly better, sourced answer.
2. **Prove the hypothesis with numbers.** A small benchmark: Assembly vs. the best single free model.
3. **Cost the user nothing.** Every feature works on free-tier keys.
4. **Keep keys safe.** Submitted keys travel to the configured Assembly backend: over loopback in the local workspace and the desktop shell, or to a remote backend, which must be configured with HTTPS (section 10). Application code must not persist key values in its database or logs.

### 3.2 Metrics

| Metric | Target for demo |
| --- | --- |
| Win rate vs. best single free model on a 30–50 question set (blind rubric grading) | Above 60% win/tie-adjusted, with the method documented |
| Demo run completes without a provider error surfacing to the user | 100% over 10 rehearsal runs |
| Executions that finalize with consensus before the safety cutoff | Above 80% |
| Time overrun versus chosen budget | 0 (hard cutoff) |
| Calls per execution by tier (measured, not guessed) | Recorded and published in the benchmark report |
| Key leakage in logs, DB or crash reports | 0 occurrences (checked by a log-scan test) |

## 4. Non-goals (for this release)

- No paid models, no billing, no pricing tiers (monetization is deferred until real costs are measured).
- No manual team building. Model selection is picker-only (Auto is the default); the router still assigns models to roles by family and availability.
- No exposure of full agent chain-of-thought as a default (see Insight Mode, section 11.4, for a deliberate exception).
- No mobile app, no public API, no saved teams.
- No guarantee of correctness. The product states uncertainty when consensus is weak.

## 5. Users

**Primary (demo audience):** hackathon judges and mentors, who need to understand the value in under two minutes.

**Product users (later):** developers (debugging, architecture trade-offs), students (math and science explanations), researchers (multi-source questions).

**Assumption:** target users are technical enough to create a free API key from at least two providers. A guided key-setup wizard is therefore a core feature, not a nice-to-have.

## 6. Key product decisions

| # | Decision | Reason |
| --- | --- | --- |
| D1 | BYOK. Users supply their own provider keys; this release supports free-tier access only and excludes paid plans, paid-only models, and billing. | Assembly supplies no shared model capacity. Free-tier quotas and availability can change; paid provider access is out of scope for this release. |
| D2 | Use only catalogue models with a free-tier access path; catalog presence does not imply every provider or model is free or currently routable. | Keep the release within its free-tier-only/no-paid-models constraint and verify current free-tier quotas before treating a model as available. |
| D3 | Diversity is measured by **model family**, not provider. Different providers may serve models from the same family. | Family diversity can surface different perspectives, but does not guarantee independent reasoning or eliminate shared biases. |
| D4 | The supported workspace is local-first: the launcher starts the browser UI and FastAPI backend on the user's machine. A separately deployed stateless `APP_MODE=web` backend remains an optional configuration; it is not the public website's default experience. | Keeps the default orchestration and active request processing on the user's machine while preserving an opt-in self-hosted API path. |
| D5 | New saved keys are stored locally in browser IndexedDB with a localStorage fallback, by default without application-level encryption or a separate vault passphrase. Same-origin JavaScript or someone with access to the browser profile/OS account can read saved keys. The user can add a passphrase in Settings; Assembly then saves the keys only as ciphertext, in IndexedDB or the localStorage fallback, and same-origin JavaScript can still read them while they are unlocked. Existing passphrase-encrypted v3/v2 records have a one-time unlock-and-migrate path. Preflight/run requests send all saved model-provider keys; key tests send only the tested key; the optional Tavily key is sent only when Web Sources is active. | Removes the setup password from the default local-first workflow while documenting the resulting local-storage trust boundary and one-time migration for existing encrypted records. Users who want saved keys encrypted can add a passphrase (#186). |
| D6 | Capacity-aware planning. The orchestrator reads the user's available providers and quotas before choosing team size and rounds. | Free rate limits vary by account and change over time. |
| D7 | Time budget is a hard constraint with a safety cutoff. | Core feature; also protects the demo. |
| D8 | No Assembly accounts or login. Normal chat history/settings are browser-held; the optional hosted `APP_MODE=web` run API is stateless and does not persist web run content. Separate desktop/development execution-history routes can use local SQLite. | BYOK + privacy (no server-side user accounts or default web history) + simpler hosting. See consequences in section 8.4 and risks in section 14. |

## 7. Core user experience

1. **First run:** Key Setup wizard. The user adds provider keys that expose at least two model families (three recommended). Each key has a Test button. The app shows which model families are actually available.
2. **Ask:** the user types a question and picks a thinking time (3 / 5 / 10 / 15 min). Mode is Auto.
3. **Watch:** the Team Progress view shows active roles, a live consensus meter, disagreements found and resolved, sources being checked, and the countdown.
4. **Receive:** a final answer, a confidence statement, and the sources actually used.
5. **Return:** conversation history lists past questions and answers.

### 7.1 Time tiers (indicative, capacity-aware)

| Tier | Strategy | Estimated model calls (to be measured) |
| --- | --- | --- |
| 3 min | 2–3 agents, 1 critique round, fast synthesis | 8–12 |
| 5 min | 3–4 agents, 2 rounds, basic verification | 15–22 |
| 10 min | 4–5 agents, multiple rounds, web research | 25–40 |
| 15 min | 5–6 agents, deep research, adversarial verification | 40–60 |

If the user's keys cannot support the chosen tier (for example only two providers with small daily quotas), the app says so before starting and offers a smaller plan instead of failing mid-run.

## 8. Functional requirements

Priority: **M** = must for the demo, **S** = should, **C** = could.

### 8.1 Orchestration

| ID | Requirement | Pri |
| --- | --- | --- |
| FR-1 | Planner classifies each question (type, complexity, needs-research) and outputs a team plan. | M |
| FR-2 | Team always includes at least one Solver, one Critic and one Synthesizer; a Researcher is added when research is needed. | M |
| FR-3 | Stage 1: agents solve independently and cannot see each other's answers. | M |
| FR-4 | Agents return structured JSON: position, confidence, evidence, supports, disagrees\_with, remaining\_uncertainty. Output is schema-validated; one retry, then fallback model. | M |
| FR-5 | Debate rounds happen only while there is an open disagreement or missing evidence; each round must change something (resolve, add evidence, fix an error, or move confidence). | M |
| FR-6 | Consensus engine produces a score from agreement, confidence, evidence quality, contradictions and new-information rate. | M |
| FR-7 | Adversarial round: when agreement is high too early, one agent is told to assume the consensus is wrong and find the strongest counterargument. | M |
| FR-8 | Stopping rule: finalize on consensus above threshold with low new information, or at the safety threshold before the deadline. | M |
| FR-9 | If consensus is weak at the deadline, the final answer states what is uncertain instead of sounding confident. | M |
| FR-10 | Router assigns models by role and requires at least 2 available model families to start, with 3 recommended. Seven configured catalog families are not a per-run requirement; availability depends on usable keys, selected models, and current provider capacity. | M |
| FR-11 | Budget enforcement across time, tokens, agents, searches and per-provider quotas; this may be split across components (for example BudgetController and QuotaLimiter). | M |
| FR-12 | Context compression between rounds so cost does not grow quadratically with team size. | M |
| FR-13 | Provider failure triggers fallback to another family; a 429 triggers backoff and a quota cooldown for that key. | M |
| FR-14 | Coding mode with a shared artifact (code and tests) and security and performance reviewers. | Optional — Deferred post-demo (see note below). |

Note on FR-11: time/token/agent/search budgets live in `src/orchestration/budget_controller.py`; per-provider rpm/rpd/tpm quotas, cooldowns and fingerprints live in `src/providers/quota.py`; capacity planning reads both in `src/orchestration/capacity.py`.

Note on FR-14: the planner field `needs_code_execution` exists (`src/orchestration/planner.py`) but has no consumer; it is reserved for a future coding mode. No shared code/test artifact and no security/performance reviewers exist.

### 8.2 Research

| ID | Requirement | Pri |
| --- | --- | --- |
| FR-20 | Web search through a free search source with graceful fallback when quota is out. | M |
| FR-21 | Only sources actually used appear in the final answer, with numbered citations. | M |
| FR-22 | Source deduplication and a simple credibility ranking (official, academic, reputable media, other). | S |
| FR-23 | Optional free academic sources (arXiv, Semantic Scholar, Wikipedia) for research questions. | C |

### 8.3 Keys and providers (BYOK)

| ID | Requirement | Pri |
| --- | --- | --- |
| FR-30 | Key Setup wizard with per-provider instructions and a Test button. | M |
| FR-31 | The experimental desktop app stores new keys in Windows Credential Manager (`src/core/keystore.py`), never in its WebView profile or in files. Keys that an older build saved in the WebView profile stay there unused. The backend reads them for each preflight and run, and the page only learns which providers have one. The supported browser-based Settings flow stores keys in browser IndexedDB/localStorage, so do not claim that those keys are OS-protected. | M (the app is experimental and not released; see section 9) |
| FR-32 | New saved keys are stored locally in the browser profile by `frontend/src/lib/key-vault.ts`, using IndexedDB with a localStorage fallback. By default, new records are not encrypted by Assembly and do not require a user-created passphrase; anyone with access to the browser profile/OS account or same-origin JavaScript may be able to read them. The user can add a passphrase in Settings. Assembly then saves the keys only as ciphertext, in IndexedDB or the localStorage fallback (AES-256-GCM, encryption key derived with PBKDF2-HMAC-SHA-256, 600,000 iterations), Assembly never saves the passphrase, each tab is unlocked separately, and a change that can't be saved encrypted shows an error instead of saving readable text. Records encrypted by older versions are unlocked once with the previous passphrase and saved with or without one, with keeping a passphrase preselected, or can be forgotten and re-added. Preflight/run requests send all saved model-provider keys to the configured backend; a key test sends only the tested key; a saved Tavily key is sent only when Web Sources is active. The normal local API and optional stateless hosted API use submitted web keys transiently and do not persist them in an Assembly application database or on application disk. Hosting providers may process traffic and retain their own logs. | M |
| FR-33 | Keys are redacted from all logs, error messages and stored execution records. | M |
| FR-34 | Per-provider quota tracker (requests per minute and per day) that the planner reads. | M |
| FR-35 | Privacy notice per provider where free tiers may use inputs for model improvement (for example Gemini free tier). | M |
| FR-36 | Key health panel: valid, rate-limited, exhausted for today. | C (acceptance: per-key status is visible in Settings — see note below). |

FR-32 storage note: new keys are stored in the local browser profile through IndexedDB with a localStorage fallback and are not encrypted by Assembly unless the user adds a passphrase. Protect the OS account and browser profile; same-origin JavaScript can read saved keys while the workspace is active, or, with a passphrase, while they are unlocked. A passphrase can't be recovered, and it does not encrypt provider names, check results or key fingerprints. Existing encrypted v3/v2 records require a one-time unlock with the previous passphrase to migrate, or can be forgotten and re-added. Failed browser-storage deletion can leave a readable copy, even while the keys are locked, and older readable copies can remain in the browser's files, backups or snapshots. Preflight and run requests send all saved model-provider keys to the configured backend, regardless of model selection; key-test sends only the tested key. The optional Tavily key is included only when Web Sources is active. The supported local workspace sends requests to its local FastAPI backend; a remote API URL or optional stateless APP_MODE=web deployment changes that destination. The normal chat run is handled in memory; optional desktop/development execution-history routes can use local SQLite. Application logs record operational metadata rather than raw request bodies, full search queries, or key values; hosting providers may retain separate operational logs.

Note on FR-36: each provider card in Settings shows a per-key status (`unknown` / `valid` / `invalid` / `rate_limited` / `testing`, `frontend/src/components/keys-manager.tsx`) plus a family-readiness chip. There is no consolidated valid / rate-limited / exhausted-for-today panel with cooldown display.

### 8.4 Accounts and history (D8: no accounts anywhere)

| ID | Requirement | Pri |
| --- | --- | --- |
| FR-40 | Windows app: no login required; history stored on the user's machine. The History page uses the app's WebView profile, and the backend keeps its execution records in local SQLite. | M (the app is experimental and not released; see section 9) |
| FR-41 | Done-different (see D8). Old text, kept for traceability: "Website: sign up, login, Google OAuth, history per user." There is no signup, login, OAuth, or per-user server history; web history lives in the browser. | — |
| FR-42 | Conversation and execution history with final answer and sources: web UI history/settings in browser IndexedDB with localStorage fallback (`frontend/src/lib/storage.ts`, versioned Export/Import JSON); desktop and development execution history in local SQLite (`src/database/models.py`, endpoints in `src/api/executions.py` that web mode does not offer). | M |
| FR-43 | Copy or download the final answer as Markdown (`frontend/src/components/final-answer.tsx`). | Done |

D8 consequences, stated honestly: no cross-device sync. Web history lives in the browser (IndexedDB) and can be lost if site data is cleared, so Export/Import exists (`StorageService.exportJSON`/`importJSON` in `frontend/src/lib/storage.ts`). The desktop app's History page uses the app's WebView profile in the same way; its backend keeps execution records in a local SQLite file. Abuse control without accounts relies on per-IP rate limits, a server concurrency cap and origin checks (`src/core/rate_limit.py`, `src/api/run.py`, `src/main.py`).

## 9. Platforms

| Surface | Status | Where investigations run | What is stored |
| --- | --- | --- | --- |
| **Public website** | Live. Introduction, legal pages and the local setup guide. | Not here. Pages such as `/chat` only say that the workspace runs locally. | No investigation data. |
| **Local browser workspace** | Supported. `start_assembly.bat` or `start_assembly.sh` starts the Next.js frontend and the FastAPI backend (`APP_MODE=dev`) on the user's machine. | In the local backend. Chat streams each run from `POST /api/run` (SSE). | History, settings, usage and keys in the browser profile. Daily quota counters in local SQLite. Separate execution-history routes can save runs there too; chat does not use them. |
| **Remote backend** | Optional. The same FastAPI backend, deployed separately with `APP_MODE=web`, for a frontend that is set up to use it. | In the remote backend (`POST /api/run`, SSE). | The backend has no database and holds runs in memory only. History, settings, usage and keys stay in the browser profile. |
| **Windows app** | Experimental Tauri shell with the packaged frontend and a bundled Python backend. Not released and not independently supported. | Meant to run in the bundled local backend. | History, settings and usage in the app's WebView profile. Quota counters and execution records in local SQLite, as in the local workspace. Provider keys in Windows Credential Manager (FR-31). |

There is one frontend codebase and one backend codebase, and no accounts or login on any surface (D8). In a browser, saved keys are sent to the backend with preflight, key-test and run requests (FR-32). In the Windows app, the backend reads them from Windows Credential Manager (FR-31). The backend calls the providers the user has configured.

### 9.1 Release tracks

Neither track gates the public website or the supported local workspace.

| Track | Target | Release gate |
| --- | --- | --- |
| R1 — optional hosted workspace | A deployed frontend that shows the workspace + a remote stateless backend (`APP_MODE=web`, D8). This is not the public website, which runs no investigations. | The [hosted web rehearsal](hosted-rehearsal.md), before R1 is offered to users or used in a demo. |
| R2 — Windows desktop app | Tauri shell + bundled backend (separate release). | The open items below. R2 does not gate R1. |

R2 open pre-release items: the installers are unsigned, and no clean-VM install test has been recorded ([#19](https://github.com/anubhab7105/Assembly/issues/19)). The Tauri build does package the Next.js export and the backend sidecar under the Assembly name. See `docs/windows-release.md` for the build and checklist procedure.

Details and rationale are in the companion document TECH\_STACK.md.

## 10. Non-functional requirements

**Security and privacy**

- Keys never written to the database, logs, analytics or crash reports.
- No user accounts, no user login tokens, no per-user data on a server (D8). The stateless `APP_MODE=web` backend has no database; desktop and development backends use SQLite on the user's machine. The only tokens belong to the desktop shell: its per-launch local token (`X-Assembly-Token`, `src/main.py`) and the short-lived, single-use tickets made with it (`src/core/desktop_auth.py`). They only stop other local programs from calling the backend.
- The public website uses HTTPS, and the local workspace uses loopback HTTP. A remote backend must be configured with an `https://` URL; the frontend does not enforce it. Keys are sent per request in headers or body, never in URLs.
- Prompt-injection awareness: web content is treated as untrusted data, never as instructions to agents.
- Users are told which providers may retain or train on their inputs.

**Reliability**

- Any single provider can fail mid-run without failing the execution.
- Re-attach depends on the mode: desktop executions survive a WebSocket disconnect and can be re-attached (`after_seq` replay plus the `GET /{id}/events` REST fallback, `src/api/executions.py`); web `/api/run` SSE runs have no re-attach — a client disconnect cancels the run (`src/api/run.py`).
- Hard cutoff: the app never runs past the chosen time budget plus a short synthesis allowance.

**Performance**

- Parallel calls inside a round, limited by each provider's rate limit.
- First progress event within 3 seconds of submitting a question.

**Observability**

- Every call logs provider, model family, tokens, latency and outcome (never the key).

## 11. UX requirements

### 11.1 Chat screen

Question box, time selector (3 / 5 / 10 / 15), mode indicator (Auto), and a small capacity indicator showing how many providers are ready.

### 11.2 Team Progress view

Role list with plain-language activity, consensus percentage, open and resolved disagreements, sources checked, countdown timer. High-level only.

### 11.3 Answer view

Final answer, confidence statement, numbered sources, and a short "how this was verified" summary (for example "4 agents, 3 model families, 2 disagreements resolved").

### 11.4 Insight Mode (Optional)

Status: Optional — revisit after the benchmark and rehearsals.

What exists today: the executions view always shows a debate/progress timeline (open and resolved disagreements, sources checked, consensus trend, event log — `frontend/src/app/executions/page.tsx`). The off-by-default Insight Mode toggle is not built; there is no `Insight` control anywhere in `frontend/src/`.

### 11.5 Settings

Key management, provider health, privacy notices. Theme setting: Optional (the app ships one dark theme via Tailwind tokens in `frontend/src/app/globals.css`; no user-facing theme switch exists).

## 12. Hackathon plan

### 12.1 Scope tiers

**Must (demo-critical):** FR-1 to FR-13, FR-20, FR-21, FR-30 to FR-35, FR-40, FR-42, progress view, answer view, benchmark report.

**Should:** source ranking, optional hosted workspace R1 (no login, D8).

**Could:** coding mode (FR-14), academic search sources, key health panel consolidation (FR-36), Insight Mode toggle, theme setting.

### 12.2 Benchmark plan

- 30–50 questions across math and science, reasoning, coding and research-style questions, with known answers where possible.
- Baseline: the best single free model, run once per question. Second baseline: simple "ask 3 models and take the majority" to show that orchestration beats naive voting.
- Grading: automatic where answers are checkable; a fixed rubric for open questions; shuffle and hide system names when grading.
- Output: a one-page results slide (win rate, average consensus score, calls per tier, failure rate).

### 12.3 Demo script (target 3 minutes)

1. One-sentence pitch (the core promise).
2. Ask a question that single models often get wrong (chosen from benchmark failures).
3. Show the single-model answer for contrast.
4. Run Assembly on the 3-minute tier; narrate the progress view and the disagreement being resolved.
5. Show the final answer and sources.
6. Show the benchmark slide, then the key-security point for the setup in use. In the local workspace, saved keys go to the local backend. In the optional hosted workspace, they go to the remote backend. Either one uses each key only to call the provider it belongs to.

### 12.4 Demo fallback ladder

Climb down only when the rung above is not ready. Prerequisites are stated so nobody assumes a setup that does not exist.

1. **Optional hosted workspace (R1)** — but only if a full 5-minute run has been tested on the host (free hosts sleep and cap long requests; an untested deploy is not a demo plan). The public website is not this rung, because it runs no investigations.
2. **The supported local workspace on the demo laptop** (backend + frontend on localhost) — but only if the one-command start has been tested on that laptop: `start_assembly.bat` or `start_assembly.sh` in the repository root. Run it once before the demo, because the first start installs the dependencies.
3. **Windows app (R2)** — only if the R2 pre-release items in section 9.1 are done (branded installer built, clean-VM test recorded).
4. **Recorded replay** — always available as the last resort (`scripts/record_run.py`, `scripts/replay_run.py`).

Other safeguards, unchanged: keys from at least three providers loaded and tested the morning of the demo; pre-selected demo questions rehearsed at least 10 times.

## 13. Roadmap (relative; adjust once the deadline is known)

| Phase | Focus | Exit criteria |
| --- | --- | --- |
| 0 | Finish the existing MVP | Real keys added; one end-to-end run (question to sourced answer) works |
| 1 | Reliability and capacity | Quota tracker, 429 handling, distinct-family router, key redaction, log-scan test |
| 2 | Benchmark harness | Question set, baselines, grading script, first results |
| 3 | Frontend upgrade | Next.js + TypeScript + Tailwind; Key Setup wizard; progress view; answer view |
| 4 (track R2) | Windows app (separate release; not a gate for R1) | Branded shell (no `tauri-app` strings), backend sidecar bundled, keys in Credential Manager, installer builds, clean-VM install test recorded (`docs/windows-release.md`) |
| 5 | Demo polish | Replay fallback, rehearsals, slides |
| 6 (track R1) | Optional hosted workspace with a stateless `APP_MODE=web` backend (D8: no login, no server storage) | Per-request keys over HTTPS, deployment on a long-running free host, one full 5-minute run tested on the host |

## 14. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Free limits change or shrink | Plans stop fitting | Quota values are configuration, verified in each provider's dashboard; planner adapts |
| One provider's free tier retains or trains on inputs | Privacy concern | Per-provider notice; do not send sensitive data; local models as a later option |
| Same-family models give correlated errors | False consensus | Distinct-family rule; adversarial round |
| Free models are weaker than paid ones | Benchmark margin is small | Honest baselines; focus on verification wins; choose questions fairly |
| Free hosting sleeps or times out on long runs | Hosted demo (R1) fails | Demo from the local workspace; R1 is optional |
| Users find key setup too hard | Drop-off | Wizard with direct links and a Test button; two-provider minimum mode |
| Long runs and WebSocket drops | Lost progress | Desktop execution state stored; desktop client can re-attach (`after_seq` replay). Web SSE runs cancel on disconnect — use the replay fallback, not re-attach |
| No accounts means no server-side abuse identity (D8) | One IP can burn shared free-host resources | Per-IP rate limits, server concurrency cap, SSE/WebSocket origin checks (`src/core/rate_limit.py`, `src/api/run.py`, `src/main.py`) |
| Web history lives only in the browser (D8) | User clears site data and loses history | Export/Import JSON in Settings (`frontend/src/lib/storage.ts`); say so in the UI before the demo |

## 15. Open questions

1. **When is the hackathon deadline?** This decides which phases are cut.
2. **Does the competition require a hosted, publicly reachable site**, or is a local app plus a short website acceptable?
3. **Is a team working on this,** or is it one developer? This affects the scope of the benchmark and the frontend migration.
4. **Which question types will the judges see?** The benchmark and demo questions should match.

(Resolved in v1.1: Insight Mode approval — it is Optional; revisit after the benchmark and rehearsals.)

## 16. Companion documents

- **TECH\_STACK.md:** chosen technologies, the free model lineup and how to get each key, hosting, and key-security design.
- **WORKFLOW.md:** the execution pipeline step by step, state machine, consensus and stopping logic, failure handling, and the build workflow.

*Free-tier limits quoted in the companion documents come from third-party summaries checked in October 2026 and must be verified in each provider's own dashboard before the demo.*

## 17. Changelog

### v1.4 update — January 1, 2027

- Issue #93: FR-31 is built in the experimental desktop app. Its keys are in Windows Credential Manager, and section 9 says so. Key storage in the browser workspace (FR-32) hasn't changed.

### v1.4 corrections — December 30, 2026

- Issue #224: section 9 now separates the public website, the supported local browser workspace, the optional remote `APP_MODE=web` backend and the experimental Windows app. R1 means the optional hosted workspace, not the public website. The goals, security notes, demo plan, roadmap and risks use the same split.
- "No server-side storage in any mode" is corrected: the `APP_MODE=web` backend has no database, and desktop and development backends use local SQLite.
- The v1.4 key-vault description is marked as superseded by PR #156. FR-32 describes the current behaviour.
- No product behaviour changed, so the version stays v1.4.

### v1.4 — November 28, 2026

- Documentation sweep: correct the key-storage description to the implemented passphrase-derived AES-256-GCM browser vault (#82) in FR-32 and the storage note; narrow the §4 model-selection non-goal to picker-only selection with an Auto default; relabel the §1 v1.0 comparison column as a baseline; add superseded/historical banners to the v1.0 PRD, `docs/audit.md`, and `docs/project.md`. No product behaviour changed in this revision. *(Key storage superseded on December 6, 2026 by PR #156: new keys are saved in the browser profile as readable text by default. Since PR #243 (December 28, 2026), a passphrase added in Settings encrypts them. See FR-32.)*

### v1.3 — November 8, 2026

- Issue #48: align Settings, consent and public privacy copy with the verified web request path (browser → hosted backend over HTTPS → provider); disclose readable browser storage, the same-origin/XSS exposure, application-scoped non-persistence/logging behavior and separate hosting-provider logs. Clarify that desktop Settings currently uses WebView browser storage and loopback requests; the Windows Credential Manager adapter is not yet the primary Settings save path. Bump the consent notice to version 4 and disclose that failed browser-storage deletion can leave a key saved. Browser encryption work remains tracked in #82. *(Superseded in v1.4 by the passphrase-derived AES-256-GCM vault, which PR #156 replaced later.)*

### v1.2 — October 18, 2026

- Issue #36: clarify that persistent browser key storage is intentional (IndexedDB with localStorage fallback), document explicit user removal and browser-data deletion behavior, distinguish browser retention from request-scoped backend use, and bump the privacy acknowledgment version to 2. Desktop Credential Manager behavior remains a separate platform concern.

### v1.1 — October 10, 2026

- Status key added (Done, Done-different, Deferred, Optional, Out of scope).
- D8 added to the section 6 decisions table: no accounts, no login, no server-side storage in any mode. *(Corrected since: only the stateless `APP_MODE=web` backend has no database; desktop and development backends use local SQLite.)*
- FR-41 marked Done-different (superseded by D8); section 8.4 rewritten (FR-40 unchanged; FR-42 notes IndexedDB for web and SQLite for desktop; D8 consequences stated).
- Section 1 table: Accounts row added; Infrastructure row notes the v1.1 supersession.
- Section 9: release tracks added (R1 stateless website gates the web deploy; R2 Windows app is separate) with verified R2 pre-release items.
- Section 10: security notes the desktop-only local token; re-attach described per mode (desktop `after_seq` replay; web SSE disconnect cancels).
- FR-11 reworded (split across BudgetController and QuotaLimiter, with file locations).
- FR-14 set to Optional / Deferred; planner `needs_code_execution` noted as reserved with no consumer.
- Insight Mode (11.4) set to Optional with current-state note; removed from section 12.1 Should and section 15; decision recorded to revisit after benchmark and rehearsals.
- FR-36 priority set to Could with acceptance note (per-key status in Settings).
- Theme setting (11.5) marked Optional.
- Section 12.1 Should/Could lists updated (no login; demoted items moved to Could).
- Section 12.4 rewritten as a 4-rung demo fallback ladder with prerequisites (incl. the missing one-command local start as an action item).
- Section 13: Phase 4 marked track R2 and Phase 6 track R1 with per-track exit criteria.
- Section 14: abuse-without-accounts and browser-only-history risks added.
- Section 15: Insight Mode question resolved and removed; remaining questions renumbered.
- `docs/prd-gap-report.md` created for v1.1; `BUILD_PROMPTS.md` was not found in the repo (see decisions log for the intended Prompt 6.1/6.2/8.4 markings).
- Issue #21: FR-42 clarified browser vs desktop history and fallback storage; FR-43 marked Done because Markdown copy/download controls are implemented. Browser persistence and import failure contracts now have a dedicated Vitest suite wired into CI.

- Issue #27: Added bounded text-only file attachments for investigations (TXT/Markdown/CSV/JSON/log and source/config formats). Files are validated server-side, passed as untrusted prompt context, excluded from external search queries, and never persisted as content. Browser history keeps only attachment names, MIME metadata and byte sizes. See [File attachments](attachments.md). PDF/DOCX, images and OCR are deferred.
