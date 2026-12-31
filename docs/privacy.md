# Privacy — data handling and storage

> The Settings Privacy notice is sourced from `frontend/src/lib/privacy-notice.ts`
> (`WEB_PRIVACY_PARAGRAPHS` and `DESKTOP_PRIVACY_PARAGRAPHS`). Keep the user-facing
> wording below synchronized with those arrays.

## Settings Privacy notice (local browser workspace and optional remote backend)

The source-controlled default workflow runs the Next.js frontend and FastAPI backend locally through the repository launcher. The deployment guide also configures the public Vercel frontend to use a separately deployed stateless APP_MODE=web FastAPI backend through NEXT_PUBLIC_API_URL. In that deployed configuration, preflight, key-test, and investigation requests are sent to the configured remote backend; a local checkout sends them to its local backend. Browser requests follow the configured API URL (`NEXT_PUBLIC_API_URL` or `window.ASSEMBLY_API_URL`); remote API URLs must use HTTPS because the frontend does not enforce the HTTPS scheme. Preflight and run requests include all saved model-provider keys regardless of model selection; a key-test request includes only the provider key being tested. A saved Tavily key is included in a run request only when Web Sources is active.

Selected model providers receive the prompts, context, and supported attachment contents needed to perform their inference requests. When the Researcher role performs a search, the full investigation question may be sent as a search query to providers used by the search router: Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo. Research is conditional; provider errors or empty results can leave a run with no external sources. Each model and search provider handles submitted data under its own terms and retention practices.

Saved provider keys are stored locally in this browser profile using IndexedDB with a localStorage fallback. By default, new keys are saved as readable text. They are not encrypted by Assembly and do not require a separate vault passphrase. Anyone with access to this browser profile, the operating-system account running it, or same-origin JavaScript (including injected code in an XSS incident) may be able to read saved keys. If you run Assembly locally, another project served on the same address and port counts as the same site for the browser, so it can read them too. Passphrase-encrypted vaults from older versions are migrated only after a one-time unlock with the previous passphrase, and you choose whether to keep a passphrase; if you no longer know it, choose Remove saved keys and add the provider keys again. A failed cleanup after migration can leave a copy of the old encrypted ciphertext in browser storage. Key removal clears remaining legacy encrypted records before committing the deletion; if cleanup fails, removal fails and the key remains saved so you can retry. If storage fails during removal, a key may remain saved. Clearing browser site data removes the browser-held copy.

You can add a passphrase in Settings to encrypt saved keys. Assembly then saves them only as ciphertext in IndexedDB or localStorage (AES-256-GCM, with an encryption key derived from the passphrase using PBKDF2-HMAC-SHA-256 and 600,000 iterations). Each tab is unlocked separately until you lock, refresh or close it. If the encrypted keys cannot be saved, you see an error; readable text is never saved instead. If the browser stops during a change or cannot remove an older copy in localStorage, readable keys can stay there even while your keys are locked. You see a warning until they are gone. Assembly never saves the passphrase and cannot recover it; if you forget it, remove the saved keys and add them again. A script, extension or malware that can read the page while your keys are unlocked can still read them. Provider names, check results and one-way key fingerprints are not encrypted. A weak passphrase can be guessed by someone who copies the encrypted keys. Refresh any tab that was open before Assembly was updated. Until you do, it can still save readable keys, which stay readable until an updated tab is unlocked and encrypts them, and its Clear all keys button does not remove encrypted ones. Older readable copies can remain in the browser's files, backups or snapshots after you encrypt or remove a key; if a key may have been exposed, replace it at the provider.

The local FastAPI service and the deployed stateless APP_MODE=web backend process active investigation requests in memory. The hosted backend does not persist web questions, answers, attachments, or submitted keys in an Assembly application database or on application disk. Application logs are limited to operational metadata such as run identifiers, tiers, timings, counts, and search-query lengths; they are not intended to record raw request bodies, full search queries, or key values. Separate desktop/development execution-history routes can use local SQLite when those routes are used; that database is not encrypted at rest by Assembly. Hosting providers may process network traffic and retain operational logs under their own policies.

Investigation history, settings, usage data, and the privacy acknowledgment are stored in this browser using IndexedDB with a localStorage fallback. Browser history and settings are not encrypted by Assembly. You can export history where the UI offers export, delete saved history and keys in the app, or clear browser site data. Clearing site data can permanently remove browser-held records; browser storage is not a cross-device backup.

The current chat composer accepts up to five supported UTF-8 text files per investigation, with a 256 KiB per-file limit and a 384 KiB combined limit. The shared frontend attachment validator and backend have separate, larger limits of 100 files per investigation, with a 10 MiB per-file limit and a 50 MiB combined limit. Frontend validation provides early feedback; server-side validation is authoritative. The supported extensions are text and source/configuration formats; PDF, DOCX, images, and OCR are not supported by this composer. Attachment contents are sent to the configured Assembly backend and processed in memory for the active run. The formatted attachment prompt context is limited to 24,000 characters, including context wrappers, and may be truncated. Relevant attachment text may be included in selected model-provider requests, subject to those providers' data-handling policies. Browser history stores attachment filename, media type, and size metadata, not the file body. Saved investigation answers may contain information derived from attachments.

Assembly does not require user registration or an Assembly account. Local browser storage is controlled by this browser profile and may be cleared by browser settings, privacy tools, or device policies.

Avoid sending sensitive or confidential information unless you have reviewed the handling terms of the configured model, search, and hosting providers.

Each configured model provider handles its inputs under its own policy:

- Gemini: the provider catalog may display a provider-specific privacy note for the configured plan or model.
- All other configured model providers: review the provider's current terms for input handling, retention, and usage.

## Experimental desktop/development notice

The Tauri desktop shell is experimental and is not a released or independently supported product. The supported user workflow is the local browser-based workspace started by the repository launcher.

When local development or desktop execution endpoints are used, requests go to the local FastAPI backend over loopback. The current Settings key vault uses browser/WebView storage; it is not OS-protected storage and does not use the Windows Credential Manager as its primary key store.

Desktop/development execution-history routes can store execution records in local SQLite when those routes are used. That database is not encrypted at rest by Assembly. The browser history, settings, and key vault are separate browser/WebView storage.

When the Researcher role performs a search, the full investigation question may be sent to providers used by the search router: Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo. Research is conditional and can return no external sources. Selected model providers receive the prompts, context, and supported attachment contents needed for inference.

Saved provider keys in browser/WebView storage are local to that profile and are not protected by Windows Credential Manager. By default, they are saved as readable text and are not encrypted by Assembly. The current Settings flow does not use the Credential Manager adapter as its primary key store. Same-origin JavaScript may read saved keys while the workspace is open. Passphrase-encrypted vaults from older versions require a one-time unlock with the previous passphrase to migrate, or can be removed and re-added. A failed migration cleanup can leave the old encrypted ciphertext in browser/WebView storage. Key removal clears remaining legacy encrypted records before committing the deletion; if cleanup fails, the key remains saved and removal fails so you can retry.

You can add a passphrase in Settings to encrypt saved keys. Assembly then saves them only as ciphertext in IndexedDB or localStorage, and each tab or window is unlocked separately until you lock, refresh or close it. If the browser or WebView stops during a change or cannot remove an older copy in localStorage, readable keys can stay there even while your keys are locked. You see a warning until they are gone. Assembly never saves the passphrase and cannot recover it; if you forget it, remove the saved keys and add them again. A script, extension or malware that can read the page while your keys are unlocked can still read them. Provider names, check results and one-way key fingerprints are not encrypted. A weak passphrase can be guessed by someone who copies the encrypted keys. Refresh any tab or window that was open before Assembly was updated. Until you do, it can still save readable keys, which stay readable until an updated one is unlocked and encrypts them, and its Clear all keys button does not remove encrypted ones. Older readable copies can remain in the browser or WebView files, backups or snapshots after you encrypt or remove a key; if a key may have been exposed, replace it at the provider.

Each configured model provider and search provider applies its own data-handling, retention, and usage terms. Hosting providers may process network traffic and retain operational logs under their own policies.

Avoid sending sensitive or confidential information unless you have reviewed the relevant provider terms.

## Acknowledgment storage

When present, the privacy acknowledgment record contains only
`{version, acknowledged_at}` under `privacy_notice_ack` through the browser
storage abstraction. It does not store keys, questions, attachments, or answers.
The `version` value identifies the notice revision associated with the record;
it is stored metadata and does not trigger an automatic prompt to review an
updated notice.

## Implementation notes

- The local key store implementation is in `frontend/src/lib/key-vault.ts`.
  By default, new credentials are stored without application-level encryption;
  no vault creation, unlock, or lock step is required for new keys.
- The optional passphrase (`frontend/src/components/key-protection.tsx`)
  encrypts the saved keys with AES-256-GCM. The encryption key is
  derived with PBKDF2-HMAC-SHA-256 (600,000 iterations). Assembly saves neither
  that key nor the passphrase, which needs at least 12 characters. A change that
  can't be saved encrypted shows an error; readable text is never saved instead.
  Versions from before #186 don't know the encrypted record, see the
  [decision log](decisions.md), 2026-12-26.
- IndexedDB is the primary browser storage and localStorage is the fallback.
  History and settings are not encrypted by Assembly. By default, provider keys
  are not encrypted either. Same-origin JavaScript can read saved provider keys
  while the workspace is active, or, with a passphrase, while they are unlocked.
- Existing passphrase-encrypted v3/v2 records have a one-time migration path:
  the previous passphrase decrypts the old record and copies keys into the new
  local store, with or without a passphrase. Keeping one is preselected; an old
  passphrase shorter than 12 characters has to be replaced for that.
  Users who do not know the old passphrase must forget those keys
  and add them again. Legacy plaintext records are migrated automatically.
- The default launcher starts a local FastAPI backend and Next.js frontend.
  The deployment guide configures the public Vercel frontend with
  `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_APP_MODE=web` to send workspace
  requests to a separately deployed stateless backend. A different deployment
  can use another configured API URL.
- The normal local chat run processes active requests in memory. Optional
  desktop/development execution-history endpoints can persist records in local
  SQLite; the experimental Tauri shell is not a supported release.
- Model inference is external. Search routing is conditional and can fall back
  across the providers listed above; providers can fail or return no results.
  External deletion, retention, and training practices are outside Assembly's
  control.

## Data deletion and export

Remove provider keys in Settings and delete investigation history through the
history UI. Use the available export before deleting browser data or moving to a
different browser profile. Clearing browser/site data removes the browser-held
copy, but does not delete data already received by external model providers,
search providers, or hosting infrastructure. If cleanup of legacy ciphertext fails after migration, the old encrypted copy may remain in browser storage. A later key removal retries that cleanup before committing the deletion; if it still fails, the key remains saved and removal is reported as failed. Verify the UI state and clear site data when needed. Older readable copies of a key can remain in the browser's files, backups or snapshots after it is encrypted or removed. If a key may have been exposed, replace it at the provider.

## File attachments

The current chat composer accepts up to five supported UTF-8 text files per investigation, with a 256 KiB per-file limit and a 384 KiB combined limit. The shared frontend attachment validator and backend have separate, larger limits of 100 files per investigation, with a 10 MiB per-file limit and a 50 MiB combined limit. Frontend validation provides early feedback; server-side validation is authoritative. The supported extensions are text and source/configuration formats; PDF, DOCX, images, and OCR are not supported by this composer. Attachment contents are sent to the configured Assembly backend and processed in memory for the active run. The formatted attachment prompt context is limited to 24,000 characters, including context wrappers, and may be truncated. Relevant attachment text may be included in selected model-provider requests, subject to those providers' data-handling policies. Browser history stores attachment filename, media type, and size metadata, not the file body. Saved investigation answers may contain information derived from attachments.
