import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api-client", () => ({
  ApiClient: {
    catalog: vi.fn(),
    testKey: vi.fn(),
  },
}));

vi.mock("./key-vault", () => ({
  globalVault: {
    isUnlocked: vi.fn(),
    allKeys: vi.fn(),
    getKey: vi.fn(),
  },
}));

vi.mock("./provider-verification-store", () => ({
  deleteProviderVerification: vi.fn(),
  getProviderVerification: vi.fn(),
  isProviderVerificationDue: vi.fn(),
  providerVerificationMatchesProvider: vi.fn(),
  saveProviderVerification: vi.fn(),
}));

import { ApiClient, type Catalog } from "./api-client";
import { globalVault } from "./key-vault";
import {
  PROVIDER_VERIFICATION_EVENT,
  PROVIDER_VERIFICATION_REFRESH_INTERVAL_MS,
  refreshProviderVerifications,
  startProviderVerificationScheduler,
  stopProviderVerificationScheduler,
} from "./provider-verification-scheduler";
import {
  getProviderVerification,
  isProviderVerificationDue,
  providerVerificationMatchesProvider,
  saveProviderVerification,
} from "./provider-verification-store";

const metadata = {
  checked_at: "2026-12-06T08:00:00.000Z",
  provider_enabled: true,
  model_catalog_checked: true,
  models: [{ id: "model-a", available: true }],
  observed_quotas: [],
  unverified_fields: ["rpm"],
  quota_metadata_ready: true,
  quota_metadata_issue: null,
  note: "Read-only verification.",
};

const catalog = {
  providers: [
    { id: "groq", enabled: true, limits_ready: true, limits_issue: null, models: [{ id: "model-a" }] },
    { id: "openrouter", enabled: true, limits_ready: true, limits_issue: null, models: [{ id: "model-b" }] },
    { id: "disabled", enabled: false, limits_ready: false, limits_issue: "disabled", models: [{ id: "model-c" }] },
  ],
} as unknown as Catalog;

describe("provider verification refresh scheduler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.allKeys).mockResolvedValue({
      groq: "groq-test-key",
      openrouter: "openrouter-test-key",
      disabled: "disabled-test-key",
    });
    vi.mocked(globalVault.getKey).mockImplementation(async providerId =>
      providerId === "groq" ? "groq-test-key" : "openrouter-test-key",
    );
    vi.mocked(ApiClient.catalog).mockResolvedValue(catalog as never);
    vi.mocked(ApiClient.testKey).mockResolvedValue({
      status: "valid",
      verification: metadata,
    });
    vi.mocked(getProviderVerification).mockResolvedValue(null);
    vi.mocked(isProviderVerificationDue).mockReturnValue(true);
    vi.mocked(providerVerificationMatchesProvider).mockReturnValue(true);
    vi.mocked(saveProviderVerification).mockResolvedValue(undefined);
  });

  afterEach(() => {
    stopProviderVerificationScheduler();
    vi.useRealTimers();
  });

  it("refreshes only enabled providers with saved keys and persists results", async () => {
    const summary = await refreshProviderVerifications();

    expect(summary).toEqual({ checked: 2, reused: 0, failed: 0 });
    expect(ApiClient.testKey).toHaveBeenCalledTimes(2);
    expect(ApiClient.testKey).toHaveBeenCalledWith("groq", "groq-test-key");
    expect(ApiClient.testKey).toHaveBeenCalledWith("openrouter", "openrouter-test-key");
    expect(ApiClient.testKey).not.toHaveBeenCalledWith("disabled", expect.anything());
    expect(saveProviderVerification).toHaveBeenCalledTimes(2);
  });

  it("reuses fresh records unless a manual force refresh is requested", async () => {
    vi.mocked(getProviderVerification).mockResolvedValue({
      version: 1,
      provider_id: "groq",
      key_fingerprint: "fingerprint",
      status: "valid",
      checked_at: "2026-12-06T08:00:00.000Z",
      next_check_at: "2026-12-07T08:00:00.000Z",
      verification: metadata,
    });
    vi.mocked(isProviderVerificationDue).mockReturnValue(false);
    vi.mocked(globalVault.allKeys).mockResolvedValue({ groq: "groq-test-key" });

    const reused = await refreshProviderVerifications();
    expect(reused).toEqual({ checked: 0, reused: 1, failed: 0 });
    expect(ApiClient.testKey).not.toHaveBeenCalled();

    const refreshed = await refreshProviderVerifications({ force: true });
    expect(refreshed.checked).toBe(1);
    expect(ApiClient.testKey).toHaveBeenCalledTimes(1);
  });

  it("queues a manual force refresh behind an in-progress startup pass", async () => {
    let releaseFirstCatalog: ((value: Catalog) => void) | undefined;
    vi.mocked(ApiClient.catalog).mockImplementationOnce(
      () => new Promise<Catalog>(resolve => { releaseFirstCatalog = resolve; }),
    );

    const startup = refreshProviderVerifications();
    await vi.waitFor(() => expect(ApiClient.catalog).toHaveBeenCalledTimes(1));
    const manual = refreshProviderVerifications({ force: true });
    releaseFirstCatalog?.(catalog as never);

    const [startupResult, manualResult] = await Promise.all([startup, manual]);
    expect(startupResult.checked).toBe(2);
    expect(manualResult.checked).toBe(2);
    expect(ApiClient.catalog).toHaveBeenCalledTimes(2);
  });

  it("persists transport failures as unreachable with a retry window", async () => {
    vi.mocked(globalVault.allKeys).mockResolvedValue({ groq: "groq-test-key" });
    vi.mocked(ApiClient.testKey).mockRejectedValueOnce(new Error("network down"));

    const summary = await refreshProviderVerifications();

    expect(summary.failed).toBe(1);
    expect(saveProviderVerification).toHaveBeenCalledWith(
      "groq",
      "groq-test-key",
      "unreachable",
      undefined,
    );
  });

  it("does not persist an in-flight result after the saved key changes", async () => {
    vi.mocked(globalVault.allKeys).mockResolvedValue({ groq: "old-key" });
    vi.mocked(globalVault.getKey).mockResolvedValue("new-key");

    const summary = await refreshProviderVerifications({ providerId: "groq" });

    expect(summary.checked).toBe(1);
    expect(saveProviderVerification).not.toHaveBeenCalled();
  });

  it("starts a tab-lifetime periodic scheduler and refreshes after startup", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    const updates: Event[] = [];
    const onUpdate = (event: Event) => updates.push(event);
    window.addEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);

    startProviderVerificationScheduler();
    await vi.waitFor(() => expect(saveProviderVerification).toHaveBeenCalledTimes(2));

    expect(intervalSpy).toHaveBeenCalledWith(
      expect.any(Function),
      PROVIDER_VERIFICATION_REFRESH_INTERVAL_MS,
    );
    expect(updates.length).toBeGreaterThan(0);

    window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);
    intervalSpy.mockRestore();
  });

  it("does not start while the key vault is locked", () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    const intervalSpy = vi.spyOn(window, "setInterval");

    startProviderVerificationScheduler();

    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
  });
});
