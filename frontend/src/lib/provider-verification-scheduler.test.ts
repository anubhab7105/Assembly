import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api-client", () => ({
  ApiClient: {
    catalog: vi.fn(),
    testKey: vi.fn(),
  },
}));

vi.mock("./key-vault", () => ({
  globalVault: {
    whileSaved: vi.fn(),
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
  getProviderKeyFingerprint: vi.fn(),
  saveProviderVerification: vi.fn(),
}));

import { ApiClient, type Catalog } from "./api-client";
import { globalVault } from "./key-vault";
import {
  PROVIDER_VERIFICATION_EVENT,
  PROVIDER_VERIFICATION_POLL_INTERVAL_MS,
  refreshProviderVerifications,
  startProviderVerificationScheduler,
  stopProviderVerificationScheduler,
} from "./provider-verification-scheduler";
import {
  getProviderKeyFingerprint,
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

/** The key is still saved, so the vault runs the action. */
const whileSaved: typeof globalVault.whileSaved = async (_provider, _key, action) => {
  await action();
  return true;
};
const unreadable = async () => { throw new Error("storage blocked"); };

describe("provider verification refresh scheduler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.whileSaved).mockImplementation(whileSaved);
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
    vi.mocked(getProviderKeyFingerprint).mockResolvedValue("test-key-fingerprint");
    vi.mocked(isProviderVerificationDue).mockReturnValue(true);
    vi.mocked(providerVerificationMatchesProvider).mockReturnValue(true);
    vi.mocked(saveProviderVerification).mockResolvedValue(undefined);
  });

  afterEach(() => {
    stopProviderVerificationScheduler();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.useRealTimers();
  });

  it("refreshes only enabled providers with saved keys and persists results", async () => {
    const summary = await refreshProviderVerifications();

    expect(summary).toEqual({ checked: 2, reused: 0, failed: 0, unavailable: false });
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
    expect(reused).toEqual({ checked: 0, reused: 1, failed: 0, unavailable: false });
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

    expect(summary.checked).toBe(0);
    expect(ApiClient.testKey).not.toHaveBeenCalled();
    expect(saveProviderVerification).not.toHaveBeenCalled();
  });

  it.each([
    ["another tab replaced or removed it", (async () => false) as typeof whileSaved, ["unknown"]],
    ["the keys are locked while it is looked up", (async (provider, key, action) => {
      vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
      return whileSaved(provider, key, action);
    }) as typeof whileSaved, []],
  ])("does not send a key when %s", async (_case, lookUp, shown) => {
    vi.mocked(globalVault.whileSaved).mockImplementationOnce(lookUp);
    const statuses: string[] = [];
    const onUpdate = (event: Event) => statuses.push((event as CustomEvent<{ status: string }>).detail.status);
    window.addEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);

    const summary = await refreshProviderVerifications({ providerId: "groq" });
    window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);

    expect(statuses).toEqual(shown);
    expect(globalVault.whileSaved).toHaveBeenCalledWith("groq", "groq-test-key", expect.any(Function));
    expect(summary).toEqual({ checked: 0, reused: 0, failed: 0, unavailable: false });
    expect(ApiClient.testKey).not.toHaveBeenCalled();
  });

  it("starts a check and saves its result while no other tab can change the key", async () => {
    const order: string[] = [];
    vi.mocked(globalVault.whileSaved).mockImplementation(async (provider, key, action) => {
      order.push("look up");
      await action();
      order.push("let go");
      return true;
    });
    vi.mocked(ApiClient.testKey).mockImplementation(async () => {
      order.push("send");
      await new Promise(resolve => setTimeout(resolve, 5));
      order.push("answer");
      return { status: "valid", verification: metadata };
    });
    vi.mocked(saveProviderVerification).mockImplementation(async () => { order.push("save"); });

    await refreshProviderVerifications({ providerId: "groq" });

    expect(order).toEqual(["look up", "send", "let go", "answer", "look up", "save", "let go"]);
  });

  it("says that checks are unavailable when the saved keys can't be read", async () => {
    vi.mocked(globalVault.whileSaved).mockImplementation(unreadable);

    const summary = await refreshProviderVerifications();

    expect(summary).toEqual({ checked: 0, reused: 0, failed: 0, unavailable: true });
    expect(ApiClient.testKey).not.toHaveBeenCalled();
  });

  it.each([
    ["drops it when another tab saved a new key", async () => false, ["testing", "unknown"], 0],
    ["shows it when the saved keys can't be read", unreadable, ["testing", "invalid"], 1],
  ])("does not save a late result but %s", async (_case, lookUp, shown, failed) => {
    vi.mocked(globalVault.whileSaved).mockImplementationOnce(whileSaved).mockImplementationOnce(lookUp);
    vi.mocked(ApiClient.testKey).mockResolvedValue({ status: "invalid" });
    const statuses: string[] = [];
    const onUpdate = (event: Event) => statuses.push((event as CustomEvent<{ status: string }>).detail.status);
    window.addEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);

    const summary = await refreshProviderVerifications({ providerId: "groq" });
    window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);

    expect(statuses).toEqual(shown);
    expect(summary).toMatchObject({ checked: 1, failed });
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
      PROVIDER_VERIFICATION_POLL_INTERVAL_MS,
    );
    expect(updates.length).toBeGreaterThan(0);

    window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);
    intervalSpy.mockRestore();
  });

  it("reports catalog request failures as unavailable, not as an empty success", async () => {
    vi.mocked(ApiClient.catalog).mockRejectedValueOnce(new Error("catalog unavailable"));

    const summary = await refreshProviderVerifications();

    expect(summary).toEqual({ checked: 0, reused: 0, failed: 0, unavailable: true });
    expect(ApiClient.testKey).not.toHaveBeenCalled();
  });

  it("keeps a successful empty catalog distinct from a catalog failure", async () => {
    vi.mocked(ApiClient.catalog).mockResolvedValueOnce({ providers: [], families: [] } as never);

    const summary = await refreshProviderVerifications();

    expect(summary).toEqual({ checked: 0, reused: 0, failed: 0, unavailable: false });
    expect(ApiClient.testKey).not.toHaveBeenCalled();
  });

  it("does not dispatch a key test if the tab becomes hidden before dispatch", async () => {
    vi.mocked(getProviderVerification).mockImplementationOnce(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      return null;
    });
    vi.mocked(globalVault.allKeys).mockResolvedValue({ groq: "groq-test-key" });

    const summary = await refreshProviderVerifications({ providerId: "groq" });

    expect(summary.checked).toBe(0);
    expect(ApiClient.testKey).not.toHaveBeenCalled();
  });

  it("does not publish a failure for a key replaced while its request is in flight", async () => {
    let keyReads = 0;
    vi.mocked(globalVault.getKey).mockImplementation(async () => {
      keyReads += 1;
      return keyReads <= 4 ? "groq-test-key" : "replacement-key";
    });
    vi.mocked(globalVault.allKeys).mockResolvedValue({ groq: "groq-test-key" });
    vi.mocked(ApiClient.testKey).mockRejectedValueOnce(new Error("network down"));
    const updates: Array<CustomEvent<{ status: string }>> = [];
    const onUpdate = (event: Event) => updates.push(event as CustomEvent<{ status: string }>);
    window.addEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);

    const summary = await refreshProviderVerifications({ providerId: "groq" });

    expect(summary.failed).toBe(0);
    expect(saveProviderVerification).not.toHaveBeenCalled();
    expect(updates.some(event => event.detail.status === "unreachable")).toBe(false);
    window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onUpdate);
  });

  it("does not start another batch after the vault locks", async () => {
    const fourProviderCatalog = {
      providers: [
        ...catalog.providers.slice(0, 2),
        { id: "provider-c", enabled: true, limits_ready: true, limits_issue: null, models: [{ id: "model-c" }] },
        { id: "provider-d", enabled: true, limits_ready: true, limits_issue: null, models: [{ id: "model-d" }] },
      ],
    } as unknown as Catalog;
    vi.mocked(ApiClient.catalog).mockResolvedValueOnce(fourProviderCatalog as never);
    vi.mocked(globalVault.allKeys).mockResolvedValue({
      groq: "groq-test-key",
      openrouter: "openrouter-test-key",
      "provider-c": "provider-c-key",
      "provider-d": "provider-d-key",
    });
    const activeKeys: Record<string, string> = {
      groq: "groq-test-key",
      openrouter: "openrouter-test-key",
      "provider-c": "provider-c-key",
      "provider-d": "provider-d-key",
    };
    vi.mocked(globalVault.getKey).mockImplementation(async providerId => activeKeys[providerId] ?? null);
    vi.mocked(ApiClient.testKey).mockImplementation(async () => {
      vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
      return { status: "valid", verification: metadata } as never;
    });

    const summary = await refreshProviderVerifications();

    expect(summary.checked).toBeLessThanOrEqual(3);
    expect(ApiClient.testKey).not.toHaveBeenCalledWith("provider-d", expect.anything());
  });

  it("does not start while the key vault is locked", () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    const intervalSpy = vi.spyOn(window, "setInterval");

    startProviderVerificationScheduler();

    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
  });
});
