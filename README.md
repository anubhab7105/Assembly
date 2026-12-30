# Assembly

Assembly is an experimental multi-agent AI workspace. Give it a question and a time budget, and it coordinates a temporary team of AI agents that work independently, examine disagreements, and produce a synthesized answer with sources and uncertainty notes where available.

Assembly is a research project, not a promise of correctness. Multiple models can share the same blind spots, citations may be incomplete, and a confident-looking consensus can still be wrong.

## Technical writing

- [Assembly: An Experimental Multi-Agent AI Workspace for Independent Solving, Structured Disagreement, and Synthesis](https://assembly-ai.hashnode.dev/assembly-an-experimental-multi-agent-ai-workspace-for-independent-solving-structured-disagreement-and-synthesis) — an engineering overview of the project's architecture, orchestration workflow, model routing, consensus, debate, and development status.

## What Assembly does

A typical run goes through these stages:

1. **Plan:** estimate the task and choose agent roles for the available time and configured models.
2. **Solve independently:** selected agents work on the problem before seeing one another's answers.
3. **Compare and challenge:** Assembly scores agreement, evidence, confidence, contradictions, and new information. If useful, agents debate, research, or run an adversarial check.
4. **Synthesize:** the system combines the results into one answer and exposes remaining uncertainty.

Execution budgets currently include 3, 5, 10, and 15 minutes. Actual results depend on model availability, configured keys, quotas, latency, and the question.

## Who it is for

Assembly is for developers, researchers, and curious users who want to experiment with model diversity, structured debate, evidence checks, and multi-agent orchestration. It is also for contributors interested in Python APIs, frontend UX, provider integrations, testing, documentation, privacy, and reliability.

**Do not rely on Assembly as the sole source for medical, legal, financial, security-critical, emergency, or other high-stakes decisions.** Always independently verify important claims.

## Architecture at a glance

For a clickable, component-level view of the repository, explore the [interactive Assembly architecture diagram on GitDiagram](https://gitdiagram.com/anubhab7105/assembly). The preview below opens that diagram.

[![Interactive architecture diagram of Assembly](https://gitdiagram.com/anubhab7105/assembly/diagram.png)](https://gitdiagram.com/anubhab7105/assembly?utm_source=readme&utm_medium=picture)

The hosted website is an introduction to Assembly. The supported local workspace combines the Next.js frontend with a FastAPI backend started by the repository launcher; the optional stateless APP_MODE=web backend can still be self-hosted separately.

### Runtime execution flow

The diagram below follows a typical investigation from the user's question through independent agent work, evidence-based comparison, optional debate or research, and final synthesis. It complements the GitDiagram above: GitDiagram maps repository components, while this flowchart explains how a run moves through the system.

```mermaid
flowchart LR
    User[User] --> UI[Next.js / React UI]
    UI -->|REST + streamed run events| API[FastAPI API]
    API --> Preflight[Capacity and preflight checks]
    Preflight --> Orchestrator[Orchestration engine]
    Orchestrator --> Planner[Planner and role assignment]
    Planner --> Router[Model router]
    Router --> Catalog[models.yaml provider catalog]
    Router --> Providers[External model APIs]
    Orchestrator --> Solve[Independent agent responses]
    Solve --> Consensus[Consensus and evidence scoring]
    Consensus --> Debate[Debate / research / adversarial checks]
    Debate --> Consensus
    Consensus --> Synthesis[Synthesized answer + uncertainty]
    Synthesis --> UI

    classDef actor fill:#F1F5F9,stroke:#64748B,color:#1E293B,stroke-width:1.5px;
    classDef frontend fill:#F1EAFF,stroke:#8B5CF6,color:#3B1D6E,stroke-width:1.5px;
    classDef backend fill:#E8F2FF,stroke:#3B82F6,color:#153E75,stroke-width:1.5px;
    classDef orchestration fill:#F0EAFE,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px;
    classDef agents fill:#E6F7F5,stroke:#0F9D8A,color:#064E45,stroke-width:1.5px;
    classDef synthesis fill:#ECF8E8,stroke:#65A30D,color:#365314,stroke-width:1.5px;
    classDef external fill:#F1F3F5,stroke:#64748B,color:#1F2937,stroke-width:1.5px;

    class User actor
    class UI frontend
    class API,Preflight backend
    class Orchestrator,Planner,Router,Catalog orchestration
    class Solve agents
    class Consensus,Debate,Synthesis synthesis
    class Providers external
```

### Main components

- **Frontend:** Next.js, React, TypeScript, and Tailwind CSS under `frontend/`.
- **Backend:** FastAPI and Python under `src/`; the API exposes catalog, preflight, key-testing, and streamed run endpoints.
- **Orchestration:** planner, agent manager, model router, consensus, debate, research, and synthesis modules.
- **Configuration:** `models.yaml` is the source of truth for configured provider/model IDs, roles, families, and quota metadata.
- **Storage and key handling:** new Settings keys are stored locally in the browser profile using IndexedDB with a localStorage fallback. By default, Assembly does not encrypt these records or require a passphrase. Anyone with access to the browser profile/OS account or same-origin JavaScript (including injected code in an XSS incident) may be able to read saved keys. You can add a passphrase in Settings to encrypt them. Each tab is then unlocked separately until it is locked, refreshed or closed, and a script that can read the page can still read the keys while they are unlocked. Vaults encrypted by older versions can be migrated once using the previous passphrase, or forgotten and re-added. Preflight and run requests send all saved model-provider keys to the configured backend, independently of model selection; a key-test request sends only the provider key being tested. A saved Tavily key is sent with a run request only when Web Sources is active. When the Researcher role performs a search, the full investigation question may be sent to providers used by the active SearchRouter (Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo). Research is conditional, providers can fail, and a run may return no external sources. The application uses submitted keys transiently and does not write them to its database or disk. Application logs record metadata and query lengths, not raw request bodies, search-query text or key values; hosting platforms may keep their own operational logs. The experimental desktop app blocks key management in Settings and Models until [#93](https://github.com/anubhab7105/Assembly/issues/93); the Windows Credential Manager adapter is not the primary key store. Local SQLite is used for separate desktop/development execution history.
- **Desktop:** the Tauri app under `desktop/` is **experimental and not independently supported**. It packages the Next.js export and the backend sidecar, but key management is blocked in its Settings and Models screens (the native key commands still exist), and keyring, sidecar/IPC, and release verification work is incomplete. Use the web frontend plus FastAPI backend described below.

> **Desktop status:** experimental and not independently supported. Do not treat the Tauri build as a working standalone product until the Windows release gate in [#19](https://github.com/anubhab7105/Assembly/issues/19) is met. See [the Windows release guide](docs/windows-release.md).

## Hosted site and local workspace

The hosted website is the public introduction to Assembly. The interactive investigation workspace is intended to run on the user's own machine. Selecting **Start an investigation** on the hosted site opens the local setup guide rather than starting a hosted run. The local launcher starts the FastAPI backend and frontend together, then opens the chat workspace at `http://127.0.0.1:3000/chat`.

## Quick start

### Prerequisites

Install the following before starting Assembly:

- Python 3.11 or newer
- Node.js 20.9.0 or newer (npm is included)
- Git

### 1. Clone the repository

```bash
git clone https://github.com/anubhab7105/Assembly.git
cd Assembly
```

### 2. Start the local workspace

The local launcher prepares the development environment automatically. On first launch, it:

- Creates a project-local `.venv`.
- Installs Python dependencies from `requirements.txt`.
- Installs frontend dependencies using `npm ci --legacy-peer-deps`.
- Applies database migrations.
- Starts the FastAPI backend and Next.js frontend together.

**Windows (PowerShell or Command Prompt):**

Double-click `start_assembly.bat`, or run:

```powershell
.\start_assembly.bat
```

**macOS / Linux:**

```bash
./start_assembly.sh
```

The launcher checks dependency manifests and refreshes installations when they change. Setup failures stop the launch and display an error.

This launcher runs the local web workspace; it is not a standalone Tauri desktop installer. The Tauri application remains experimental and is not independently supported.

Once both services are ready, Assembly opens the local chat workspace:

- **Chat:** http://127.0.0.1:3000/chat
- **API documentation:** http://127.0.0.1:8000/docs

Keep the launcher terminal open while using Assembly. Press `Ctrl+C` in that terminal to stop the local services.

### 3. Configure model access

Assembly follows a **Bring Your Own Keys (BYOK)** model. Open the application's Settings and add your model-provider API keys. Follow the readiness checks shown there.

A `.env` file and a manually generated `QUOTA_SALT` are not required for the normal local workspace setup.

Never commit API keys or use production credentials in test runs and screenshots. Provider names, model IDs, free quotas, and rate limits change frequently, so check the provider dashboard and `models.yaml` before relying on a configuration.

### Run tests

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full test and pull-request workflow.

Install development dependencies before running the Python test suite.

**Windows:**

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
.\.venv\Scripts\python.exe -m pytest
```

**macOS / Linux:**

```bash
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m pytest
```

**Frontend checks** (run from `frontend/`):

```bash
npm run lint
npx tsc --noEmit
npm test
npx playwright test
npm run build
npm run audit:high
```

## Current limitations

- **Experimental quality:** there is no claim that consensus is objectively correct or that the system has been validated for high-stakes use.
- **External dependencies:** model and search APIs can rate-limit, return errors, change models, or be unavailable. Free-tier terms and quotas are controlled by each provider.
- **Model diversity:** distinct families can reduce some shared failure modes, but they do not guarantee independent reasoning or factual accuracy.
- **Credential hygiene:** never commit API keys, paste them into issues, or include them in logs and screenshots. Browser-persisted keys should be treated as sensitive local data.
- **Desktop maturity:** the Tauri desktop app is experimental and not independently supported; keyring, sidecar/IPC, and release verification work is incomplete. Use the web path for supported local development.
- **Performance and test coverage:** large or long-running tasks can be slow; not every provider/model combination is exercised against live APIs in CI.

## Ways to contribute

You don't have to build a new agent to make Assembly better. High-impact contributions include:

- **Reliability:** improve retry/fallback behavior, cancellation, streaming, quota handling, and clear error messages.
- **Evaluation:** add offline tests, replay fixtures, reproducible benchmarks, and evidence-quality checks.
- **Provider support:** improve catalog validation and adapter behavior without hard-coding model IDs outside `models.yaml`.
- **UX and accessibility:** improve keyboard navigation, mobile layouts, progress visibility, onboarding, and privacy explanations.
- **Security and privacy:** strengthen key handling, redaction, safe defaults, dependency review, and threat-model documentation.
- **Docs and developer experience:** make setup clearer, reduce first-run friction, and add small reproducible examples.

The following starter tasks are individually scoped and have acceptance criteria in their issue descriptions. Before implementing any of them, follow the maintainer verification and assignment process in [CONTRIBUTING.md](CONTRIBUTING.md#issue-reporting-verification-assignment-and-claiming). Do not begin implementation or open a pull request until the issue is verified, the scope is approved, and GitHub shows it assigned to your account by a maintainer.

Found a legitimate bug, regression, documentation gap, or actionable improvement that is not already tracked? **Please create an issue in the GitHub Issues section.** Reporting a problem is a valued contribution, even when you do not plan to fix it yourself. You may express interest in working on an issue you create, but issue creation does not reserve it or authorize implementation. Maintainers must review and verify the report and explicitly assign it to you before you start. Suspected security vulnerabilities must be reported privately as described in [SECURITY.md](SECURITY.md), not through a public issue.

- **CI and API contracts:** [#70 — Fail CI when the generated execution event schema is stale](https://github.com/anubhab7105/Assembly/issues/70) — add an offline check that keeps the committed event schema aligned with the backend.
- **Developer experience:** [#71 — Test dev launcher cleanup when startup fails](https://github.com/anubhab7105/Assembly/issues/71) — add deterministic tests for child-process cleanup in the local web launcher.
- **Frontend reliability:** [#72 — Show a recoverable error when saved history cannot be loaded](https://github.com/anubhab7105/Assembly/issues/72) — distinguish storage failures from a genuinely empty history and allow retry.
- **Frontend testing:** [#73 — Test theme preference synchronization across browser tabs](https://github.com/anubhab7105/Assembly/issues/73) — cover the existing cross-tab storage-event behavior.
- **Local data safety:** [#74 — Reject oversized history imports before reading the file](https://github.com/anubhab7105/Assembly/issues/74) — enforce a reasonable file-size limit before parsing imports.
- **Accessibility:** [#75 — Announce offline connectivity changes to screen readers](https://github.com/anubhab7105/Assembly/issues/75) — expose the existing offline notice as a polite status message.

Issues labeled **good first issue** are intended as approachable newcomer tasks. **help wanted** identifies work where additional community contributions are especially welcome.

Whether you choose a listed starter task or report a new problem, wait for maintainer verification and assignment before doing implementation work. The project follows a one-active-issue-at-a-time contribution process; see [the contributor guide](CONTRIBUTING.md#active-issue-limits-and-fair-allocation) for details.

## Local web demo fallback

For normal local development, use the one-command launcher from the repository root:

- Windows: `start_assembly.bat`
- macOS / Linux: `./start_assembly.sh`

The launcher prepares dependencies and applies database migrations before delegating service startup and process management to `scripts/dev_web.py`.

For advanced development, you can also run the process manager directly after completing the bootstrap:

```powershell
.\.venv\Scripts\python.exe scripts\bootstrap_local.py
.\.venv\Scripts\python.exe scripts\dev_web.py
```

```bash
.venv/bin/python scripts/bootstrap_local.py
.venv/bin/python scripts/dev_web.py
```

The process manager reports both service URLs, waits for readiness, uses loopback defaults, checks port conflicts, and stops both processes on Ctrl+C.

For hosted demo readiness, timing measurements, safe failure scenarios, and the replay fallback, follow [the Hosted Web Rehearsal runbook](docs/hosted-rehearsal.md). A successful CI run does not replace the required real-host rehearsal.

## Project documentation

- [Contributor guide](CONTRIBUTING.md) — development setup, checks, and pull requests.
- [Security policy](SECURITY.md) — private vulnerability reporting and credential handling.
- [Code of Conduct](CODE_OF_CONDUCT.md) — community expectations and enforcement.
- [Documentation index](docs/README.md) — architecture and design notes.
- [Architecture detail](docs/architecture.md) — components, run pipeline, state, and storage boundaries.
- [Execution workflow](docs/WORKFLOW.md) — the intended run lifecycle.
- [Tech stack notes](docs/TECH_STACK.md) — implementation choices and historical design context.
- [Windows release guide](docs/windows-release.md) — experimental desktop build procedure (tracked by [#19](https://github.com/anubhab7105/Assembly/issues/19)).

⭐ **Support Assembly**

If you find Assembly useful or interesting, consider giving the repository a star. It helps signal interest in the project and makes it easier for others to discover.

## License

Assembly is distributed under the Apache License 2.0. See [LICENSE](LICENSE).
