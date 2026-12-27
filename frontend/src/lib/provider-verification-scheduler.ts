import { ApiClient, type KeyMetadataVerification } from "./api-client";
import { globalVault } from "./key-vault";
import {
  deleteProviderVerification,
  getProviderKeyFingerprint,
  getProviderVerification,
  isProviderVerificationDue,
  providerVerificationMatchesProvider,
  saveProviderVerification,
  type ProviderKeyStatus,
} from "./provider-verification-store";

export const PROVIDER_VERIFICATION_EVENT = "assembly:provider-verification-updated";
export const PROVIDER_VERIFICATION_POLL_INTERVAL_MS = 60 * 1000;

export interface ProviderVerificationUpdate {
  providerId: string;
  keyFingerprint: string;
  /** `unknown` ends `testing` when there is no result for this key. */
  status: ProviderKeyStatus | "testing" | "unknown";
  verification?: KeyMetadataVerification;
}

export interface ProviderRefreshSummary {
  checked: number;
  reused: number;
  failed: number;
  unavailable: boolean;
}

interface RefreshOptions {
  force?: boolean;
  providerId?: string;
}

let schedulerStarted = false;
let refreshInFlight: Promise<ProviderRefreshSummary> | null = null;
let queuedForcedRefresh: Promise<ProviderRefreshSummary> | null = null;
let refreshInterval: number | null = null;
let lastWakeRefresh = 0;
let wakeRefreshHandler: (() => void) | null = null;

function publish(update: ProviderVerificationUpdate): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ProviderVerificationUpdate>(
    PROVIDER_VERIFICATION_EVENT,
    { detail: update },
  ));
}

export async function recordProviderVerification(
  providerId: string,
  key: string,
  result: {
    status: ProviderKeyStatus;
    verification?: KeyMetadataVerification;
  },
): Promise<boolean> {
  const keyIsCurrent = async () => {
    if (!globalVault.isUnlocked()) return false;
    const currentKey = await globalVault.getKey(providerId).catch(() => null);
    return globalVault.isUnlocked() && currentKey === key;
  };

  if (!await keyIsCurrent()) return false;
  const keyFingerprint = await getProviderKeyFingerprint(providerId, key);
  if (!keyFingerprint || !await keyIsCurrent()) return false;
  // Each provider has one saved result. A late one must not replace the result for a
  // key that another tab has saved in the meantime. If storage can't be read, the
  // result is only shown.
  const saved = await globalVault.whileSaved({ [providerId]: key }, () =>
    saveProviderVerification(providerId, key, result.status, result.verification),
  ).catch(() => null);
  if (saved === false) {
    publish({ providerId, keyFingerprint, status: "unknown" });
    return false;
  }
  // Recheck after the asynchronous write: a replacement or Forget may have
  // happened while storage was persisting the result.
  if (!await keyIsCurrent()) return false;

  publish({
    providerId,
    keyFingerprint,
    status: result.status,
    ...(result.verification ? { verification: result.verification } : {}),
  });
  return true;
}

/**
 * Refresh stale key-scoped observations. This is read-only: it never changes
 * models.yaml and never treats authentication/model discovery as quota proof.
 */
export function refreshProviderVerifications(
  options: RefreshOptions = {},
): Promise<ProviderRefreshSummary> {
  if (refreshInFlight) {
    if (!options.force) return refreshInFlight;
    if (queuedForcedRefresh) return queuedForcedRefresh;

    // A manual force refresh must not be swallowed by a non-forced startup
    // pass. Queue one forced pass after the current request batch completes.
    const current = refreshInFlight;
    const queued = current
      .catch(() => ({ checked: 0, reused: 0, failed: 0, unavailable: true }))
      .then(() => refreshProviderVerifications(options))
      .finally(() => {
        queuedForcedRefresh = null;
      });
    queuedForcedRefresh = queued;
    return queued;
  }

  const pending = performRefresh(options).finally(() => {
    refreshInFlight = null;
  });
  refreshInFlight = pending;
  return pending;
}

function isSchedulerActive(): boolean {
  return typeof document !== "undefined"
    && document.visibilityState === "visible"
    && globalVault.isUnlocked();
}

async function isCurrentUnlockedKey(providerId: string, expectedKey: string): Promise<boolean> {
  if (!isSchedulerActive()) return false;
  const currentKey = await globalVault.getKey(providerId).catch(() => null);
  return currentKey === expectedKey && isSchedulerActive();
}

async function performRefresh(options: RefreshOptions): Promise<ProviderRefreshSummary> {
  const summary: ProviderRefreshSummary = { checked: 0, reused: 0, failed: 0, unavailable: false };
  if (!isSchedulerActive()) return summary;

  let keys: Record<string, string>;
  try {
    keys = await globalVault.allKeys();
  } catch {
    return { ...summary, unavailable: true };
  }
  if (!isSchedulerActive()) return summary;

  let catalog: Awaited<ReturnType<typeof ApiClient.catalog>>;
  try {
    catalog = await ApiClient.catalog();
  } catch {
    // A failed catalog request is not equivalent to a successful empty catalog.
    return { ...summary, unavailable: true };
  }
  if (!isSchedulerActive()) return summary;

  const providers = catalog.providers.filter(provider =>
    provider.enabled
    && (!options.providerId || provider.id === options.providerId)
    && typeof keys[provider.id] === "string"
    && keys[provider.id].trim().length > 0,
  );

  // Limit parallel key checks so startup/focus does not create a request burst.
  const concurrency = 3;
  for (let offset = 0; offset < providers.length; offset += concurrency) {
    if (!isSchedulerActive()) return summary;
    const batch = providers.slice(offset, offset + concurrency);
    await Promise.all(batch.map(async provider => {
      const key = keys[provider.id];
      if (!await isCurrentUnlockedKey(provider.id, key)) return;

      const cached = await getProviderVerification(provider.id, key);
      if (!await isCurrentUnlockedKey(provider.id, key)) return;
      const keyFingerprint = await getProviderKeyFingerprint(provider.id, key);
      if (!keyFingerprint || !await isCurrentUnlockedKey(provider.id, key)) return;

      const catalogStillMatches = providerVerificationMatchesProvider(cached, provider);
      if (!options.force && catalogStillMatches && !isProviderVerificationDue(cached)) {
        summary.reused += 1;
        publish({
          providerId: provider.id,
          keyFingerprint,
          status: cached!.status,
          ...(cached!.verification ? { verification: cached!.verification } : {}),
        });
        return;
      }

      // Recheck immediately before dispatch so queued work does not send a key
      // after the vault locks, the tab hides, or any tab changes the saved credential.
      // The request starts while no tab can change it. Other tabs don't have to wait for the answer.
      const sent: { request?: ReturnType<typeof ApiClient.testKey> } = {};
      const saved = await globalVault.whileSaved({ [provider.id]: key }, () => {
        if (!isSchedulerActive()) return;
        publish({ providerId: provider.id, keyFingerprint, status: "testing" });
        summary.checked += 1;
        sent.request = ApiClient.testKey(provider.id, key);
        // It is awaited below. Until then, a failure must not count as unhandled.
        sent.request.catch(() => undefined);
      }).catch(() => null);
      if (saved === null) summary.unavailable = true;
      if (saved === false) publish({ providerId: provider.id, keyFingerprint, status: "unknown" });
      if (!sent.request) return;
      let result: Awaited<ReturnType<typeof ApiClient.testKey>>;
      try {
        result = await sent.request;
      } catch {
        // A failure update is emitted only while the vault can still confirm
        // that this exact credential remains saved.
        if (!await isCurrentUnlockedKey(provider.id, key)) return;
        const recorded = await recordProviderVerification(provider.id, key, { status: "unreachable" });
        if (recorded) summary.failed += 1;
        return;
      }

      if (!await isCurrentUnlockedKey(provider.id, key)) return;
      const recorded = await recordProviderVerification(provider.id, key, {
        status: result.status,
        verification: result.verification,
      });
      if (!recorded) return;
      if (result.status === "invalid" || result.status === "unreachable" || result.status === "rate_limited" || result.status === "model_unavailable") {
        summary.failed += 1;
      }
    }));

    // Do not begin another batch if a lifecycle transition happened during the
    // previous requests. Each task also performs its own pre-dispatch check.
    if (!isSchedulerActive()) return summary;
  }
  return summary;
}

/**
 * Start one tab-lifetime scheduler after the local key store is ready (and any legacy encrypted records are migrated or forgotten).
 * The singleton survives client-side route changes and stops naturally when
 * the application tab closes. Every wake-up is cache-aware and checks only
 * stale/due records; hidden tabs do not issue provider requests.
 */
export function startProviderVerificationScheduler(): void {
  if (typeof window === "undefined" || schedulerStarted || !globalVault.isUnlocked()) return;
  schedulerStarted = true;
  void refreshProviderVerifications();

  // A short cache-aware poll observes next_check_at deadlines. The refresh
  // itself remains due-only, so this does not trigger hourly provider probes.
  refreshInterval = window.setInterval(() => {
    if (isSchedulerActive()) {
      void refreshProviderVerifications();
    }
  }, PROVIDER_VERIFICATION_POLL_INTERVAL_MS);

  const refreshOnWake = () => {
    if (document.visibilityState !== "visible" || !globalVault.isUnlocked()) return;
    const now = Date.now();
    if (now - lastWakeRefresh < 60_000) return;
    lastWakeRefresh = now;
    void refreshProviderVerifications();
  };
  wakeRefreshHandler = refreshOnWake;
  window.addEventListener("focus", refreshOnWake);
  document.addEventListener("visibilitychange", refreshOnWake);
}

/** Stop the singleton scheduler; exported for tests and explicit lifecycle teardown. */
export function stopProviderVerificationScheduler(): void {
  if (typeof window !== "undefined" && wakeRefreshHandler) {
    window.removeEventListener("focus", wakeRefreshHandler);
    document.removeEventListener("visibilitychange", wakeRefreshHandler);
  }
  if (refreshInterval !== null && typeof window !== "undefined") {
    window.clearInterval(refreshInterval);
  }
  refreshInterval = null;
  wakeRefreshHandler = null;
  schedulerStarted = false;
  lastWakeRefresh = 0;
  queuedForcedRefresh = null;
}

export async function removeProviderVerification(providerId: string): Promise<void> {
  await deleteProviderVerification(providerId);
}
