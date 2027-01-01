# Assembly frontend

Next.js + React + TypeScript + Tailwind frontend for Assembly. It renders the
hosted introduction pages and the local investigation workspace, and talks to
the FastAPI backend in the repository root.

For the project overview, supported setup path, and test workflow, start with
the [root README](../README.md). This file covers only frontend-specific work.

## Prerequisites

- Node.js 20.9.0 or newer and npm (Next.js minimum). For contributor checks, use
  Node.js 22.22.2+ on the 22.x line, matching CI's Node.js 22 and the locked test dependencies
- A running backend at `http://localhost:8000` (see the root README)

## Setup

```bash
cd frontend
npm ci --legacy-peer-deps
```

`--legacy-peer-deps` is required by the current dependency tree; `npm ci` alone
can fail on peer resolution.

Create `frontend/.env.local` if you need to point at a non-default backend:

```bash
NEXT_PUBLIC_API_URL=http://localhost:8000
```

Use the base URL without a trailing slash. The default already targets local
FastAPI.

## Local workspace

Non-public routes redirect to the setup guide unless the local workspace flag is
set (see `src/components/layout-wrapper.tsx`):

```bash
# macOS / Linux
NEXT_PUBLIC_ASSEMBLY_LOCAL=true npm run dev

# Windows PowerShell
$env:NEXT_PUBLIC_ASSEMBLY_LOCAL = "true"
npm run dev
```

Open <http://localhost:3000/chat>. Without the flag, `/chat` and the other
workspace routes are not reachable.

`next dev` writes and re-adds the generated block in `AGENTS.md`. Leave that
block in your commits so the tree stays clean.

## Routes

| Route | Purpose |
|---|---|
| `/` | Hosted introduction |
| `/get-started` | Local setup guide opened by "Start an investigation" |
| `/chat` | Investigation workspace (requires the local flag) |
| `/settings` | Provider keys, key vault, privacy and preferences |
| `/history` | Saved browser history |
| `/models` | Model catalog and selection |
| `/executions` | Execution records |
| `/privacy`, `/terms`, `/cookies` | Policy pages |
| `/science` | Design notes |
| `/styleguide` | Internal UI reference |

## Key vault

New provider keys are stored locally in the browser profile by
`src/lib/key-vault.ts`, using IndexedDB with a localStorage fallback. New
records are not encrypted by default and do not require a passphrase; protect
the browser profile/OS account because same-origin JavaScript can read saved
keys. In Settings the user can add a passphrase
(`src/components/key-protection.tsx`), which encrypts the saved keys.
Each tab is then unlocked separately until it is locked, refreshed or closed,
and same-origin JavaScript can still read the keys while they are unlocked.
Existing encrypted v3/v2 records can be migrated once with the previous
passphrase or forgotten and re-added. See [`docs/privacy.md`](../docs/privacy.md)
and the consent copy in `src/lib/privacy-notice.ts`.

## Checks

```bash
npm run lint
npx tsc --noEmit          # there is no npm typecheck script
npm test                  # Vitest (storage config)
npx playwright install --with-deps chromium
npx playwright test       # end-to-end
npm run build             # static export
npm run audit:high        # production dependency audit gate
npm run audit:test        # tests for the audit script
npm run security:csp:test # CSP policy test
```

There is no separate `npm run typecheck`; use `npx tsc --noEmit`.
For the full CI command list, including public-site and targeted component,
provider verification, and desktop authentication suites, see the
[contributor checks](../CONTRIBUTING.md#frontend-from-frontend).

## Related documentation

- [Contributor guide](../CONTRIBUTING.md)
- [Architecture](../docs/architecture.md)
- [CSP notes](../docs/csp.md)
- [Hosted web rehearsal runbook](../docs/hosted-rehearsal.md)
- [Privacy model](../docs/privacy.md)
