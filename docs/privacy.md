# Privacy — what the server sees and stores

> Single source for the consent wording: `frontend/src/lib/privacy-notice.ts`
> (`WEB_PRIVACY_PARAGRAPHS` / `DESKTOP_PRIVACY_PARAGRAPHS`). The paragraphs
> below match the blocking first-run dialog exactly.

## Web mode consent text (blocking dialog, version 7)

Assembly web mode sends your question, all saved model-provider keys (not only keys for selected models) and model choices to the hosted Assembly backend over HTTPS (localhost is used for local development). Preflight requests include all saved model-provider keys, independent of model selection; a key-test request includes only the provider key being tested; every run request includes all saved model-provider keys and any saved Tavily key, even when search is not used. When research runs, Assembly may send your full question as a search query to Tavily, Wikipedia, arXiv, Semantic Scholar or DuckDuckGo, depending on the search fallback path. Tavily receives it only when available and selected by that path; the other listed services do not require a Tavily key. Submitted keys are not persisted by the Assembly application.

Saved web API keys stay in this browser across refreshes. Encryption at rest applies only to keys stored in the passphrase-protected vault (AES-256-GCM, with the key derived via PBKDF2), which is stored in IndexedDB with a localStorage fallback. Keys saved by earlier versions remain readable in browser storage until the vault is created; if migration cannot remove them, a readable plaintext copy can remain even after the encrypted key is saved. The passphrase and derived key are never stored; you create, unlock, and lock the vault in Settings. If you lose the passphrase, saved keys cannot be recovered. You can remove them in Settings, but if browser storage fails during removal, a key may remain saved. Clearing browser/site data removes them. Encryption at rest is not an OS-protected credential vault; same-origin JavaScript, including code injected through an XSS vulnerability, can read decrypted keys while the vault is unlocked.

The Assembly application processes active request/run data in memory and does not write submitted web keys, questions or answers to its application database or disk. Its application logs record operational metadata (run id, tier, timings, counts and search-query lengths), not raw request bodies, search-query text or key values. Hosting providers may process network traffic and keep their own operational logs under their policies.

Your run history and settings stay in this browser (IndexedDB, with the documented localStorage fallback). The hosted application does not persist web run content or submitted API keys.

Each selected model provider handles your inputs under its own policy:

- gemini: Free-tier requests may be used by Google to improve its products. Avoid sending sensitive or confidential information.
- all other providers: Check this provider's terms for how free-tier inputs are handled.

Avoid sending sensitive or confidential information.


## Desktop mode consent text (shorter, no server wording)

Desktop mode uses an Assembly backend running locally on your PC. Its requests do not pass through the hosted Assembly web backend.

When research runs, Assembly may send your full question as a search query to Tavily, Wikipedia, arXiv, Semantic Scholar or DuckDuckGo, depending on the search fallback path. Tavily receives it only when available and selected by that path; the other listed services do not require a Tavily key.

Desktop run history is stored locally in SQLite. UI settings and the current Settings key vault use the embedded WebView browser storage. Saved keys are encrypted at rest with a passphrase you choose (AES-256-GCM, with the key derived via PBKDF2); the passphrase and derived key are never stored, and a lost passphrase cannot be recovered. Same-origin JavaScript, including injected code in an XSS incident, can read decrypted keys while the vault is unlocked.

Each selected model provider handles your inputs under its own policy:

- gemini: Free-tier requests may be used by Google to improve its products. Avoid sending sensitive or confidential information.
- all other providers: Check this provider's terms for how free-tier inputs are handled.

Avoid sending sensitive or confidential information.

The current Settings flow stores passphrase-encrypted keys in the WebView browser profile (IndexedDB with a localStorage fallback; AES-256-GCM at rest). If browser storage fails during removal, a key may remain saved; clearing WebView site data removes the browser copy. Preflight requests send all saved model-provider keys to the local backend over loopback, independently of model selection; a key-test request sends only the provider key being tested. Every run request also sends all saved model-provider keys and any saved Tavily key, even when search is not used; the local backend makes provider requests. The repository has a Windows Credential Manager adapter, but the current Settings save flow does not use it as the primary key store.

## Acknowledgment storage

The dialog requires an explicit "I understand" button. The browser stores
`{version, acknowledged_at}` under `privacy_notice_ack` via `StorageService`
(IndexedDB in web, `DesktopStorage` on desktop). A run cannot start until the
stored version equals `PRIVACY_NOTICE_VERSION`; bumping the version re-prompts.
Settings → Privacy repeats the same text with a "Review again" link. The
acknowledgment record never contains keys, questions or answers.

## Storage implementation details (not consent copy)

The descriptions above explain the user-facing privacy notice. Implementation details:

- In hosted web mode, saved provider keys are encrypted before persistence by `frontend/src/lib/key-vault.ts` (AES-256-GCM, passphrase-derived key via PBKDF2-HMAC-SHA-256 with 600,000 iterations) and stored in IndexedDB with a localStorage fallback. The passphrase and derived key are never stored, and a lost passphrase cannot be recovered. Encryption at rest is not an OS credential vault, and same-origin JavaScript (including injected script in an XSS incident) can read decrypted keys while the vault is unlocked. Users can remove keys in Settings; if browser storage fails during removal, a key may remain saved. Clearing site/browser data removes the browser copy. Preflight requests send all saved model-provider keys to the Assembly backend over HTTPS, independently of model selection; a key-test request sends only the provider key being tested; every run request sends all saved model-provider keys and any saved Tavily key, even when search is not used. Request handlers use submitted keys transiently and do not write them to the Assembly application database or disk. Application logging is metadata-focused and the key-masking filter scrubs key-like values. Hosting platforms can still handle network traffic and keep separate operational logs under their own policies. History/settings/usage remain client-owned; storage failure must not be reported as a successful save or deletion.
- Browser storage is not cross-device backup. Export history JSON from Settings before clearing site data or moving to another browser profile. Import accepts the versioned Assembly export envelope; malformed rows are skipped and unsupported payload shapes are rejected.
- In Windows desktop mode, execution records are kept in the app's local SQLite database. The current Settings UI still saves provider keys to the embedded WebView's IndexedDB/localStorage vault and sends them to the local backend over loopback for tests/runs. A Windows Credential Manager adapter exists in `src/core/keystore.py`, but the current Settings save/test path does not use it as the primary store; do not describe keys entered through Settings as Credential Manager-only. The local SQLite execution records are separate from the browser key vault.
- Automated keyring tests use an in-memory fake and prove that canary keys do not appear in database rows, logs, or API responses. They do not prove a packaged Windows build or a real Windows Credential Manager installation works; those require a Windows smoke test.

## File attachments

When using attachments, text contents are sent to the Assembly backend for the active run and may be included in requests to the selected AI providers. Provider-specific data-handling terms apply. The web backend handles the contents in memory and does not store them on server disk or in its database; upload contents must not be written to logs or run events. Browser history stores only sanitized filename/type/size metadata, not the file body. v1 accepts bounded UTF-8 text formats only; PDF/DOCX, images and OCR are not supported. Do not attach credentials or sensitive material unless you have reviewed the selected providers' policies.
