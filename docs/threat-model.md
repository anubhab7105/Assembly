# Assembly — STRIDE Threat Model

**Date:** 2026-12-06
**Revision:** 2.1 — documents passwordless local key storage (2026-12-06). Updated on 2026-12-26 for the optional key passphrase and the local workspace without a CSP (#186)
**Scope:** Hosted web mode (Next.js frontend + stateless FastAPI backend) and local desktop/development mode (Tauri shell + Python sidecar or local backend)
**Current product decision:** D8 — no accounts, no login, and no server-side web storage. See [PRD](PRD.md) §6 and §8.4 and [architecture](architecture.md).

This document describes the architecture that exists in the repository. It does not claim that the experimental Tauri shell is a finished release, and it does not claim that Assembly controls provider-side data handling.

---

## 1. Scope and security assumptions

### In scope

- Anonymous browser requests to the hosted FastAPI backend.
- Browser-held history, settings, usage counters, and locally stored provider-key records (not application-encrypted unless the user adds a passphrase).
- The local desktop/development backend, its SQLite history, and its local token (per-launch by default).
- The local-only execution WebSocket at `/api/executions/ws/{execution_id}`.
- Prompt-injection and SSRF exposure in the research path.
- Abuse controls that exist without user accounts.

### Out of scope or only partly controlled by Assembly

- Compromise of a model provider, search provider, hosting platform, CDN, or reverse proxy.
- Provider-side retention, training, logging, or jurisdiction. Those are governed by each provider's terms, not by Assembly.
- Compromise of the user's operating system, browser profile, browser extensions, or a same-origin XSS incident while the workspace is open.
- Correctness, hallucination, or model safety. A consensus score is a heuristic, not a calibrated probability.
- Supply-chain review of every transitive dependency. See [dependency audits](dependency-audits.md).
- The current Tauri shell is experimental and not independently supported (`desktop/README.md`). The desktop paths below describe the implemented backend behaviour, not a claim that the installer or full UI is release-ready.

### Core assumptions

1. Hosted deployments set `APP_MODE=web` and `APP_ENV=production`; `render.yaml` and the `Dockerfile` do that. Web mode initializes no database and writes no run data to disk.
2. Hosted deployments terminate TLS at the hosting platform and set an explicit `CORS_ALLOW_LIST`; production startup refuses to boot without one (`src/main.py`, `src/core/config.py`). The frontend sends API requests to the configured API URL and does not enforce the HTTPS scheme. Remote API URLs must use HTTPS; the default local workflow uses loopback HTTP. The application itself does not terminate TLS.
3. Desktop and development mode are single-user local workflows. The development backend binds `127.0.0.1` when run through `src/main.py`; it must not be exposed through a proxy or public interface.
4. Provider and search APIs receive the question, relevant prompt context, and the provider key needed for that request. Their handling of that data is outside Assembly's control.
5. A desktop local token is a local-process boundary control, **not** web authentication and not a user identity. There is no per-user authorization in either mode.

---

## 2. Assets

| Asset | Description | Sensitivity |
|---|---|---|
| **User AI provider keys** | By default, new keys are stored without application-level encryption in the browser/WebView profile using IndexedDB with a localStorage fallback. Same-origin JavaScript or anyone with access to the browser profile/OS account may be able to read them. With the optional passphrase, Assembly saves them only as ciphertext, in IndexedDB or the localStorage fallback (exceptions in I3), and an unlocked tab holds the decrypted keys in memory. Web requests follow the configured API URL (`NEXT_PUBLIC_API_URL` or `window.ASSEMBLY_API_URL`); remote API URLs must use HTTPS, but the frontend does not enforce the scheme. The default local workflow sends them to the local backend over loopback HTTP. Passphrase-encrypted v3/v2 records from older versions can be migrated once with the previous passphrase. The desktop app keeps its keys in Windows Credential Manager instead. They pass through the WebView only while the user saves them. | **Critical** |
| **Search provider keys** | Optional Tavily key stored in the same local browser profile. A run request sends all saved model-provider keys. When Web Sources is active, it also sends the saved Tavily key, even if the planner later does not search; when Web Sources is off, the frontend omits `search_keys`. Preflight does not send search keys. The desktop app keeps this key in Windows Credential Manager, and a run request only asks the backend to use it. | **High** |
| **Questions, prompts, attachments, agent outputs, and final answers** | Held in backend memory for the active web run only and streamed to the browser over SSE. Desktop/dev persist execution and event history in local SQLite. | **High** |
| **Browser history and settings** | Client-owned IndexedDB records with a localStorage fallback (`frontend/src/lib/storage.ts`). History is not application-level encrypted; same-origin JavaScript can read it. Clearing browser/site data can erase it. | **High** |
| **Desktop local history** | Local SQLite database under the user's application-data directory (or a temporary fallback). Contains questions, answers, events, model/provider names, and token counts. No key column and no user table. Not encrypted at rest by Assembly. | **High** |
| **Desktop local token** | Per-launch 256-bit OS CSPRNG token generated in Tauri Rust (`desktop/src-tauri/src/desktop_auth.rs`) and delivered once to the Python sidecar over private `stdin` (`--token-stdin`; standalone launches fall back to an in-memory `secrets.token_hex(32)` in `src/core/config.py`). Never printed to stdout/stderr, placed in URLs, or exposed to WebView JS via `window`, browser storage, or a generic token-retrieval IPC command. Empty or revoked tokens fail closed on HTTP middleware, `/shutdown`, and WebSockets (`src/core/desktop_auth.py`), and the token plus all outstanding scoped tickets are revoked on shutdown/lifespan teardown. | **High** |
| **Execution events** | Intermediate agent reasoning, positions, debate transcripts, and progress events. Web: in memory/SSE only. Desktop/dev: local SQLite event log. | **Medium** |
| **Model routing telemetry** | Provider names, model names, family tags, token counts, timings, and run prefixes. No key values. | **Low** |

There is no JWT secret, no user-session store, no password hash, and no server-side web user account asset. Those belonged to the pre-D8 architecture described in section 9.

---

## 3. Trust boundaries and data flow

### 3.1 Hosted web mode

```text
[User browser]
   |  HTTPS: static Next.js assets
   v
[Static frontend host / CDN]
   |
   |  Browser -> API (configured API URL; remote use must be HTTPS):
   |    POST /api/preflight, POST /api/keys/test, POST /api/run (SSE)
   |      provider/search keys in JSON bodies
   |    GET  /api/catalog, GET /api/providers/status
   v
[FastAPI web process]  <-- TB1
   |  in-memory run registry + per-IP limits + CORS/Origin checks
   |
   +--> [Model provider APIs]   <-- TB3
   +--> [Search provider APIs]  <-- TB3
   |
   x  no database, no disk persistence, no per-user identity

[User browser] <-- TB2 --> [IndexedDB / localStorage]
   history, settings, usage, local provider-key store
```

### 3.2 Desktop and development mode

```text
[Tauri WebView (untrusted/same-origin JS)]
   |  Tauri IPC (main window only, no raw token getter):
   |    - desktop_backend_request (allow-listed JSON operations)
   |    - mint_desktop_run_ticket / mint_desktop_ws_ticket (single-use 30s tickets)
   v
[Tauri Rust host (SidecarManager)]  <-- holds master 256-bit desktop token
   |  private stdin pipe (--token-stdin) + loopback 127.0.0.1 HTTP (X-Assembly-Token)
   v
[Python sidecar / local backend]  <-- TB4 (loopback 127.0.0.1:<random-port>)
   |
   +--> [Local SQLite history]  <-- TB5
   |
   +--> [Model and search provider APIs]  <-- TB3
```

For browser-native streaming (`POST /api/run` SSE and `WS /api/executions/ws/{id}`), the WebView obtains a single-use, 30-second, scope-bound ticket from Rust right before opening the request/socket (passed in `X-Assembly-Token` or the first WS auth frame, never in URLs or browser storage). Dev mode remains loopback-only with no HTTP token and exact-Origin WebSocket checks.

The hosted web backend is not on this path. Desktop/dev requests go directly from the local backend to the provider.

### 3.3 Boundary definitions

| Boundary | Description and controls |
|---|---|
| **TB1 — Internet to hosted FastAPI** | TLS is terminated at the hosting platform for HTTPS API URLs. Browser requests follow the configured API URL, and the frontend does not enforce HTTPS for remote URLs; remote use must be configured with HTTPS. Production CORS allow-list; Origin check for `/api/run` and `/api/executions/ws` when an Origin header is present; per-IP rate limits; body-size limits. **No user authentication and no per-user authorization.** |
| **TB2 — Browser to client storage** | Same-origin browser APIs. History, settings and usage are not encrypted by Assembly. Provider keys are not encrypted by default; they are ciphertext when the user adds a passphrase (exceptions in I3). Same-origin JavaScript, including injected code in an XSS incident, can read browser data while the workspace is open, and saved keys while they are readable text or unlocked. |
| **TB3 — Assembly backend to external APIs** | HTTPS in hosted deployments and normally in desktop/dev. Provider keys travel in headers or request bodies, never in the provider URL. Assembly cannot control provider logging, retention, or training. |
| **TB4 — Desktop Rust host / WebView to sidecar** | Loopback `127.0.0.1` with a random port. The master per-launch desktop token lives exclusively in Tauri Rust state and the Python sidecar (provisioned once via `--token-stdin`, never printed to stdout/stderr or embedded in URLs, and never exposed to JS via `window` or a generic token IPC command). Allow-listed JSON API operations execute from Rust over `127.0.0.1` with `X-Assembly-Token`; `POST /api/run` SSE and `WS /api/executions/ws/{id}` use single-use, 30s-TTL, scope-bound tickets minted by Rust via `POST /api/desktop/tickets` (master-token-only). Constant-time checks fail closed on empty/revoked tokens, and `/shutdown` plus lifespan teardown revoke the master token and all tickets. Development HTTP has no token; the dev WebSocket has no token only with `APP_MODE=dev` + `APP_ENV=development`, an exact non-wildcard frontend Origin, and a loopback-bound listener. |
| **TB5 — Sidecar to local SQLite** | Local file under the user's application-data directory. OS file ACLs only; Assembly does not encrypt the database. |
| **TB6 — Dev WebSocket exception** | `/api/executions/ws/{execution_id}` is local-only. Hosted `APP_MODE=web` closes the handshake before execution lookup. A no-token handshake is allowed only in `APP_MODE=dev` with `APP_ENV=development` and an exact configured Origin; the listener must be loopback-bound. This is a single-user development convenience, not remote authentication. |

### 3.4 Current route and control boundaries

These are the surfaces verified in `src/main.py`, `src/api/run.py`, `src/api/preflight.py`, `src/api/keys.py`, `src/api/catalog.py`, and `src/api/executions.py`.

| Surface | Mode | Current controls |
|---|---|---|
| `POST /api/run` | Web (also available in local modes through the same app) | Pydantic request validation; question ≤ 2,000 chars; tier in 3/5/10/15; ≤ 20 provider keys; 5 requests/min/IP; 2 concurrent runs/IP; 20 concurrent runs per process; `/api/run` body limit 105 MiB (attachments); streamed-body enforcement; SSE heartbeat; disconnect cancels the run; in-memory TTL registry. |
| `POST /api/run/{run_id}/cancel` | Web (also available in local modes through the same app) | Cancels one in-memory run and returns no run data. The random run ID is only sent on that run's own stream, and the caller's IP must match the one that started the run; otherwise it returns 404. Each IP gets 30 attempts per minute, counted before the lookup, so a correct guess is refused too once they are used up. Application logs show only the first 8 characters of the ID (4 of its 12 random digits). The web server's access log shows the full ID in the path of a cancel request, when the run is already ending: the browser closes its stream if the request fails. Same Origin check as `/api/run`; desktop requires the master token, held by the Rust shell. |
| `POST /api/preflight` | Web + local modes | 10 requests/min/IP; same request validation and key handling as a run; no execution started. |
| `POST /api/keys/test` | Web + local modes | 10 requests/min/IP; one provider-key probe; no key echo. |
| `GET /api/catalog` | Web + local modes | Read-only catalog from `models.yaml`; no keys. |
| `GET /api/providers/status` | Web + local modes | Provider/family/capacity metadata for the current mode's key set; no key values. |
| `POST /api/executions/` | Desktop/dev only | 5 requests/min/IP; 50 concurrent executions globally per process and 2 per IP via `ExecutionTracker`; local SQLite history. In web mode the route is not reachable, but the current response is 500 rather than 404 because the `get_db` dependency rejects the stateless request before `_require_desktop()` runs; no data is accessed. |
| `POST /api/executions/{id}/cancel`, `GET /api/executions/{id}`, `GET /api/executions/{id}/events` | Desktop/dev only | Registered with local SQLite. In web mode these return 500 for the same dependency-order reason, before any execution lookup; no data is accessed. No per-user ownership check exists because there are no users. Desktop HTTP uses the local token; dev HTTP is token-free and relies on loopback-only exposure. |
| `POST /api/desktop/tickets` | Desktop only | Returns 404 outside desktop mode; requires master `desktop_token` (scoped tickets cannot mint new tickets); issues single-use, 30s-TTL tickets scoped to `run_stream` or a specific `execution_id` with `Cache-Control: no-store`. |
| `WS /api/executions/ws/{id}` | Desktop/dev only | Web closes with 4004; desktop requires first-message `{"type":"auth","token":"..."}` (master token or single-use `execution_ws` ticket bound to `id`) before lookup; dev requires exact Origin and local-development mode; maximum 20 sockets per execution; unknown IDs close generically. |
| `POST /api/keys`, `GET /api/keys`, `DELETE /api/keys/{provider}`, `DELETE /api/keys` | Desktop only | Return 400 outside desktop mode; keys in the OS keyring, used by desktop Settings. Responses contain provider names, never keys. |
| `GET`/`POST /api/executions/preflight` | Any mode | Returns HTTP 410; use `POST /api/preflight`. |
| `GET /health`, `GET /ready` | Any mode | Unauthenticated health/readiness probes. |
| `POST /shutdown` | Desktop only | Local token required; 404 in other modes. An empty or revoked token fails closed. A fixed `DESKTOP_TOKEN` in a standalone launch does not rotate. |

Origin handling is a browser-origin check, not authentication. A non-browser client can omit `Origin`. In production, the CORS allow-list is required; in desktop mode the default CORS policy is open and the token is the relevant local boundary.

---

## 4. Threat actors and attack surfaces

| Actor | Relevant surface |
|---|---|
| Anonymous remote client | Public web API (`/api/run`, `/api/preflight`, `/api/keys/test`, catalog/status), resource exhaustion, quota burn. |
| Malicious cross-origin web page | Browser requests to the public API and local desktop WebSocket; relies on CORS/Origin behavior and, for desktop, absence of the local token. |
| Network attacker | Request/response interception, credential capture, TLS stripping outside the hosting platform. |
| Malicious web content or search result | Prompt injection, citation poisoning, crawler SSRF, resource exhaustion during research. |
| Same-origin script injection / XSS | Reads browser history, settings, and saved provider keys (readable text or unlocked) while the workspace is open; can issue requests as the user's browser. |
| Another project served on the same address and port | Has the same browser origin as the local workspace, so it can read, change or delete what the workspace saved in IndexedDB and localStorage. |
| Local unprivileged process | Calls the desktop sidecar, reads process output or local files, attempts token replay. |
| Local administrator / forensic access | Reads local SQLite, logs, browser profile, and the desktop token. |
| Compromised provider or hosting platform | Sees prompts, answers, keys, and metadata within its own service; outside Assembly's control. |

---

## 5. STRIDE threat analysis

### 5.1 Spoofing

| ID | Threat | Mode | Current mitigation / status |
|---|---|---|---|
| S1 | Forge a user identity or session to reach another user's data | Web | **Not applicable.** There are no accounts, sessions, JWTs, user IDs, or server-side per-user data. The web API is intentionally anonymous. |
| S2 | Cross-origin browser request to the public run/SSE path | Web | CORS allow-list; middleware rejects a present `Origin` that does not match for `/api/run` and `/api/executions/ws` (`src/main.py`). Origin is not authentication and can be omitted by non-browser clients. |
| S3 | Another local process calls the desktop sidecar | Desktop | Local token required on non-health HTTP and in the first WebSocket message; `POST /api/run` and the WebSocket also accept a single-use ticket issued with that token. The shell generates the token per launch and passes it over private stdin; an empty or revoked token fails closed. Listener is loopback-only/random port. The earlier stdout/URL exposure is mitigated (#190, GAP-7). Residual risk: a local administrator, or a process that can debug the shell or the sidecar, can still read the token from memory. A standalone sidecar can still be given a fixed `DESKTOP_TOKEN` that does not rotate. |
| S4 | Non-configured origin opens the dev execution WebSocket | Dev | No-token path requires `APP_MODE=dev` **and** `APP_ENV=development`, an exact non-wildcard configured Origin, and a loopback-bound listener (`src/api/executions.py`, `src/main.py`). Web mode closes the socket. |
| S5 | Brute-force a web login | Web | **Obsolete.** No login endpoint exists. Old GAP-1 is historical (section 9). |

### 5.2 Tampering

| ID | Threat | Mode | Current mitigation / status |
|---|---|---|---|
| T1 | Modify a web request or SSE response in transit | Web | API transport follows the configured URL; the frontend does not enforce HTTPS for remote URLs, so remote deployments must configure HTTPS. Hosting terminates TLS for HTTPS deployments; HSTS is effective only over HTTPS. No certificate pinning or application-level message signing. |
| T2 | Modify local desktop history or event rows | Desktop | Local SQLite with OS ACLs; no per-user ownership and no tamper-evident log. A local user or administrator can alter files. Accepted risk for a single-user local store. |
| T3 | Replace or alter `models.yaml` or local configuration | Desktop/dev | Loaded at startup; not editable through the API. A local user with file access can change it; this is not a remote attack surface. |
| T4 | Prompt injection through search results or fetched pages | Both | `src/research/sanitize.py` strips markup, escapes delimiters, labels content as untrusted, scans tripwires, and appends a standing instruction. The crawler fetches only bounded static pages. Detection is not proof; see GAP-4. |
| T5 | Prompt injection through attachments | Both | Attachments are bounded, delimiter-escaped, wrapped as untrusted data, and scanned for injection markers before prompt use (`src/research/attachments.py`). User questions are treated as user intent, not as a separate trust boundary; no content filter is applied to the question itself. |
| T6 | Client-forged capacity, usage, or model-selection state | Web | The server validates selection/pins, recomputes capacity before starting, and reconciles client usage snapshots against its limiter (`src/api/run.py`, `src/api/request_context.py`). A client can still make a run infeasible or choose among allowed models; it cannot create an authorized user identity. |

### 5.3 Repudiation

| ID | Threat | Mode | Current mitigation / status |
|---|---|---|---|
| R1 | User denies submitting a question | Web | **Not preventable by design.** D8 removes accounts and server-side history, so the hosted service has no durable attribution record. Browser history is user-controlled and can be edited or cleared. |
| R2 | Local execution history is altered or deleted | Desktop | Local SQLite only; no WORM or signed audit trail. Accepted risk. |
| R3 | Provider-key use is untraceable | Both | Quota fingerprinting uses a salted SHA-256 prefix of the key with a dedicated `QUOTA_SALT` (`src/providers/quota.py`); logs record provider/model/family/count metadata, not keys or per-user identity. |
| R4 | No tamper-evident audit trail | Both | A local SQLite row or in-memory/SSE event is not a signed audit record. Accepted risk for the MVP. |

### 5.4 Information disclosure

| ID | Threat | Mode | Current mitigation / status |
|---|---|---|---|
| I1 | Provider key appears in application logs | Both | `KeyMaskingFilter` on the Assembly, root, and selected third-party loggers; `SecretStr`; request handlers log metadata only; canary-key tests. Masking is pattern-based and not a guarantee for arbitrary encodings. |
| I2 | Provider key appears in API responses or execution events | Both | `_FORBIDDEN_KEYS` event sanitization; generic 422 validation responses; run failure messages are low-cardinality codes; keys are not returned by status endpoints. |
| I3 | Same-origin script reads decrypted provider keys | Web/desktop WebView | By default, new keys are not encrypted by Assembly at rest. Same-origin JavaScript, including injected code in an XSS incident, or anyone with access to the browser profile/OS account may read them. Not requiring a passphrase is deliberate ([decision log](decisions.md), 2026-12-26). With the optional passphrase, Assembly saves them only as ciphertext, in IndexedDB or the localStorage fallback (AES-256-GCM, encryption key derived with PBKDF2-HMAC-SHA-256, 600,000 iterations). A script, extension or malware that can read the page while the keys are unlocked can still read them. Provider names, check results and one-way key fingerprints are not encrypted, a weak passphrase can be guessed offline, and older readable copies can remain in the browser's files, backups or snapshots, so a key that may have been exposed should be replaced at the provider. An older version, in a tab that wasn't refreshed or after a rollback, can save readable keys next to the encrypted ones. The new keys stay readable until an updated tab is unlocked and encrypts them. If one of them differs from the encrypted key for the same provider, the unlock stops, and both stay until the user removes all saved keys. A readable copy can also stay in localStorage if the browser stops during a change or can't remove it. Existing encrypted v3/v2 records require a one-time previous-passphrase migration or must be forgotten and re-added. This does not apply to the desktop app: a script in its WebView can start runs with the saved keys or remove them, but it cannot read them back from Credential Manager. It can still read keys that an older build left in the WebView profile. Other programs of the same Windows user can read them in Credential Manager. |
| I4 | Browser history, settings, and usage are readable by same-origin script | Web/desktop WebView | History/settings/usage are stored in IndexedDB with a localStorage fallback and are not application-level encrypted. XSS or malicious same-origin code can read them. Clearing site data can remove them. |
| I5 | Hosting or provider operational logs retain request data | Web | Assembly application logs are metadata-focused and do not intentionally log raw bodies or keys. Hosting/proxy logs and provider logs are outside Assembly's control and may retain IP addresses, timing, URLs, or request metadata under their policies. |
| I6 | Stack traces or configuration values leak in errors | Both | Global exception handler returns a generic 500; validation returns a generic 422; production disables `/docs`, `/redoc`, and `/openapi.json`. Logs receive exception type and sanitized code, not raw messages. |
| I7 | Desktop local token exposed | Desktop | *(Mitigated in #190)* The sidecar no longer prints the token and the shell no longer puts it in the page URL (`desktop/src/main.ts`). Rust keeps it (`desktop/src-tauri/src/desktop_auth.rs`) and gives the WebView only single-use, 30-second tickets. Residual risk: a local administrator or a memory-debugging process can still recover the token. It grants only local-backend access, not web access. |
| I8 | Local SQLite readable by another local user or administrator | Desktop | Local file permissions only; no encryption at rest. Single-user desktop assumption. |
| I9 | Provider receives prompts, answers, attachments, and keys | Both | Necessary for provider calls. Provider terms, retention, and training policies apply. Assembly cannot prevent provider-side handling and does not claim to. |
| I10 | JWT token in a WebSocket query string | Web | **Obsolete.** No JWT or web execution WebSocket exists. The local desktop WebSocket authenticates with a first-message payload; old GAP-2 is historical. |
| I11 | Another project on the same address and port reads browser storage | Local workspace | The browser treats projects served from the same scheme, address and port as one origin. The launcher uses `http://127.0.0.1:3000` by default, so a project served there at another time and opened in the same browser profile can read the workspace's history, settings and keys saved as readable text. With the optional passphrase, the keys it finds there are ciphertext (exceptions in I3). It can still delete or replace that ciphertext, or guess a weak passphrase offline. It can also leave a service worker behind, which then runs on the workspace's pages and can read the keys while they are unlocked. History and settings stay readable. |

### 5.5 Denial of service

| ID | Threat | Mode | Current mitigation / status |
|---|---|---|---|
| D1 | Flood the run endpoint | Web | 5 requests/min/IP; 2 concurrent runs/IP; 20 concurrent runs per process; 105 MiB request cap for `/api/run`; run TTL and disconnect cancellation. No per-account quota because there are no accounts. |
| D2 | Flood preflight or key-test endpoints | Web | 10 requests/min/IP each (`src/api/preflight.py`, `src/api/keys.py`). |
| D3 | Huge request body | Both | 1 MiB generic body cap; 105 MiB `/api/run` cap; `Content-Length` validation plus streamed byte counting (`src/main.py`). Attachment validation separately caps 100 files, 10 MiB each, 50 MiB combined, and 24,000 characters of prompt context (`src/research/attachments.py`). |
| D4 | Execution never terminates | Both | Hard time budget, `BudgetController`, token/search budgets, deadline checks, and SSE heartbeat. Web disconnect cancels the task. Desktop/dev records a local status and can replay events. |
| D5 | Limiter/run-registry state lost on restart or not shared across workers | Web/desktop | In-memory and intentionally process-local; no Redis. The supported topology is exactly one backend worker process, enforced at startup (`src/core/worker_topology.py`, `gunicorn.conf.py`) and by single-worker launch commands. A restart clears limits and active run state; active web SSE runs terminate and must be restarted. |
| D6 | Attachment-validation CPU exhaustion | Web | Semaphore limits concurrent validations to 4 with at most 8 waiters; excess requests get 503 + `Retry-After`. Attachment attempts have their own 30/min/IP gate (same threshold as the invalid budget); validation failures also count against the invalid-request budget. |
| D7 | IP-based limits bypassed by IP rotation, NAT, or spoofed forwarding headers | Web/desktop | Per-IP buckets are best-effort. `TRUSTED_PROXY_COUNT=0` ignores forwarded headers by default, so spoofing them does not change the bucket. A real client with many IPs can still multiply its budget; no account identity exists to bind usage. |
| D8 | Provider free-tier quota exhaustion by one anonymous caller | Web | Per-IP request and concurrency limits plus capacity preflight. There is no per-user quota; a single IP can still consume its allowed share, and IP rotation can increase it. Accepted consequence of D8. |

### 5.6 Elevation of privilege

| ID | Threat | Mode | Current mitigation / status |
|---|---|---|---|
| E1 | Treat CORS/Origin as authentication and expose a privileged operation | Both | The design has no privileged web role or per-user data to reach. Origin checks are browser controls only; non-browser clients can omit `Origin`. Deployment must keep `APP_MODE=web` and must not proxy a dev server. |
| E2 | Run a dev backend publicly with no token | Dev | Through `src/main.py`, dev mode binds `127.0.0.1`; the WebSocket no-token path requires `APP_ENV=development`. There is no separate startup refusal for a proxied dev deployment, so keeping dev mode loopback-only is an operational requirement. |
| E3 | Replay the desktop local token | Desktop | Token is per launch by default (unless overridden) and loopback-only; a local process that captures it can call the sidecar. This is not web authentication and does not grant access to hosted data. See GAP-7. |
| E4 | SSRF through crawler-fetched search-result URLs | Both | Crawler allows only `http`/`https`, standard ports, no URL credentials, no localhost/`.local`/`.internal`; resolves and rejects non-global IPs; pins validated public IPs on HTTPX's direct transport and proxy mounts (`_PinnedPublicNetworkBackend` + `_PinnedTunnelHTTPConnection/_PinnedConnectConnection` with shared-deadline staggered attempts and `trust_env=True`, preserving `SSL_CERT_FILE`/`SSL_CERT_DIR`, operator-configured egress proxy policies, and TLS SNI/certificate verification); revalidates every redirect target and prevents cross-origin redirects; caps pages, depth, response bytes, time, and robots handling (`src/research/crawler.py`). Residual: no OS/network-level egress firewall exists outside the process. |
| E5 | Tauri shell grants arbitrary OS command execution | Desktop | `desktop/src-tauri/capabilities/default.json` grants `core:default`, `opener:default`, and `shell:allow-open`; the previous `shell:default` gap is fixed. `opener:default` can open links and is accepted for user-gated result links. |
| E6 | Cancel or read another user's execution | Web | Web has no persisted execution endpoints and no user identity, so no run can be read. `POST /api/run/{run_id}/cancel` can only stop a run: it needs the random run ID, which is only sent on that run's own stream and shortened in application logs, and the same client IP. Desktop/dev endpoints are local-only; desktop HTTP uses the local token (per-launch by default), while dev HTTP is token-free and must remain loopback-bound. There is no per-user ownership model because the mode is single-user. |

---

## 6. Current mitigations summary

| Category | Verified current state |
|---|---|
| Web authentication | **None.** No signup, login, JWT, password hash, session, OAuth, `get_current_user`, or user table. |
| Web authorization | **None.** The hosted API is anonymous and has no per-user resources. |
| Abuse control | Per-IP request limits, per-IP concurrency, per-process global concurrency, body caps, attachment-validation gate, origin checks, CORS allow-list. |
| Desktop boundary | Per-launch token generated by the Tauri shell, passed to the sidecar over private stdin, and required on non-health local HTTP and in the first WebSocket message. `POST /api/run` and the WebSocket also accept a single-use ticket issued with that token. Empty or revoked tokens fail closed. A standalone sidecar uses `secrets.token_hex(32)` or a fixed `DESKTOP_TOKEN` override. Loopback listener. Not web authentication. |
| Dev WebSocket | No token only in local dev; exact configured Origin; loopback; web mode closes. |
| Browser key storage | By default, plain local browser-profile key values in IndexedDB/localStorage; no application-level encryption; browser-profile and same-origin/XSS exposure. With the optional passphrase, AES-256-GCM ciphertext in IndexedDB or the localStorage fallback (exceptions in I3), unlocked per tab; a change that can't be saved encrypted shows an error and saves no readable text; same-origin/XSS exposure remains while the keys are unlocked. |
| Browser history | IndexedDB with localStorage fallback; client-owned; not encrypted; can be cleared. |
| Desktop storage | Local SQLite only; no user table; no key columns; no at-rest encryption. |
| Key handling | `SecretStr`, key-masking log filter, event sanitization, generic 422/500 responses, ephemeral per-request key handling in web mode. |
| Prompt injection | Sanitization, delimiter escaping, untrusted-content labels, standing instruction, regex tripwires; not a proof of safety. |
| SSRF | Bounded crawler with scheme/port/IP/redirect/size/time restrictions and connection-time IP pinning (`_PinnedPublicNetworkBackend`); residual: no OS/network egress firewall. |
| Error handling | Generic 500 and 422 responses; production API docs disabled; metadata-only application logs. |
| TLS | Hosting provides TLS for HTTPS endpoints, but the frontend does not enforce HTTPS for configured remote API URLs; remote use must be configured with HTTPS. Local loopback may use HTTP. No application-level TLS termination or certificate pinning. |

---

## 7. Security assumptions

1. The hosted backend runs `APP_MODE=web`; `render.yaml` and the `Dockerfile` enforce this for the documented deployment. A dev-mode process must not be exposed through a public proxy.
2. `CORS_ALLOW_LIST` is configured in production and matches the deployed frontend origins.
3. The hosting platform terminates TLS for HTTPS requests, protects its own logs, and applies its network controls. The frontend does not enforce HTTPS for the configured remote API URL, so operators must use an HTTPS URL. Assembly does not control those logs.
4. Desktop mode is single-user. The local token stops other local programs from casually calling the sidecar; it does not defend against a local administrator or a process that can read the memory of the shell or the sidecar.
5. The browser/WebView is trusted to enforce same-origin policy. That policy does not separate the local workspace from another project served on the same address and port (I11). XSS in the frontend is a serious boundary failure: it can read browser history whenever the workspace is open, and saved provider keys whenever they are readable text or unlocked.
6. Provider free tiers may retain or train on submitted data; users are told this and should not submit sensitive material without reviewing provider terms.
7. The desktop Tauri shell is experimental. The threat model describes backend behaviour that exists in the repository; it is not a release certification of the installer or full UI.
8. Rate limits are in-process and best-effort. They are not a security boundary against a distributed attacker. The supported topology is one backend worker process; startup fails closed if more than one worker is configured.

---

## 8. Known security limitations and gaps

| ID | Limitation | Evidence / consequence |
|---|---|---|
| GAP-1 | No web user identity and no per-user server authorization | D8 by design. Abuse control is per-IP only; IP rotation, NAT, and shared networks weaken it. There is no server-side attribution or per-user quota. |
| GAP-2 | In-memory limits and run state are per process | `src/core/rate_limit.py`, `src/api/run.py`; state is intentionally process-local. The supported single-worker topology is enforced at startup and in deployment configs; limits and `_runs` are not persisted across restarts. |
| GAP-3 | Browser key storage is not encrypted at rest by default | `frontend/src/lib/key-vault.ts`. Same-origin/XSS code, another project on the same address and port (I11), or anyone with access to the browser profile/OS account can read keys saved without a passphrase. The optional passphrase encrypts them, with the limits listed in I3. Encrypted records from older versions need a one-time passphrase migration or must be re-added. |
| GAP-4 | Prompt-injection detection is a tripwire | `src/research/sanitize.py`. Paraphrased, obfuscated, or non-English instructions can evade patterns; the model can still be manipulated. |
| GAP-5 | Browser history and settings are not encrypted | `frontend/src/lib/storage.ts`. They are readable by same-origin JavaScript and can be lost when site data is cleared. |
| GAP-6 | Desktop SQLite is not encrypted at rest | `src/core/config.py`, `src/database/models.py`. OS ACLs are the only barrier; a local administrator can read or modify history. |
| GAP-7 | *(Mitigated in #190)* Desktop local token stdout/URL exposure | Resolved by Rust-owned per-launch token generation, private `--token-stdin` sidecar handoff, allow-listed Rust IPC operations (`desktop_backend_request`), single-use 30s scoped SSE/WS tickets, removal of `ASSEMBLY_TOKEN` from stdout/URLs/`window`, log redaction, and shutdown revocation. Residual boundary: desktop mode remains single-user against local administrators or memory-debugging processes. |
| GAP-8 | SSRF defense relies on application-level IP pinning without an OS egress firewall | `src/research/crawler.py` pins validated public IPs on both direct and proxied HTTPX transports (`_PinnedPublicNetworkBackend`, `_PinnedTunnelHTTPConnection`, `_PinnedConnectConnection`, `_DeadlineTLSStream`, `trust_env=True`) with validated-address fallback and a shared connect deadline across direct dials, proxy `CONNECT`, and destination TLS setup, while preserving `SSL_CERT_FILE`/`SSL_CERT_DIR` and operator-configured HTTP(S) egress proxies. Supported proxy modes: HTTPS `CONNECT` through `http://`/`https://` proxies sends numeric pinned-IP `CONNECT` authorities (which may be incompatible with hostname-only proxy allowlist policies); plain `http://` targets over HTTP forward proxies and `SOCKS` proxies fail closed. There is no OS/network-level egress firewall outside the process. |
| GAP-9 | No WORM/signed audit trail | Web has no durable record; desktop SQLite is mutable. Accepted for the MVP. |
| GAP-10 | Provider-side handling is outside Assembly's control | Provider free tiers may retain or train on inputs; hosting/proxy logs may retain metadata. Assembly cannot guarantee deletion or confidentiality at those layers. |
| GAP-11 | No certificate pinning or application-level message signing | TLS is platform-provided only for HTTPS endpoints; the frontend does not enforce HTTPS for remote API URLs. There is no separate integrity layer over HTTP/SSE. |
| GAP-12 | Dev mode has no authentication | It is intended for loopback single-user use. `src/main.py` binds `127.0.0.1` in dev, but there is no startup refusal for a dev+production or proxied-dev misconfiguration. |
| GAP-13 | The local workspace sends no Content-Security-Policy | `scripts/dev_web.py` runs `next dev`, and only Vercel applies `frontend/vercel.json`, so local pages carry no CSP and no X-Frame-Options. A script that runs on a local page can load remote code, use `eval` and send readable or unlocked keys to any host. The hosted policy makes this harder but does not prevent it: inline scripts run, and image requests to any `https` host go out. A local policy is left to a separate issue. See [CSP](csp.md). |

Historical GAP-1 through GAP-4 and GAP-9 from revision 1.0 referred to deleted JWT/auth modules. They are not current controls; see section 9.

---

## 9. Historical note: pre-D8 JWT/auth model (superseded)

Revision 1.0 of this document (2026-10-09) described a web architecture that no longer exists. It included:

- a web `JWT_SECRET_KEY` and signed user sessions;
- email/password accounts with bcrypt hashes and a `User` table;
- `src/api/auth.py` signup/login/`/me` endpoints;
- `src/core/security.py` and `get_current_user_id`;
- `user_id` ownership checks on conversations, executions, events, and cancellation;
- JWT-in-WebSocket-query-string and login brute-force threats.

Those controls and files were removed by D8. The current code has no `src/api/auth.py`, no `src/core/security.py`, no `get_current_user`, no `User` table, no JWT dependency, and no web user session. The old revision-1.0 notes are retained here and in the historical [backend audit](audit.md) and [project notes](project.md) appendix for traceability, but they must not be read as current mitigations.

| Old item | Current status |
|---|---|
| GAP-1 — no rate limit on auth login/signup | Obsolete: no auth endpoints. |
| GAP-2 — JWT in WebSocket query string | Obsolete for web. Desktop WS uses first-message token; dev uses exact Origin + loopback. |
| GAP-3 — dev-mode JWT bypass | Obsolete: no JWT or `get_current_user`. Dev remains intentionally unauthenticated and must stay loopback-only. |
| GAP-4 — JWT secret reused as quota salt | Obsolete: quota uses a dedicated `QUOTA_SALT`. |
| GAP-9 — weak default JWT secret | Obsolete: no JWT secret exists. |
| GAP-6 — Tauri `shell:default` | Fixed: current capability is `shell:allow-open` (plus `opener:default` and `core:default`). |

The historical audit remains available at [docs/audit.md](audit.md) behind its pre-D8 banner.

---

## 10. Accepted risks

| ID | Risk | Rationale |
|---|---|---|
| AR-1 | Rate-limiter and run-registry state lost on restart | In-memory MVP; no Redis. State is intentionally ephemeral and confined to one backend worker process, enforced at startup. Active runs terminate on restart. |
| AR-2 | No WORM/signed audit log | No accounts and no server-side web history; desktop history is local and mutable. |
| AR-3 | Prompt injection through novel paraphrases | Tripwire patterns plus delimiter/instruction layers; model behavior is not fully controllable. |
| AR-4 | Desktop SQLite readable by a local administrator | OS ACLs only; single-user desktop assumption; no at-rest encryption. |
| AR-5 | Desktop token readable by a local administrator or a memory-debugging process | #190 removed the earlier stdout/URL exposure (GAP-7), but the token still lives in the memory of the shell and the sidecar. Loopback-only, per launch by default but possibly a fixed override; not web authentication; local compromise is outside the desktop boundary. |
| AR-6 | Narrow CSP on FastAPI responses | FastAPI serves JSON/SSE and sets framing/object/base restrictions; the static frontend host owns HTML CSP. The local workspace has no such host, so its pages have no CSP (GAP-13). |
| AR-7 | `opener:default` in the Tauri capability | Needed to open result links in the default browser; user-gated and limited to opening. |
| AR-8 | No at-rest encryption for desktop SQLite | Conversation text is local; keys are not stored there; OS ACL is the only barrier. |
| AR-9 | Browser history is lost when site data is cleared | D8 makes the browser the owner; Export/Import JSON is the backup path. |
| AR-10 | Provider free tiers may retain or train on inputs | Stated in the privacy notice; users should not submit sensitive material without reviewing provider terms. |

---

## 11. Dependency and verification notes

Current `requirements.txt` contains no `python-jose`, `passlib`, `bcrypt`, or JWT dependency. The old revision-1.0 dependency table was stale. Dependency review is tracked in [dependency audits](dependency-audits.md).

This revision was checked against:

- `src/main.py` — app mode, CORS, origin middleware, body limits, security headers, route registration, desktop token middleware, health/ready/shutdown.
- `src/core/config.py` — `APP_MODE`, `DESKTOP_TOKEN` default/override, run TTL/caps, per-IP limits, `QUOTA_SALT`, SQLite path, CORS defaults.
- `src/core/rate_limit.py` — per-IP sliding window, invalid-request budget, trusted-proxy handling, `MAX_GLOBAL_EXECUTIONS`, `MAX_RUNS_PER_IP`.
- `src/api/run.py` — stateless `POST /api/run`, SSE, in-memory registry, per-IP/global concurrency caps, request validation, key cleanup.
- `src/api/preflight.py` and `src/api/keys.py` — public preflight/key-test limits and key handling.
- `src/api/executions.py` — desktop/dev SQLite routes, local-only WebSocket, first-message token, dev Origin exception, connection cap, event replay.
- `src/database/models.py` — no `User` table, no `user_id`, local execution/event/agent-run schema.
- `src/research/crawler.py`, `src/research/sanitize.py`, `src/research/attachments.py` — SSRF controls, prompt-injection defenses, attachment bounds.
- `frontend/src/lib/key-vault.ts`, `frontend/src/lib/storage.ts`, `frontend/src/lib/api-client.ts`, `frontend/src/hooks/use-execution.ts` — browser vault, IndexedDB/localStorage history, SSE and desktop WebSocket transport.
- `desktop/src/main.ts`, `desktop/src-tauri/src/desktop_auth.rs`, `desktop/src-tauri/capabilities/default.json` — experimental shell startup, token handoff and Tauri permissions.
- `render.yaml`, `Procfile`, `Dockerfile`, `gunicorn.conf.py` — optional hosted `APP_MODE=web` + `APP_ENV=production`, no database; all launch one backend worker, and startup rejects multi-worker configuration.

See also [architecture](architecture.md), [security](security.md), [privacy](privacy.md), and [PRD](PRD.md) §8.4 and §10.
