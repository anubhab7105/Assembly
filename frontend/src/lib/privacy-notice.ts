/**
 * Privacy notice — single source of truth for the Settings Privacy section.
 * Keep docs/privacy.md synchronized with these paragraphs.
 */

export const PRIVACY_NOTICE_VERSION = 11;
export const PRIVACY_ACK_KEY = "privacy_notice_ack";

export const GENERIC_PROVIDER_NOTE =
  "Review this provider's terms for input handling, retention, and usage.";

export interface EnabledProviderNote {
  id: string;
  privacy_note?: string | null;
}

export const WEB_PRIVACY_PARAGRAPHS: string[] = [
  "The source-controlled default workflow runs the Next.js frontend and FastAPI backend locally through the repository launcher. The deployment guide also configures the public Vercel frontend to use a separately deployed stateless APP_MODE=web FastAPI backend through NEXT_PUBLIC_API_URL. In that deployed configuration, preflight, key-test, and investigation requests are sent to the configured remote backend; a local checkout sends them to its local backend. Browser requests follow the configured API URL (`NEXT_PUBLIC_API_URL` or `window.ASSEMBLY_API_URL`); remote API URLs must use HTTPS because the frontend does not enforce the HTTPS scheme. Preflight and run requests include all saved model-provider keys regardless of model selection; a key-test request includes only the provider key being tested. A saved Tavily key is included in a run request only when Web Sources is active.",
  "Selected model providers receive the prompts, context, and supported attachment contents needed to perform their inference requests. When the Researcher role performs a search, the full investigation question may be sent as a search query to providers used by the search router: Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo. Research is conditional; provider errors or empty results can leave a run with no external sources. Each model and search provider handles submitted data under its own terms and retention practices.",
  "Saved provider keys are stored locally in this browser profile using IndexedDB with a localStorage fallback. By default, new keys are saved as readable text. They are not encrypted by Assembly and do not require a separate vault passphrase. Anyone with access to this browser profile, the operating-system account running it, or same-origin JavaScript (including injected code in an XSS incident) may be able to read saved keys. If you run Assembly locally, another project served on the same address and port counts as the same site for the browser, so it can read them too. Passphrase-encrypted vaults from older versions are migrated only after a one-time unlock with the previous passphrase, and you choose whether to keep a passphrase; if you no longer know it, choose Remove saved keys and add the provider keys again. A failed cleanup after migration can leave a copy of the old encrypted ciphertext in browser storage. Key removal clears remaining legacy encrypted records before committing the deletion; if cleanup fails, removal fails and the key remains saved so you can retry. If storage fails during removal, a key may remain saved. Clearing browser site data removes the browser-held copy.",
  "You can add a passphrase in Settings to encrypt saved keys. Assembly then saves them only as ciphertext in IndexedDB or localStorage (AES-256-GCM, with an encryption key derived from the passphrase using PBKDF2-HMAC-SHA-256 and 600,000 iterations). Each tab is unlocked separately until you lock, refresh or close it. If the encrypted keys cannot be saved, you see an error; readable text is never saved instead. If the browser stops during a change or cannot remove an older copy in localStorage, readable keys can stay there even while your keys are locked. You see a warning until they are gone. Assembly never saves the passphrase and cannot recover it; if you forget it, remove the saved keys and add them again. A script, extension or malware that can read the page while your keys are unlocked can still read them. Provider names, check results and one-way key fingerprints are not encrypted. A weak passphrase can be guessed by someone who copies the encrypted keys. Refresh any tab that was open before Assembly was updated. Until you do, it can still save readable keys, which stay readable until an updated tab is unlocked and encrypts them, and its Clear all keys button does not remove encrypted ones. Older readable copies can remain in the browser's files, backups or snapshots after you encrypt or remove a key; if a key may have been exposed, replace it at the provider.",
  "The local FastAPI service and the deployed stateless APP_MODE=web backend process active investigation requests in memory. The hosted backend does not persist web questions, answers, attachments, or submitted keys in an Assembly application database or on application disk. Application logs are limited to operational metadata such as run identifiers, tiers, timings, counts, and search-query lengths; they are not intended to record raw request bodies, full search queries, or key values. Separate desktop/development execution-history routes can use local SQLite when those routes are used; that database is not encrypted at rest by Assembly. Hosting providers may process network traffic and retain operational logs under their own policies.",
  "Investigation history, settings, usage data, and the privacy acknowledgment are stored in this browser using IndexedDB with a localStorage fallback. Browser history and settings are not encrypted by Assembly. You can export history where the UI offers export, delete saved history and keys in the app, or clear browser site data. Clearing site data can permanently remove browser-held records; browser storage is not a cross-device backup.",
  "The current chat composer accepts up to five supported UTF-8 text files per investigation, with a 256 KiB per-file limit and a 384 KiB combined limit. The shared frontend attachment validator and backend have separate, larger limits of 100 files per investigation, with a 10 MiB per-file limit and a 50 MiB combined limit. Frontend validation provides early feedback; server-side validation is authoritative. The supported extensions are text and source/configuration formats; PDF, DOCX, images, and OCR are not supported by this composer. Attachment contents are sent to the configured Assembly backend and processed in memory for the active run. The formatted attachment prompt context is limited to 24,000 characters, including context wrappers, and may be truncated. Relevant attachment text may be included in selected model-provider requests, subject to those providers' data-handling policies. Browser history stores attachment filename, media type, and size metadata, not the file body. Saved investigation answers may contain information derived from attachments.",
  "Assembly does not require user registration or an Assembly account. Local browser storage is controlled by this browser profile and may be cleared by browser settings, privacy tools, or device policies.",
  "Avoid sending sensitive or confidential information unless you have reviewed the handling terms of the configured model, search, and hosting providers."
];

export const DESKTOP_PRIVACY_PARAGRAPHS: string[] = [
  "The Tauri desktop shell is experimental and is not a released or independently supported product. The supported user workflow is the local browser-based workspace started by the repository launcher.",
  "When local development or desktop execution endpoints are used, requests go to the local FastAPI backend over loopback. The current Settings key vault uses browser/WebView storage; it is not OS-protected storage and does not use the Windows Credential Manager as its primary key store.",
  "Desktop/development execution-history routes can store execution records in local SQLite when those routes are used. That database is not encrypted at rest by Assembly. The browser history, settings, and key vault are separate browser/WebView storage.",
  "When the Researcher role performs a search, the full investigation question may be sent to providers used by the search router: Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo. Research is conditional and can return no external sources. Selected model providers receive the prompts, context, and supported attachment contents needed for inference.",
  "Saved provider keys in browser/WebView storage are local to that profile and are not protected by Windows Credential Manager. By default, they are saved as readable text and are not encrypted by Assembly. The current Settings flow does not use the Credential Manager adapter as its primary key store. Same-origin JavaScript may read saved keys while the workspace is open. Passphrase-encrypted vaults from older versions require a one-time unlock with the previous passphrase to migrate, or can be removed and re-added. A failed migration cleanup can leave the old encrypted ciphertext in browser/WebView storage. Key removal clears remaining legacy encrypted records before committing the deletion; if cleanup fails, the key remains saved and removal fails so you can retry.",
  "You can add a passphrase in Settings to encrypt saved keys. Assembly then saves them only as ciphertext in IndexedDB or localStorage, and each tab or window is unlocked separately until you lock, refresh or close it. If the browser or WebView stops during a change or cannot remove an older copy in localStorage, readable keys can stay there even while your keys are locked. You see a warning until they are gone. Assembly never saves the passphrase and cannot recover it; if you forget it, remove the saved keys and add them again. A script, extension or malware that can read the page while your keys are unlocked can still read them. Provider names, check results and one-way key fingerprints are not encrypted. A weak passphrase can be guessed by someone who copies the encrypted keys. Refresh any tab or window that was open before Assembly was updated. Until you do, it can still save readable keys, which stay readable until an updated one is unlocked and encrypts them, and its Clear all keys button does not remove encrypted ones. Older readable copies can remain in the browser or WebView files, backups or snapshots after you encrypt or remove a key; if a key may have been exposed, replace it at the provider.",
  "Each configured model provider and search provider applies its own data-handling, retention, and usage terms. Hosting providers may process network traffic and retain operational logs under their own policies.",
  "Avoid sending sensitive or confidential information unless you have reviewed the relevant provider terms."
];

export function providerNoteFor(provider: EnabledProviderNote): string {
  return provider.privacy_note || GENERIC_PROVIDER_NOTE;
}

export interface PrivacyAck {
  version: number;
  acknowledged_at: string;
}

export function needsAck(stored: PrivacyAck | null): boolean {
  if (!stored) return true;
  return stored.version !== PRIVACY_NOTICE_VERSION;
}

export function buildAck(): PrivacyAck {
  return {
    version: PRIVACY_NOTICE_VERSION,
    acknowledged_at: new Date().toISOString(),
  };
}
