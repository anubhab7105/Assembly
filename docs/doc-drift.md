# Documentation drift (rechecked 2027-01-01)

Statements in tracked documentation that contradict the current code or the
current PRD ([`docs/PRD.md`](PRD.md), v1.4). The 2027-01-01 review checked the
focused issues and PRs below against the current tree, including attachment
limits, security and deployment guidance, event and family gates, CI and
frontend requirements. Web runs remain stateless SSE in `src/api/run.py`.

Each entry stays listed until the source is actually corrected. Items owned by
another issue are listed separately so they are not silently dropped or
duplicated.

## Open — Markdown sweep

| Owner | Discrepancy in current main | Correction status |
|---|---|---|
| [#222](https://github.com/anubhab7105/Assembly/issues/222) | `attachments.md`, `privacy.md`, `architecture.md` and the Settings privacy notice still describe 5 files / 256 KiB / 384 KiB. Frontend and backend enforce 100 files, 10 MiB each and 50 MiB combined; prompt context is separately capped at 24,000 characters. | [PR #261](https://github.com/anubhab7105/Assembly/pull/261) open. Keep open until merged and wording rechecked. |
| [#225](https://github.com/anubhab7105/Assembly/issues/225) | `WORKFLOW.md` omits lifecycle/round events and says to continue with one family. `src/api/events.py` defines the event contract; `src/providers/router.py` blocks below two families, warns at two and is OK at three. | [PR #249](https://github.com/anubhab7105/Assembly/pull/249) open. Keep open until merged and checked. |
| [#226](https://github.com/anubhab7105/Assembly/issues/226) | The root README still lists closed #70–#75 as starter tasks. Contributor CI summaries and Node prerequisites differ from `.github/workflows/ci.yml` and the locked frontend tools. CI uses Node 22; the locked Vitest requires Node 22.12+ on the 22 line (Next alone requires 20.9+). | [PR #248](https://github.com/anubhab7105/Assembly/pull/248) open. Keep open until merged and checked. |

## Resolved — Markdown sweep (2027-01-01)

- **[#223](https://github.com/anubhab7105/Assembly/issues/223), [PR #231](https://github.com/anubhab7105/Assembly/pull/231) merged.** The threat model now marks the stdout/URL token exposure as mitigated while retaining local memory-access risk. Demo and slide wording distinguishes the Settings vault from the desktop keyring endpoint. The demo weights match `src/core/config.py` (0.30 / 0.20 / 0.25 / 0.15 / 0.10). The current vault supports an optional passphrase.
- **[#224](https://github.com/anubhab7105/Assembly/issues/224), [PR #255](https://github.com/anubhab7105/Assembly/pull/255) merged.** The PRD and `AGENTS.md` distinguish the public introduction, supported local workspace, optional stateless web backend and experimental desktop shell. The PRD labels superseded key-vault history and distinguishes local SQLite from web mode. `csp.md` uses the canonical origin from `frontend/src/lib/public-site.ts` and distinguishes SSE from desktop/dev WebSockets.

## Open — owned by #18 (benchmark)

- `docs/PRD.md:101` (§7.1) and `docs/WORKFLOW.md:104` (§4) — per-tier call bands are still estimates ("to be measured" / "replace with measured numbers"). A small real pilot now exists in `bench/results/` (`graded_pilot-*.csv`: 10 + 5 + 1 rows, all recorded live with `verification_status=verified`), but it is not the 30–50 question benchmark the PRD targets, `bench/pilot_questions.jsonl` still carries `NEEDS HUMAN VERIFICATION` markers, and `bench/results/pilot-assembly.jsonl` records errors on all five runs. Keep the "estimated" labels until #18 lands a full graded benchmark. Do not describe the pilot as a benchmark result.

## Previously resolved — historical sweep

- **#82 encryption wording (historical — superseded by [PR #156](https://github.com/anubhab7105/Assembly/pull/156), aligned in #199).**
  On 2026-12-01, docs and UI were updated for the earlier #82 passphrase-derived
  AES-256-GCM vault (`assembly_keys_encrypted_v3`) and create/unlock/lock
  Settings UI. **PR #156** later superseded that policy: newly saved provider
  and search keys are stored locally in the browser profile using IndexedDB with
  a `localStorage` fallback, without application-level encryption or a vault
  passphrase (`frontend/src/lib/key-vault.ts`). Existing passphrase-encrypted
  v3/v2 records retain a one-time migration path with the previous passphrase (or
  can be forgotten and re-added); browser-profile/OS-account access and
  same-origin JavaScript remain active exposure boundaries. The 2026-12-26
  decision for [#186](https://github.com/anubhab7105/Assembly/issues/186) keeps
  readable text as the default and adds an optional passphrase in Settings that
  encrypts saved keys (see [decisions.md](decisions.md)).
- **`docs/Assembly — Product Requirements Document v1.0.md`** — added a
  superseded banner pointing at `docs/PRD.md` v1.4 (2026-11-28). (The old note here said
  "Superseded by PRD v1.1", which is also out of date.)
- **`docs/audit.md`** — added a historical-snapshot banner (2026-10-08, pre-D8).
- **`docs/project.md`** — added a historical Phase-1 banner.
- **`docs/PRD.md:65`** — the non-goal now says "No manual team building; model
  selection is picker-only (Auto default), and the router still assigns by role
  and family", matching `frontend/src/components/model-picker.tsx` and
  `model_selection` in `src/database/schemas.py`.
- **Benchmark path typo** — the synthetic report is
  `bench/results/demo/REPORT.md`, not `bench/results/REPORT.md`. `demo/README.md`
  marks it SYNTHETIC and forbids quoting its numbers.
- **`docs/prd-gap-report.md:12`** — claimed there was no user-facing theme
  switch; `frontend/src/components/theme-toggle.tsx` and its tests exist.
- **`docs/progress.md`** — `file:///Users/piyushbarua/...` links pointed at one
  contributor's machine. Converted to plain code text; the log entries remain.
- **`docs/live-test-report.md`** and **`docs/early-finish-analysis.md`** — added
  point-in-time notes so they are not read as current state.
- **#16 stateless-web rewrite.** `docs/threat-model.md` and `docs/project.md`
  were rewritten against the current code on 2026-12-01. Current-state claims of
  web signup/login, JWT sessions, email/password accounts, `src/api/auth.py`,
  `src/core/security.py`, and per-user server history were removed or labelled
  historical; the threat model now covers the stateless `POST /api/run` SSE path,
  verified routes/limits, Origin checks, and the desktop local token. The old
  Phase-1 material in `docs/project.md` is retained under a historical banner.

## Historical — no action

- `docs/progress.md` and `docs/decisions.md` are append-only logs. Old entries
  describe the tree as it was; they are not rewritten.
- `docs/project.md` Phase-1 entries and `docs/audit.md` findings are kept as
  history behind their banners.
- `bench/results/demo/` is synthetic by design and already labelled.

## Historical verification limits

- External `http(s)` links were not fetched; only relative links were checked.
- Earlier reviews could not verify GitHub issue status from the repository
  alone. The 2027-01-01 review checked the focused issues and PRs listed above.

## Resolved — public copy, privacy, and local-first product (2026-12-01; key-storage wording superseded by PR #156)

- Reconciled the public site, setup guide, homepage FAQ, hero/rotating feature
  labels, metadata, and footer with the hosted-introduction/local-workspace
  architecture. Optional `APP_MODE=web` remains documented as an optional
  self-hosted backend; the Tauri shell is explicitly experimental.
- *(Historical — superseded by PR #156, aligned in #199)* On 2026-12-01, key
  vault copy described the earlier AES-256-GCM / PBKDF2-HMAC-SHA-256 (600,000
  iterations) passphrase create/unlock/lock flow. Under PR #156, newly saved
  keys were stored in IndexedDB with a `localStorage` fallback without
  application-level encryption or a passphrase, and passphrase prompts applied
  only to one-time migration of legacy v3/v2 encrypted records. #186 later
  added an optional passphrase.

## Resolved — passwordless key-storage alignment (2026-12-17, #199)

- Aligned remaining active documentation and frontend UI copy (`AGENTS.md`,
  `desktop/README.md`, `frontend/src/components/assembly-control-draggable-list.tsx`,
  `frontend/src/app/cookies/page.tsx`, `frontend/src/app/models/page.tsx`,
  `frontend/src/lib/provider-verification-scheduler.ts`, `docs/architecture.md`,
  `docs/PRD.md`, `docs/TECH_STACK.md`, `docs/WORKFLOW.md`,
  `docs/hosted-rehearsal.md`, `docs/doc-drift.md`, and `docs/README.md`) with
  the passwordless IndexedDB/`localStorage` storage and legacy v3/v2 migration
  behavior introduced in PR #156, while clarifying that the experimental Tauri
  shell does not yet integrate the web Settings flow or use Windows Credential
  Manager as its primary Settings store. The policy reassessment in #186 was
  separate. Its decision is in [decisions.md](decisions.md), 2026-12-26.
- Corrected request-path disclosures: preflight/run send all saved model keys,
  key tests send the tested key, and Tavily is attached only when Web Sources
  is active. Full investigation questions may be sent to active search
  providers during conditional research. Application and hosting logs are
  distinguished.
- Updated the cookie notice to a single informational Dismiss action. Existing
  `accepted` and `rejected` values remain recognized so existing browser
  storage continues to suppress the banner. The policy distinguishes cookies,
  IndexedDB, localStorage, provider processing, and hosting logs.
- Aligned provider and family statements with `models.yaml`, the two-family
  minimum and three-family recommendation, the four implemented agent roles,
  deferred coding mode, and heuristic (not calibrated) consensus.
- Reviewed the science references against DOI/arXiv/publisher/proceedings
  records, corrected venue/preprint dates and summaries, and removed the
  cloud-edge microservices paper because it does not support this page's
  multi-agent LLM collaboration topic.

## Remaining items outside this change

- The live Vercel routes could not be independently rendered in the browsing
  environment; the public page audit was performed against the current
  repository source. Re-check the deployed pages after a future approved
  deployment.
- The legal wording still requires review by qualified counsel, particularly
  the existing governing-law, jurisdiction, and limitation-of-liability
  provisions and any India DPDP/GDPR applicability. This PR does not claim
  statutory compliance.
- The experimental Tauri shell is not validated as a supported desktop
  release. Do not advertise it as released until its UI, key storage, packaging,
  and platform checks are completed.
- The benchmark targets and estimates tracked by issue #18 remain open; this
  documentation change does not validate product accuracy or comparative
  performance.
