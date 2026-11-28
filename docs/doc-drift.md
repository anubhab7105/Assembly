# Documentation drift (rechecked 2026-11-28)

Statements in tracked documentation that contradict the current code or the
current PRD ([`docs/PRD.md`](PRD.md), v1.4, 2026-11-28). Re-verified against
`src/`, `frontend/`, and `bench/` at this date: there is no `src/api/auth.py`,
no `src/core/security.py`, no `get_current_user`, and no `User` table; web runs
are stateless SSE in `src/api/run.py`.

Each entry stays listed until the source is actually corrected. Items owned by
another issue are listed separately so they are not silently dropped or
duplicated.

## Open — owned by #16 (auth / threat model)

The following still describe a login system that no longer exists. They are not
corrected here to avoid overlapping with #16.

- `docs/threat-model.md:15` — "**JWT secret key** | Signs all user sessions in web mode". There are no user sessions; re-scope to the desktop per-launch token (`X-Assembly-Token`, `src/main.py`) or mark historical.
- `docs/threat-model.md:18` — "**User account credentials** | Email + bcrypt-hashed passwords in the database". No user table exists.
- `docs/threat-model.md:30,34` — the data-flow diagram still shows web JWT authentication and a user database. Redraw for stateless SSE plus desktop-only local authentication.
- `docs/threat-model.md:49` — "TB1 Internet to FastAPI: CORS + JWT (web)". Should be CORS, per-IP rate limits, and origin checks (`src/main.py`, `src/core/rate_limit.py`).
- `docs/threat-model.md:63,66-67` — S1 "Forged JWT", S4 "Replay of old session JWT", S5 "Brute-force login". There is no login and no session JWT to forge, replay, or brute-force.
- `docs/threat-model.md:93-94` — I3 "JWT token in WebSocket query string" and I4 "JWT secret dual-used as quota HMAC salt". WS auth is a first-message payload (`src/api/executions.py`); quota uses a dedicated salt.
- `docs/threat-model.md:116` — E1 "dev auth bypass … `get_current_user_id` skips JWT". The function does not exist in `src/`.
- `docs/threat-model.md:133,135-136` — "Auth (web) | JWT HS256", "Authorization | user_id enforced", "Rate limiting | Per-IP + per-user". Should be: no web auth, no users, per-IP plus concurrency cap.
- `docs/threat-model.md:147-165` — GAP-1..GAP-4 notes cite `src/api/auth.py` and `src/core/security.py`, both deleted. Mark the notes historical and keep the still-valid mitigations.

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
