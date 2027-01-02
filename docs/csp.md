# Frontend Content Security Policy

The authoritative production response-header policy is in `frontend/vercel.json`. Vercel applies it to every frontend route it serves. The local workspace does not send it; see [Local workspace](#local-workspace).

## Network allowlist

The browser-side Assembly client talks to one FastAPI backend origin, the one configured by `NEXT_PUBLIC_API_URL` (or the desktop runtime's `ASSEMBLY_API_URL`). Model-provider and search-provider requests are made by the backend; the browser does not need arbitrary provider origins in `connect-src`.

There are two ways to follow a run:

- **SSE:** chat sends `POST /api/run` and reads the progress from the response. The local workspace works this way, and so does a frontend with a remote `APP_MODE=web` backend. It is a normal HTTP request, so the `https://` entry covers it.
- **WebSocket:** `/api/executions/ws/{execution_id}` belongs to the separate desktop and development execution routes. A backend in `APP_MODE=web` rejects the handshake before it accepts the socket: the browser gets an HTTP 403, not close code 4004. So hosted web mode gets no progress from it.

The current allowlist includes:

- `https://assembly-backend.onrender.com` for FastAPI HTTP/SSE requests.
- `wss://assembly-backend.onrender.com`, the WebSocket form of the same origin. Hosted web mode does not need it, but `frontend/vercel.json` still lists it and the policy test expects it.
- `'self'` for same-origin requests.

The Render Blueprint names the web service `assembly-backend`. Confirm the exact public hostname shown in the Render dashboard before promoting this policy. If Render assigned a different hostname or the deployment uses a custom backend domain, update both entries in `frontend/vercel.json` and the expected values in `frontend/scripts/csp-policy.test.mjs`. Keep the HTTP and WebSocket origins exact; do not replace them with `https://*`, `wss://*`, or a broad provider allowlist.

The desktop app has its own Tauri CSP in `desktop/src-tauri/tauri.conf.json`; this Vercel policy applies to the hosted frontend.

## Script policy and the static-export exception

`unsafe-eval` has been removed from `script-src`. Assembly's own theme bootstrap is now served from `/theme-bootstrap.js`, a same-origin external asset, rather than an inline `next/script` block.

The policy retains one documented `'unsafe-inline'` exception in `script-src` because this frontend currently uses the Next.js App Router with `output: "export"`. The static App Router output contains framework-generated inline Flight payload scripts (for example, `self.__next_f.push(...)`) required for client hydration. Under the current static-export deployment model, those scripts do not receive a per-response nonce; removing `'unsafe-inline'` blocks hydration. A nonce-based CSP requires a request-time rendering/proxy architecture rather than this static-export setup. See the Next.js static-export discussion: https://github.com/vercel/next.js/discussions/54152.

This exception is not permission to add application-authored inline scripts. Keep application scripts in same-origin files. Revisit and remove the exception if Assembly migrates to a runtime architecture that can apply a fresh nonce to framework and application scripts on every response. Do not reintroduce `unsafe-eval`.

The existing `style-src 'unsafe-inline'`, image, and font directives are unchanged by this remediation; they should be assessed separately with evidence from the rendered UI.

## Local workspace

The launcher runs `next dev` (`scripts/dev_web.py`). Its pages carry no Content-Security-Policy and no X-Frame-Options, because only Vercel applies `frontend/vercel.json`.

The table shows what a script that runs on the page can do. It was measured with a test page on 26 December 2026 in Chromium 161, Firefox 162 and WebKit 27.

| Action | No policy (local workspace) | Hosted policy |
|---|---|---|
| Run as an inline script | Works | Works, because `script-src` allows `'unsafe-inline'` |
| Send data to another host with `fetch` | Works | Blocked, unless `connect-src` lists the host |
| Send data in an image request to any `https` host | Works | Works, because `img-src` allows `https:` |
| Load a script from another host | Works | Blocked |
| Use `eval` | Works | Blocked |

The hosted policy makes it harder to send a stolen key to another host. It does not prevent it.

A `headers()` entry in `frontend/next.config.ts` does reach the pages that `next dev` serves in this setup. When this was tried, the page still hydrated, but React's development mode logged that it needs `'unsafe-eval'`. The static export ignores `headers()`. The local workspace has no policy today; adding one is left to a separate issue.

## Verification

Run from `frontend/`:

```bash
npm run security:csp:test
npm run build
npx tsc --noEmit
npx playwright test
```

After Vercel has deployed the change, verify the actual response header (not just this source file):

```bash
npm run security:csp:verify -- https://getassembly.vercel.app
```

Then open the public pages and check the browser console and Network panel. The public website has no workspace: pages such as `/chat` and `/settings` only say that it runs locally. So saved keys, preflight, run creation and the SSE stream can't be checked there.

They can be checked on a separate deployment that shows the workspace (built with `NEXT_PUBLIC_ASSEMBLY_LOCAL=true`) and uses a remote `APP_MODE=web` backend. It has no WebSocket progress to check. A local `next dev` run does not exercise Vercel's configured response headers.
