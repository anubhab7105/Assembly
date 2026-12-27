import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { KeysManager } from "./keys-manager";
import { ToastProvider } from "./ui/toast";
import { ApiClient } from "@/lib/api-client";
import { refreshProviderVerifications } from "@/lib/provider-verification-scheduler";
import { clearProviderVerifications } from "@/lib/provider-verification-store";
import { globalVault } from "@/lib/key-vault";

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    ApiClient: {
      ...actual.ApiClient,
      wakeup: vi.fn(),
      catalog: vi.fn(),
      testKey: vi.fn(),
      clearAllKeys: vi.fn(),
    },
  };
});

vi.mock("@/lib/provider-verification-scheduler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/provider-verification-scheduler")>();
  return {
    ...actual,
    recordProviderVerification: vi.fn().mockResolvedValue(true),
    refreshProviderVerifications: vi.fn().mockResolvedValue({ checked: 0, reused: 0, failed: 0, unavailable: false }),
    removeProviderVerification: vi.fn().mockResolvedValue(undefined),
    startProviderVerificationScheduler: vi.fn(),
  };
});

vi.mock("@/lib/provider-verification-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/provider-verification-store")>();
  return {
    ...actual,
    clearProviderVerifications: vi.fn().mockResolvedValue(undefined),
    getProviderVerification: vi.fn().mockResolvedValue(null),
    isProviderVerificationDue: vi.fn().mockReturnValue(true),
  };
});

vi.mock("@/lib/key-vault", () => ({
  globalVault: {
    setKey: vi.fn(),
    removeKey: vi.fn(),
    getKey: vi.fn(),
    allKeys: vi.fn().mockResolvedValue({}),
    initialize: vi.fn().mockResolvedValue({ keys: {}, requiresLegacyUnlock: false }),
    hasPersisted: vi.fn().mockResolvedValue(false),
    hasLegacyEncrypted: vi.fn().mockResolvedValue(false),
    isUnlocked: vi.fn().mockReturnValue(false),
    unlock: vi.fn().mockResolvedValue({}),
    lock: vi.fn(),
    clearAll: vi.fn(),
  },
}));

const catalogFixture = {
  providers: [
    {
      id: "groq",
      enabled: true,
      limits_ready: true,
      key_url: "https://console.groq.com/keys",
      privacy_note: null,
      key_steps: ["Open the key page.", "Sign in.", "Press Test."],
      key_notes: null,
      sensitive_signup: null,
      models: [
        { id: "openai/gpt-oss-20b", family: "gpt-oss", roles: ["solver", "critic"], scope: "model" },
      ],
    },
    {
      id: "openrouter",
      enabled: true,
      limits_ready: true,
      key_url: "https://openrouter.ai/keys",
      privacy_note: null,
      key_steps: ["Open the key page.", "Create a key."],
      key_notes: null,
      sensitive_signup: null,
      models: [{ id: "x:free", family: "gemma", roles: ["solver", "critic"], scope: "account" }],
    },
  ],
  families: ["gemma", "gpt-oss"],
  recommended_order: ["groq", "openrouter"],
  minimum_families: 2,
  recommended_families: 3,
  sensitive_signup_fallback:
    "Check this during signup; if it asks for payment, skip this provider (Assembly is free-tier only)",
};

beforeEach(() => {
  vi.mocked(ApiClient.catalog).mockResolvedValue(catalogFixture as never);
  vi.mocked(ApiClient.wakeup).mockResolvedValue(undefined);
  vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
  vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, requiresLegacyUnlock: false });
  vi.mocked(globalVault.hasPersisted).mockResolvedValue(false);
  vi.mocked(globalVault.hasLegacyEncrypted).mockResolvedValue(false);
  vi.mocked(globalVault.allKeys).mockResolvedValue({});
  vi.mocked(globalVault.setKey).mockResolvedValue(undefined);
  vi.mocked(globalVault.clearAll).mockReset();
  vi.mocked(ApiClient.clearAllKeys).mockReset();
  vi.mocked(globalVault.initialize).mockClear();
  vi.mocked(globalVault.setKey).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE;
});

describe("KeysManager setup page (FR-30 snapshot)", () => {

  it("initializes local key storage and saves a key without creating a vault passphrase", async () => {
    const { container } = render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );
    const input = await screen.findByTestId("universal-save").then(() =>
      container.querySelector<HTMLInputElement>("#universal-key-input"),
    );
    if (!input) throw new Error("Universal key input was not rendered");

    vi.mocked(ApiClient.testKey).mockResolvedValue({ status: "valid", message: "Connected." } as never);
    vi.mocked(globalVault.getKey).mockResolvedValue("gsk-local-canary");
    fireEvent.change(input, { target: { value: "gsk-local-canary" } });
    fireEvent.click(screen.getByTestId("universal-save"));

    await waitFor(() => expect(globalVault.setKey).toHaveBeenCalledWith("groq", "gsk-local-canary"));
    expect(globalVault.initialize).toHaveBeenCalled();
    expect(screen.queryByText("Protect your API keys")).toBeNull();
    expect(screen.queryByTestId("vault-setup-prompt")).toBeNull();
  });

  it("keeps locally saved provider and search keys available without a lock control", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({
      keys: { groq: "gsk-saved-canary", tavily: "tvly-saved-canary" },
      requiresLegacyUnlock: false,
    });
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("provider-card-groq")).toBeDefined();
    expect(await screen.findByTestId("provider-card-tavily")).toBeDefined();
    expect(screen.queryByTestId("lock-vault")).toBeNull();
    expect(globalVault.lock).not.toHaveBeenCalled();
  });

  it("clears provider verification records when forgetting a locked vault", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, requiresLegacyUnlock: true });
    vi.mocked(globalVault.hasPersisted).mockResolvedValue(true);
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByTestId("forget-keys"));
    await waitFor(() => expect(globalVault.clearAll).toHaveBeenCalled());
    expect(clearProviderVerifications).toHaveBeenCalledWith(
      expect.arrayContaining(["gemini", "groq", "cerebras", "openrouter", "mistral", "huggingface", "nvidia"]),
    );
  });

  it("exposes a manual refresh-all action for saved provider keys", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.initialize).mockResolvedValue({
      keys: { groq: "gsk-saved-canary" },
      requiresLegacyUnlock: false,
    });
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByTestId("refresh-all-providers"));
    await waitFor(() => {
      expect(refreshProviderVerifications).toHaveBeenCalledWith({ force: true });
    });
  });

  it("gates key management in desktop mode until OS keyring integration (#93)", async () => {
    (window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop";
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    const gate = await screen.findByTestId("desktop-keys-unavailable");
    expect(gate.textContent).toContain("Desktop key management is not yet available");
    expect(gate.textContent).toContain("#93");
    expect(screen.queryByTestId("clear-all-keys")).toBeNull();
    expect(screen.queryByTestId("universal-save")).toBeNull();
    expect(globalVault.initialize).not.toHaveBeenCalled();
    expect(globalVault.setKey).not.toHaveBeenCalled();
    expect(ApiClient.clearAllKeys).not.toHaveBeenCalled();
  });

  it("clears browser keys without invoking OS keyring bulk delete", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.initialize).mockResolvedValue({
      keys: { groq: "gsk-saved-canary" },
      requiresLegacyUnlock: false,
    });
    vi.mocked(globalVault.clearAll).mockResolvedValue(undefined);
    vi.spyOn(window, "confirm").mockReturnValue(true);

    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByTestId("clear-all-keys"));
    await waitFor(() => expect(globalVault.clearAll).toHaveBeenCalledTimes(1));
    expect(ApiClient.clearAllKeys).not.toHaveBeenCalled();
  });

  it("does not wipe a concurrent Tavily save when clearAll completes after it", async () => {
    let resolveClear!: () => void;
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.initialize).mockResolvedValue({
      keys: { groq: "gsk-saved-canary" },
      requiresLegacyUnlock: false,
    });
    vi.mocked(globalVault.clearAll).mockReturnValue(
      new Promise<void>((resolve) => {
        resolveClear = resolve;
      }),
    );
    vi.mocked(globalVault.setKey).mockResolvedValue(undefined);
    vi.mocked(globalVault.allKeys).mockResolvedValue({ tavily: "tvly-new-canary" });
    vi.spyOn(window, "confirm").mockReturnValue(true);

    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByTestId("clear-all-keys"));
    fireEvent.change(screen.getByTestId("tavily-input"), { target: { value: "tvly-new-canary" } });
    fireEvent.click(screen.getByTestId("tavily-save"));
    await waitFor(() => expect(globalVault.setKey).toHaveBeenCalledWith("tavily", "tvly-new-canary"));

    resolveClear();
    expect(await screen.findByText("1 Active")).toBeDefined();
    expect(await screen.findByTestId("provider-card-tavily")).toBeDefined();
    expect(
      await screen.findByText(
        "Browser-stored keys were cleared, while a newer Tavily save was committed and preserved.",
      ),
    ).toBeDefined();
  });

  it("preserves a successful Tavily save when a later Tavily save fails", async () => {
    let resolveFirstSave!: () => void;
    let rejectSecondSave!: (err: Error) => void;
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, requiresLegacyUnlock: false });
    vi.mocked(globalVault.setKey)
      .mockReturnValueOnce(new Promise<void>((resolve) => { resolveFirstSave = resolve; }))
      .mockReturnValueOnce(new Promise<void>((_, reject) => { rejectSecondSave = reject; }));

    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    const input = await screen.findByTestId("tavily-input");
    fireEvent.change(input, { target: { value: "tvly-first-canary" } });
    fireEvent.click(screen.getByTestId("tavily-save"));
    fireEvent.change(input, { target: { value: "tvly-second-canary" } });
    fireEvent.click(screen.getByTestId("tavily-save"));

    rejectSecondSave(new Error("quota exceeded"));
    resolveFirstSave();
    expect(await screen.findByText("1 Active")).toBeDefined();
    expect(await screen.findByTestId("provider-card-tavily")).toBeDefined();
  });

  it("avoids inline style attributes on the hidden provider card container", async () => {
    const { container } = render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );
    const geminiCard = await screen.findByTestId("provider-card-gemini");
    const wrapper = geminiCard.parentElement?.parentElement;
    expect(wrapper?.getAttribute("style")).toBeNull();
    expect(container.querySelector("[style]")).toBeNull();
  });

  it("shows banner, stepper, copy-link, hint, why line and fallback", async () => {
    const { container } = render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );
    expect(await screen.findByTestId("minimum-to-start-banner")).toBeDefined();
    const readinessText = (await screen.findByTestId("minimum-to-start-text")).textContent ?? "";
    expect(readinessText).toContain("at least 2 distinct solver/critic model families");
    expect(readinessText).toContain("Three families are recommended");
    expect(await screen.findByTestId("stepper-groq")).toBeDefined();
    expect(await screen.findByTestId("copy-link-groq")).toBeDefined();
    expect((await screen.findByTestId("prefix-hint-groq")).textContent).toContain(
      "never blocks",
    );
    expect((await screen.findByTestId("why-groq")).textContent).toContain("gpt-oss");
    expect((await screen.findByTestId("signup-note-groq")).textContent).toContain(
      "skip this provider",
    );
    // Snapshot: 7 model providers plus the standalone Tavily search-key card.
    expect(container.querySelectorAll("[data-testid^='provider-card-']").length).toBe(8);
    expect(await screen.findByTestId("provider-card-tavily")).toBeDefined();
    expect((await screen.findByTestId("provider-card-tavily")).textContent).toContain(
      "keyless sources",
    );
    expect(await screen.findByTestId("tavily-input")).toBeDefined();
    expect(await screen.findByTestId("tavily-save")).toBeDefined();
    // Persistent vault: saved keys survive refresh; the legacy unlock
    // prompt appears only for pre-fix encrypted blobs.
    expect((await screen.findByTestId("persisted-banner")).textContent).toContain(
      "stored locally",
    );
    expect(screen.getAllByText(
      /Stored locally in this browser profile; sent to the configured Assembly backend for preflight, key tests, and runs, then used for provider requests\./i,
    )).toHaveLength(7);
    expect(screen.getByText(
      /Stored in this browser; sent to the configured Assembly backend only with a run request when Web Sources is active\. Search providers may receive the full investigation question when research runs\./i,
    )).toBeDefined();
    expect(screen.queryByTestId("memory-only-banner")).toBeNull();
    expect(screen.queryByTestId("unlock-prompt")).toBeNull();
  });
});
