/**
 * Privacy notice — single source of truth for the consent dialog text.
 *
 * Both the blocking first-run dialog (privacy-dialog.tsx) and the Settings
 * Privacy section (privacy-section.tsx) import these strings; docs/privacy.md
 * carries the same wording. Do not duplicate the text elsewhere.
 */

export const PRIVACY_NOTICE_VERSION = 7;

export const PRIVACY_ACK_KEY = "privacy_notice_ack";

export const GENERIC_PROVIDER_NOTE =
  "Check this provider's terms for how free-tier inputs are handled.";

export interface EnabledProviderNote {
  id: string;
  privacy_note?: string | null;
}

/** Web-mode dialog paragraphs (a)–(g), in order. */
export const WEB_PRIVACY_PARAGRAPHS: string[] = [
  "Assembly web mode sends your question, all saved model-provider keys (not only keys for selected models) and model choices to the hosted Assembly backend over HTTPS (localhost is used for local development). Preflight requests include all saved model-provider keys, independent of model selection; a key-test request includes only the provider key being tested; every run request includes all saved model-provider keys and any saved Tavily key, even when search is not used. When research runs, Assembly may send your full question as a search query to Tavily, Wikipedia, arXiv, Semantic Scholar or DuckDuckGo, depending on the search fallback path. Tavily receives it only when available and selected by that path; the other listed services do not require a Tavily key. Submitted keys are not persisted by the Assembly application.",
  "Saved web API keys stay in this browser across refreshes. Encryption at rest applies only to keys stored in the passphrase-protected vault (AES-256-GCM, with the key derived via PBKDF2), which is stored in IndexedDB with a localStorage fallback. Keys saved by earlier versions remain readable in browser storage until the vault is created; if migration cannot remove them, a readable plaintext copy can remain even after the encrypted key is saved. The passphrase and derived key are never stored; you create, unlock, and lock the vault in Settings. If you lose the passphrase, saved keys cannot be recovered. You can remove them in Settings, but if browser storage fails during removal, a key may remain saved. Clearing browser/site data removes them. Encryption at rest is not an OS-protected credential vault; same-origin JavaScript, including code injected through an XSS vulnerability, can read decrypted keys while the vault is unlocked.",
  "The Assembly application processes active request/run data in memory and does not write submitted web keys, questions or answers to its application database or disk. Its application logs record operational metadata (run id, tier, timings, counts and search-query lengths), not raw request bodies, search-query text or key values. Hosting providers may process network traffic and keep their own operational logs under their policies.",
  "Your run history and settings stay in this browser (IndexedDB, with the documented localStorage fallback). The hosted application does not persist web run content or submitted API keys.",
  "Each model provider handles your inputs under its own policy:",
  "Avoid sending sensitive or confidential information.",
];

/** Desktop-mode dialog paragraphs (shorter, no server wording). */
export const DESKTOP_PRIVACY_PARAGRAPHS: string[] = [
  "Desktop mode uses an Assembly backend running locally on your PC. Its requests do not pass through the hosted Assembly web backend.",
  "When research runs, Assembly may send your full question as a search query to Tavily, Wikipedia, arXiv, Semantic Scholar or DuckDuckGo, depending on the search fallback path. Tavily receives it only when available and selected by that path; the other listed services do not require a Tavily key.",
  "Desktop run history is stored locally in SQLite. UI settings and the current Settings key vault use the embedded WebView browser storage. Saved keys are encrypted at rest with a passphrase you choose (AES-256-GCM, with the key derived via PBKDF2); the passphrase and derived key are never stored, and a lost passphrase cannot be recovered. Same-origin JavaScript, including injected code in an XSS incident, can read decrypted keys while the vault is unlocked.",
  "Each model provider handles your inputs under its own policy:",
  "Avoid sending sensitive or confidential information.",
  "The current Settings flow stores passphrase-encrypted keys in the WebView browser profile (IndexedDB with a localStorage fallback; AES-256-GCM at rest). If browser storage fails during removal, a key may remain saved; clearing WebView site data removes the browser copy. Preflight requests send all saved model-provider keys to the local backend over loopback, independently of model selection; a key-test request sends only the provider key being tested. Every run request also sends all saved model-provider keys and any saved Tavily key, even when search is not used; the local backend makes provider requests. The repository has a Windows Credential Manager adapter, but the current Settings save flow does not use it as the primary key store.",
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
