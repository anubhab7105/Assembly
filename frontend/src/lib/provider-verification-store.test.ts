import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

const records = new Map<string, unknown>();
vi.mock("idb-keyval", () => ({
  get: vi.fn((key: string) => Promise.resolve(records.get(key))),
  set: vi.fn((key: string, value: unknown) => {
    records.set(key, value);
    return Promise.resolve();
  }),
  del: vi.fn((key: string) => {
    records.delete(key);
    return Promise.resolve();
  }),
}));

import {
  clearProviderVerifications,
  getProviderVerification,
  isProviderVerificationDue,
  providerVerificationMatchesProvider,
  saveProviderVerification,
} from "./provider-verification-store";

const API_KEY = "gsk-provider-verification-test-canary";
const VERIFIED_AT = "2026-12-06T08:00:00.000Z";
const metadata = {
  checked_at: VERIFIED_AT,
  provider_enabled: true,
  model_catalog_checked: true,
  models: [{ id: "openai/gpt-oss-20b", available: true, context_tokens: 131072 }],
  observed_quotas: [],
  unverified_fields: ["rpm"],
  quota_metadata_ready: true,
  quota_metadata_issue: null,
  note: "Read-only provider metadata check.",
};

describe("provider verification cache", () => {
  beforeEach(() => {
    records.clear();
    vi.stubGlobal("crypto", webcrypto as unknown as Crypto);
    vi.stubGlobal("indexedDB", {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("persists key-scoped metadata without storing the API key", async () => {
    await saveProviderVerification("groq", API_KEY, "valid", metadata, Date.parse(VERIFIED_AT));

    const serialized = JSON.stringify([...records.values()]);
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).toContain("key_fingerprint");
    expect(await getProviderVerification("groq", API_KEY)).toMatchObject({
      provider_id: "groq",
      status: "valid",
      verification: metadata,
    });
  });

  it("does not reuse verification from a different key or provider", async () => {
    await saveProviderVerification("groq", API_KEY, "valid", metadata, Date.parse(VERIFIED_AT));

    expect(await getProviderVerification("groq", "gsk-a-different-key")).toBeNull();
    expect(await getProviderVerification("openrouter", API_KEY)).toBeNull();
  });

  it("invalidates a cached model check when configured model IDs change", async () => {
    await saveProviderVerification("groq", API_KEY, "valid", metadata, Date.parse(VERIFIED_AT));
    const record = await getProviderVerification("groq", API_KEY);

    const currentProvider = {
      enabled: true,
      limits_ready: true,
      limits_issue: null,
      models: [{ id: "openai/gpt-oss-20b" }],
    };
    expect(providerVerificationMatchesProvider(record, currentProvider)).toBe(true);
    expect(providerVerificationMatchesProvider(record, {
      ...currentProvider,
      models: [{ id: "another-model" }],
    })).toBe(false);
    expect(providerVerificationMatchesProvider(record, {
      ...currentProvider,
      limits_ready: false,
    })).toBe(false);
  });

  it("marks successful checks due after 24 hours", async () => {
    const now = Date.parse(VERIFIED_AT);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    await saveProviderVerification("groq", API_KEY, "valid", metadata, now);
    const record = await getProviderVerification("groq", API_KEY);

    expect(record).not.toBeNull();
    expect(record!.retry_attempts).toBe(0);
    expect(isProviderVerificationDue(record, now + 22 * 60 * 60 * 1000)).toBe(false);
    expect(isProviderVerificationDue(record, now + 24 * 60 * 60 * 1000)).toBe(true);
  });

  it("uses shorter retry windows for rate limits and unreachable providers", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const now = Date.parse(VERIFIED_AT);
    await saveProviderVerification("groq", API_KEY, "rate_limited", undefined, now);
    const limited = await getProviderVerification("groq", API_KEY);
    expect(limited?.retry_attempts).toBe(1);
    expect(isProviderVerificationDue(limited, now + 4 * 60 * 1000)).toBe(false);
    expect(isProviderVerificationDue(limited, now + 5 * 60 * 1000)).toBe(true);

    await saveProviderVerification("groq", API_KEY, "rate_limited", undefined, now + 5 * 60 * 1000);
    const backedOff = await getProviderVerification("groq", API_KEY);
    expect(backedOff?.retry_attempts).toBe(2);
    expect(isProviderVerificationDue(backedOff, now + 13 * 60 * 1000)).toBe(false);
    expect(isProviderVerificationDue(backedOff, now + 15 * 60 * 1000)).toBe(true);

    await saveProviderVerification("groq", API_KEY, "unreachable", undefined, now);
    const unreachable = await getProviderVerification("groq", API_KEY);
    expect(unreachable?.retry_attempts).toBe(1);
    expect(isProviderVerificationDue(unreachable, now + 60 * 1000)).toBe(false);
    expect(isProviderVerificationDue(unreachable, now + 2 * 60 * 1000)).toBe(true);
  });

  it("removes provider-scoped cache entries when a key is removed", async () => {
    await saveProviderVerification("groq", API_KEY, "valid", metadata);
    await saveProviderVerification("openrouter", API_KEY, "valid", metadata);

    await clearProviderVerifications(["groq"]);

    expect(await getProviderVerification("groq", API_KEY)).toBeNull();
    expect(await getProviderVerification("openrouter", API_KEY)).not.toBeNull();
  });
});
