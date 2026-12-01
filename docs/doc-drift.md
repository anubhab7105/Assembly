# Documentation drift (rechecked 2026-12-01; #16 resolved)

Statements in tracked documentation that contradict the current code or the
current PRD ([`docs/PRD.md`](PRD.md), v1.4, 2026-11-28). Re-verified against
`src/`, `frontend/`, and `bench/` at this date: there is no `src/api/auth.py`,
no `src/core/security.py`, no `get_current_user`, and no `User` table; web runs
are stateless SSE in `src/api/run.py`.

Each entry stays listed until the source is actually corrected. Items owned by
another issue are listed separately so they are not silently dropped or
duplicated.

## Open — owned by #18 (benchmark)

- `docs/PRD.md:101` (§7.1) and `docs/WORKFLOW.md:104` (§4) — per-tier call bands are still estimates ("to be measured" / "replace with measured numbers"). A small real pilot now exists in `bench/results/` (`graded_pilot-*.csv`: 10 + 5 + 1 rows, all recorded live with `verification_status=verified`), but it is not the 30–50 question benchmark the PRD targets, `bench/pilot_questions.jsonl` still carries `NEEDS HUMAN VERIFICATION` markers, and `bench/results/pilot-assembly.jsonl` records errors on all five runs. Keep the "estimated" labels until #18 lands a full graded benchmark. Do not describe the pilot as a benchmark result.

## Resolved in this PR

- **#82 encryption wording.** The browser vault now encrypts saved keys
  (`frontend/src/lib/key-vault.ts`: AES-256-GCM, PBKDF2-HMAC-SHA-256, 600,000
  iterations, `assembly_keys_encrypted_v3`), and Settings has create/unlock/lock
  UI. Corrected in `README.md`, `docs/architecture.md`,
  `docs/security.md`, `docs/privacy.md`, `docs/PRD.md`, `docs/WORKFLOW.md`,
  `docs/TECH_STACK.md`, `docs/threat-model.md`, `docs/windows-release.md`, the
  consent copy in `frontend/src/lib/privacy-notice.ts`, and the public privacy
  page. This item previously read "not encrypted at rest / tracked in #82".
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

## Known gaps in this file

- External `http(s)` links were not fetched; only relative links were checked.
- GitHub issue status for #16, #18, #19, #82, #85, #92, #93 cannot be verified
  from the repository. Ownership labels here follow the issue scope, not a live
  issue lookup.

## Resolved — public copy, privacy, and local-first product (2026-12-01)

- Reconciled the public site, setup guide, homepage FAQ, hero/rotating feature
  labels, metadata, and footer with the hosted-introduction/local-workspace
  architecture. Optional `APP_MODE=web` remains documented as an optional
  self-hosted backend; the Tauri shell is explicitly experimental.
- Corrected key vault copy to AES-256-GCM with PBKDF2-HMAC-SHA-256 at 600,000
  iterations, passphrase create/unlock/lock, IndexedDB plus localStorage
  fallback, legacy-plaintext migration/cleanup caveat, lost-passphrase limit,
  and same-origin JavaScript access while unlocked. Corrected the distinction
  between encrypted credentials and unencrypted browser history/settings.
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
