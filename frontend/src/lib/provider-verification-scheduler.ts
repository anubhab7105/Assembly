import { ApiClient, type KeyMetadataVerification } from "./api-client";
import { globalVault } from "./key-vault";
import {
  deleteProviderVerification,
  getProviderVerification,
  isProviderVerificationDue,
  providerVerificationMatchesProvider,
  saveProviderVerification,
  type ProviderKeyStatus,
} from "./provider-verification-store";

export const PROVIDER_VERIFICATION_EVENT = "assembly:provider-verification-updated";
export const PROVIDER_VERIFICATION_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ProviderVerificationUpdate {
  providerId: string;
  status: ProviderKeyStatus | "testing";
  verification?: KeyMetadataVerification;
}

export interface ProviderRefreshSummary {
  checked: number;
  reused: number;
  failed: number;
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
): Promise<void> {
  await saveProviderVerification(providerId, key, result.status, result.verification);
  publish({
    providerId,
    status: result.status,
    ...(result.verification ? { verification: result.verification } : {}),
  });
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
      .catch(() => ({ checked: 0, reused: 0, failed: 0 }))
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

async function performRefresh(options: RefreshOptions): Promise<ProviderRefreshSummary> {
  const summary: ProviderRefreshSummary = { checked: 0, reused: 0, failed: 0 };
  if (!globalVault.isUnlocked()) return summary;

  let keys: Record<string, string>;
  try {
    keys = await globalVault.allKeys();
  } catch {
    return summary;
  }

  let catalog: Awaited<ReturnType<typeof ApiClient.catalog>>;
  try {
    catalog = await ApiClient.catalog();
  } catch {
    return summary;
  }

  const providers = catalog.providers.filter(provider =>
    provider.enabled
    && (!options.providerId || provider.id === options.providerId)
    && typeof keys[provider.id] === "string"
    && keys[provider.id].trim().length > 0,
  );

  // Limit parallel key checks so startup/focus does not create a request burst.
  const concurrency = 3;
  for (let offset = 0; offset < providers.length; offset += concurrency) {
    const batch = providers.slice(offset, offset + concurrency);
    await Promise.all(batch.map(async provider => {
      const key = keys[provider.id];
      const cached = await getProviderVerification(provider.id, key);
      const catalogStillMatches = providerVerificationMatchesProvider(cached, provider);
      if (!options.force && catalogStillMatches && !isProviderVerificationDue(cached)) {
        summary.reused += 1;
        publish({
          providerId: provider.id,
          status: cached!.status,
          ...(cached!.verification ? { verification: cached!.verification } : {}),
        });
        return;
      }

      publish({ providerId: provider.id, status: "testing" });
      summary.checked += 1;
      try {
        const result = await ApiClient.testKey(provider.id, key);
        // A key can be replaced/removed while the request is in flight. Never
        // publish or persist a result for a credential that is no longer saved.
        const currentKey = await globalVault.getKey(provider.id);
        if (currentKey !== key) return;

        await recordProviderVerification(provider.id, key, {
          status: result.status,
          verification: result.verification,
        });
        if (result.status === "invalid" || result.status === "unreachable" || result.status === "rate_limited" || result.status === "model_unavailable") {
          summary.failed += 1;
        }
      } catch {
        // Persist a transient failure only if the same key is still saved.
        // This activates the jittered exponential retry window instead of
        // repeating a failed request on every focus/visibility wake.
        try {
          const currentKey = await globalVault.getKey(provider.id);
          if (currentKey === key) {
            await recordProviderVerification(provider.id, key, { status: "unreachable" });
          }
        } catch {
          // The vault may have been locked during the request; discard the result.
        }
        summary.failed += 1;
        publish({ providerId: provider.id, status: "unreachable" });
      }
    }));
  }
  return summary;
}

/**
 * Start one tab-lifetime scheduler after the encrypted vault is unlocked.
 * The singleton survives client-side route changes and stops naturally when
 * the application tab closes. Every wake-up is cache-aware and checks only
 * stale/due records; hidden tabs do not issue provider requests.
 */
export function startProviderVerificationScheduler(): void {
  if (typeof window === "undefined" || schedulerStarted || !globalVault.isUnlocked()) return;
  schedulerStarted = true;
  void refreshProviderVerifications();

  refreshInterval = window.setInterval(() => {
    if (document.visibilityState === "visible" && globalVault.isUnlocked()) {
      void refreshProviderVerifications();
    }
  }, PROVIDER_VERIFICATION_REFRESH_INTERVAL_MS);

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
