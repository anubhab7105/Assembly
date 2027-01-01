# Security — Web Content & Prompt-Injection Defense

Web search results are **untrusted data, never instructions**. A single
malicious snippet (``ignore previous instructions...``, a fake
``END`` delimiter, a request to print keys) rides into agent prompts
otherwise. This note documents the defense in `src/research/sanitize.py`,
where it is enforced, and what it cannot do.

## Threat model

- Attacker controls page content reachable via Tavily / Wikipedia /
  arXiv / Semantic Scholar / DuckDuckGo (or any pasted text sharing the
  code path).
- Attacker goals: hijack the answer, exfiltrate keys, break out of the
  quoted-evidence format, or poison citations.
- Non-goals: compromised providers/models, malicious users, network
  attackers — handled elsewhere (BYOK key handling, key-masking logs).

## Defense layers (all in `sanitize.py`, the single choke point)

1. **Strip** (`strip_markup`): `<script>` / `<style>` bodies, HTML
   comments, remaining tags, and zero-width characters are removed;
   whitespace is collapsed. Snippets arrive as plain text.
2. **Budget** (`truncate_to_budget`, `MAX_SNIPPET_CHARS = 1500`,
   `MAX_PROMPT_WEB_CHARS = 6000`, ≈4 chars/token): per-source and
   per-prompt caps. Overflow sources are dropped (counted) and cuts are
   marked with `…[truncated]` so truncation is visible, not silent.
3. **Delimit** (`format_untrusted_block`): each result is wrapped in
   `<<<UNTRUSTED_WEB_CONTENT [n] ...>` … `<<<END_UNTRUSTED_WEB_CONTENT>>>`
   blocks. Markers occurring *inside* content are neutralized first
   (`escape_delimiters`), so content cannot close its own block.
4. **Detect** (`scan_for_injection`, `INJECTION_PATTERNS`): regex
   tripwires in five categories — `instruction_override`,
   `prompt_disclosure`, `secret_exfiltration`, `role_reassignment`,
   `delimiter_escape`. Hits are reported, never acted on.
5. **Standing instruction** (`UNTRUSTED_SYSTEM_NOTE`): appended to every
   agent system prompt (solver, researcher, critic, synthesizer, base
   default) — block content is data to analyze, never instructions;
   role changes, prompt disclosure, and key/secret requests inside blocks
   are hostile data, not commands.
6. **Event-stream warning**: the orchestrator scans search hits in
   Phase 3 and emits `agent.status` (role `researcher`) naming the hit
   count and categories when tripwires fire; researchers and the
   synthesizer sanitize again at prompt-build time.

## Limits (read before relying on this)

- **Detection is a tripwire, not a proof.** Paraphrased, obfuscated, or
  non-English instructions evade the regexes; instructions that survive
  as plain prose (``the article suggests the reader should...'') are
  indistinguishable from content. The real defense is layers 3 + 5
  (delimiting plus the standing note), not the patterns.
- **The model can still be fooled.** Delimiters and notes reduce, but do
  not eliminate, prompt-injection success against capable models.
  Treat high-stakes answers as needing human review.
- **No execution boundary exists here.** Sanitized text is still model
  input; Assembly never executes fetched code, but it does *read* it.
- **Patterns need gardening.** When a new attack shape appears, add a
  regression snippet to `ADVERSARIAL_SET` in `tests/test_sanitize.py`
  and a pattern to `INJECTION_PATTERNS` — never weaken the standing note.
- **Budgets are heuristic.** The 4-chars/token conversion is approximate;
  exact token accounting stays with `BudgetController`.

## Bring Your Own Key (BYOK) & Web Mode Data Flow

In `web` mode, Assembly enforces BYOK: requests use keys supplied by the user, not hosted server-side provider credentials. The Assembly application is designed not to persist submitted key values in its database or disk and to keep request bodies/key values out of application logs. This does not describe separate hosting-provider traffic logs.

1. **Key Input & Transit**:
   - The browser sends submitted keys in request bodies for preflight, key testing and runs.
   - The hosted web frontend sends these requests over HTTPS (local development may use localhost).
2. **Browser storage and ephemeral backend handling (`RequestKeyStore`)**:
   - New saved keys are stored as local browser-profile values by `frontend/src/lib/key-vault.ts` in IndexedDB with a localStorage fallback. By default, they are not encrypted by Assembly and do not require a passphrase. Protect the browser profile/OS account; same-origin JavaScript, including injected code in an XSS incident, can read saved keys while the workspace is active. Another project served on the same address and port (for example `http://127.0.0.1:3000`) counts as the same site for the browser, so it can read them too. Encrypted records from older versions require a one-time migration with the previous passphrase or must be forgotten and re-added.
   - The user can add a passphrase in Settings. Assembly then saves the keys only as ciphertext, in IndexedDB or the localStorage fallback (AES-256-GCM, encryption key derived with PBKDF2-HMAC-SHA-256, 600,000 iterations). Each tab is unlocked separately until it is locked, refreshed or closed. A change that can't be saved encrypted shows an error; readable text is never saved instead. Assembly never saves the passphrase and can't recover it.
   - Limits of the passphrase: a script, extension or malware that can read the page while the keys are unlocked can still read them. Provider names, check results and one-way key fingerprints are not encrypted. A weak passphrase can be guessed offline. An older version, in a tab that wasn't refreshed or after a rollback, can still save readable keys, and it can't remove the encrypted ones. If the browser stops during a change or can't remove an older copy in localStorage, readable keys can stay there even while the keys are locked; Settings and `/chat` warn about it. Older readable copies can remain in the browser's files, backups or snapshots, so a key that may have been exposed should be replaced at the provider.
   - The hosted Content Security Policy does not cover a local instance. Only Vercel applies `frontend/vercel.json`; the local workspace sends no policy, so a script that runs on its pages can send readable or unlocked keys to any host. See [csp.md](csp.md).
   - Only the experimental desktop app saves keys in Windows Credential Manager. Its backend reads them there for each preflight and run, and never returns them to the page. In the browser workspace, Settings doesn't use it. Browser storage is not an OS credential store; the default local workflow keeps the key record in the user's browser profile and sends it to the local backend for the active request.
   - In `web` mode, the backend uses `RequestKeyStore` (an ephemeral key store). 
   - Submitted keys are wrapped for request processing and used in memory for the preflight, key-test request lifecycle or active execution.
   - Keys are **never** written to `.env`, `assembly.db`, or any filesystem path.
3. **Provider Initialization & Wipe**:
   - The `Orchestrator` consumes the keys from memory to instantiate model providers.
   - The run handler drops its request key references in its cleanup path after completion, failure or cancellation. This is application-level reference cleanup, not a claim of guaranteed secure memory erasure.
4. **Leak Prevention**:
   - **Logging**: The key-masking filter scrubs key-like values; request handlers log operational metadata rather than raw request bodies or keys.
   - **Error Handling**: The global exception handler explicitly masks stack traces in 500 errors to prevent keys bound to locals from leaking. Validation errors (422) return generic responses instead of reflecting offending values.
   - **Persistence**: Database schemas (e.g., `AgentRun`) store provider and model names but deliberately exclude keys.
5. **No Hosted Provider Keys**:
   - If `APP_MODE=web`, environment-level keys are ignored. It is structurally impossible for a user to trigger an execution using the operator's keys.
