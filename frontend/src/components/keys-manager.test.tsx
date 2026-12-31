import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { KeysManager } from "./keys-manager";
import { ToastProvider } from "./ui/toast";
import { ApiClient } from "@/lib/api-client";
import { PROVIDER_VERIFICATION_EVENT, refreshProviderVerifications } from "@/lib/provider-verification-scheduler";
import { clearProviderVerifications } from "@/lib/provider-verification-store";
import {
  globalVault,
  KeyChangeBlockedError,
  KeyStorageError,
  TwoKeysError,
  UndoFailedError,
  VaultLockedError,
  VaultOutOfReachError,
  WeakPassphraseError,
} from "@/lib/key-vault";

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
      freshness: vi.fn(),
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
    getProviderKeyFingerprint: vi.fn().mockResolvedValue("fingerprint"),
    getProviderVerification: vi.fn().mockResolvedValue(null),
    isProviderVerificationDue: vi.fn().mockReturnValue(true),
  };
});

vi.mock("@/lib/key-vault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/key-vault")>()),
  globalVault: {
    setKey: vi.fn(),
    removeKey: vi.fn(),
    getKey: vi.fn(),
    allKeys: vi.fn().mockResolvedValue({}),
    initialize: vi.fn().mockResolvedValue({ keys: {}, status: "passwordless" }),
    getStatus: vi.fn(),
    getLockedVault: vi.fn(),
    getWarning: vi.fn(),
    isUnlocked: vi.fn().mockReturnValue(false),
    unlock: vi.fn(),
    migrateLegacy: vi.fn(),
    enableProtection: vi.fn(),
    changePassphrase: vi.fn(),
    disableProtection: vi.fn(),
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
  for (const method of Object.values(globalVault)) vi.mocked(method).mockReset();
  vi.mocked(ApiClient.catalog).mockResolvedValue(catalogFixture as never);
  vi.mocked(ApiClient.wakeup).mockResolvedValue(undefined);
  vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
  vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
  vi.mocked(globalVault.getStatus).mockReturnValue("passwordless");
  vi.mocked(globalVault.allKeys).mockResolvedValue({});
  vi.mocked(globalVault.setKey).mockResolvedValue(undefined);
  vi.mocked(ApiClient.clearAllKeys).mockReset();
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
      status: "passwordless",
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
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "legacy" });
    vi.mocked(globalVault.getStatus).mockReturnValue("legacy");
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByText("Forgot your passphrase?"));
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    fireEvent.click(await screen.findByTestId("forget-keys"));
    await waitFor(() => expect(globalVault.clearAll).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("unlock-prompt")).toBeNull());
    expect(clearProviderVerifications).toHaveBeenCalledWith(
      expect.arrayContaining(["gemini", "groq", "cerebras", "openrouter", "mistral", "huggingface", "nvidia"]),
    );
  });

  it("exposes a manual refresh-all action for saved provider keys", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.initialize).mockResolvedValue({
      keys: { groq: "gsk-saved-canary" },
      status: "passwordless",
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
      status: "passwordless",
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
      status: "passwordless",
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
    await waitFor(() => expect(globalVault.clearAll).toHaveBeenCalledTimes(1));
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
    expect(screen.getByLabelText("Remove Tavily key")).toBeDefined();
    expect(screen.queryByTestId("remove-groq")).toBeNull();
  });

  it("clears a Tavily key that was saved before the clear started", async () => {
    vi.mocked(globalVault.clearAll).mockResolvedValue(undefined);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    fireEvent.change(await screen.findByTestId("tavily-input"), { target: { value: "tvly-old-canary" } });
    fireEvent.click(screen.getByTestId("tavily-save"));
    await screen.findByLabelText("Remove Tavily key");

    fireEvent.click(screen.getByTestId("clear-all-keys"));
    expect(await screen.findByText("Browser-stored keys were removed.")).toBeDefined();
    expect(screen.queryByLabelText("Remove Tavily key")).toBeNull();
  });

  it("keeps showing the newer Tavily key when an older save finishes last", async () => {
    let resolveOlder!: () => void;
    vi.mocked(globalVault.setKey)
      .mockReturnValueOnce(new Promise<void>((resolve) => { resolveOlder = resolve; }))
      .mockResolvedValueOnce(undefined);
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    const input = await screen.findByTestId("tavily-input");
    fireEvent.change(input, { target: { value: "tvly-canary-aaaa" } });
    fireEvent.click(screen.getByTestId("tavily-save"));
    fireEvent.change(input, { target: { value: "tvly-canary-bbbb" } });
    fireEvent.click(screen.getByTestId("tavily-save"));
    await waitFor(() => expect(input.getAttribute("placeholder")).toMatch(/bbbb$/));

    await act(async () => resolveOlder());
    expect(input.getAttribute("placeholder")).toMatch(/bbbb$/);
  });

  it("preserves a successful Tavily save when a later Tavily save fails", async () => {
    let resolveFirstSave!: () => void;
    let rejectSecondSave!: (err: Error) => void;
    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    vi.mocked(globalVault.setKey)
      .mockReturnValueOnce(new Promise<void>((resolve) => { resolveFirstSave = resolve; }))
      .mockReturnValueOnce(new Promise<void>((_, reject) => { rejectSecondSave = reject; }));

    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );

    const input = await screen.findByTestId("tavily-input");
    fireEvent.change(input, { target: { value: "tvly-canary-aaaa" } });
    fireEvent.click(screen.getByTestId("tavily-save"));
    fireEvent.change(input, { target: { value: "tvly-canary-bbbb" } });
    fireEvent.click(screen.getByTestId("tavily-save"));

    rejectSecondSave(new Error("quota exceeded"));
    resolveFirstSave();
    expect(await screen.findByText("quota exceeded")).toBeDefined();
    expect(await screen.findByText("1 Active")).toBeDefined();
    // The placeholder shows the end of the saved key, so this is the first key and not the rejected one.
    expect(input.getAttribute("placeholder")).toMatch(/aaaa$/);
    expect(screen.getByLabelText("Remove Tavily key")).toBeDefined();
  });

  it("avoids inline style attributes on the hidden provider card container", async () => {
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );
    const geminiCard = await screen.findByTestId("provider-card-gemini");
    const wrapper = geminiCard.parentElement?.parentElement;
    expect(wrapper?.getAttribute("style")).toBeNull();
    // The invisible container must not intercept taps on the visible page.
    expect(wrapper?.classList.contains("pointer-events-none")).toBe(true);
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

describe("Passphrase protection in Settings", () => {
  const type = (testId: string, value: string) =>
    fireEvent.change(screen.getByTestId(testId), { target: { value } });
  const isDisabled = (testId: string) =>
    (screen.getByTestId(testId) as HTMLButtonElement).disabled;

  function renderManager() {
    render(
      <ToastProvider>
        <KeysManager />
      </ToastProvider>,
    );
  }

  it("says keys are readable text and turns encryption on with a repeated passphrase", async () => {
    renderManager();
    expect((await screen.findByTestId("key-protection-state")).textContent).toBe("Off");
    expect(screen.getByTestId("key-protection").textContent).toContain("saved as readable text");
    expect(screen.queryByTestId("lock-vault")).toBeNull();

    fireEvent.click(screen.getByTestId("enable-protection"));
    type("new-passphrase", "seven quiet");
    type("repeat-passphrase", "seven quiet");
    expect(isDisabled("key-protection-submit")).toBe(true);
    expect(document.activeElement).toBe(screen.getByTestId("new-passphrase"));
    type("new-passphrase", "seven quiet rivers");
    expect(isDisabled("key-protection-submit")).toBe(true);
    expect(screen.getByTestId("passphrase-mismatch").textContent).toContain("don't match yet");
    type("repeat-passphrase", "seven quiet rivers");
    expect(screen.getByTestId("passphrase-mismatch").textContent).toBe("");

    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    fireEvent.click(screen.getByTestId("key-protection-submit"));
    await waitFor(() => expect(screen.getByTestId("key-protection-state").textContent).toBe("On"));
    expect(globalVault.enableProtection).toHaveBeenCalledWith("seven quiet rivers");
    expect(screen.queryByTestId("key-protection-form")).toBeNull();
    expect(screen.getByTestId("persisted-banner").textContent).toContain("encrypted with your passphrase");
    // Keyboard focus goes back to the card instead of the top of the page.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("lock-vault")));
  });

  it("doesn't call it a success when a readable copy is left", async () => {
    renderManager();
    fireEvent.click(await screen.findByTestId("enable-protection"));
    type("new-passphrase", "seven quiet rivers");
    type("repeat-passphrase", "seven quiet rivers");
    vi.mocked(globalVault.getWarning).mockReturnValue("An old copy is left.");
    fireEvent.click(screen.getByTestId("key-protection-submit"));
    expect(await screen.findByText("An old copy is left.")).toBeDefined();
    expect(screen.queryByText("Your saved keys are now encrypted in this browser.")).toBeNull();
  });

  it.each(["passwordless", "unlocked"] as const)("explains what a passphrase doesn't cover while %s", async (status) => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status });
    renderManager();
    const text = (await screen.findByTestId("key-protection")).textContent;
    for (const limit of [
      "a script or extension that can run on this page can read them",
      "Older readable copies can stay in this browser's files or backups",
      "replace it at the provider",
      "a one-way fingerprint of each key aren't encrypted",
      "A forgotten passphrase can't be recovered",
    ]) expect(text).toContain(limit);
  });

  it("drops typed passphrases on cancel and follows a change from another tab", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    renderManager();
    fireEvent.click(await screen.findByTestId("change-passphrase"));
    type("current-passphrase", "seven quiet rivers");
    fireEvent.click(screen.getByText("Cancel"));
    expect(document.activeElement).toBe(screen.getByTestId("lock-vault"));
    fireEvent.click(screen.getByTestId("change-passphrase"));
    expect((screen.getByTestId("current-passphrase") as HTMLInputElement).value).toBe("");

    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByTestId("key-protection-state").textContent).toBe("Off"));
    expect(screen.queryByTestId("key-protection-form")).toBeNull();
  });

  it("keeps the form open with the reason when a change fails", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    vi.mocked(globalVault.getStatus).mockReturnValue("unlocked");
    vi.mocked(globalVault.disableProtection).mockRejectedValue(new Error("Incorrect passphrase or damaged vault."));
    renderManager();
    fireEvent.click(await screen.findByTestId("disable-protection"));
    expect(screen.getByTestId("key-protection-form").textContent).toContain("readable text again");
    type("current-passphrase", "wrong one");
    fireEvent.click(screen.getByTestId("key-protection-submit"));

    expect((await screen.findByTestId("key-protection-error")).textContent).toContain("Incorrect passphrase");
    expect(screen.getByTestId("key-protection-state").textContent).toBe("On");
    await waitFor(() => expect(isDisabled("key-protection-submit")).toBe(false));
    expect(screen.queryByText("Check your saved keys")).toBeNull();
  });

  it.each([
    ["it may apply although it failed", new UndoFailedError(), /couldn't be fully undone/],
    ["another tab was faster", new VaultLockedError("Passphrase protection was turned on in another tab."), /turned on in another tab/],
  ])("gives the reason after the form closes because %s", async (_case, failure, reason) => {
    renderManager();
    fireEvent.click(await screen.findByTestId("enable-protection"));
    type("new-passphrase", "seven quiet rivers");
    type("repeat-passphrase", "seven quiet rivers");
    vi.mocked(globalVault.enableProtection).mockRejectedValue(failure);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    fireEvent.click(screen.getByTestId("key-protection-submit"));

    await screen.findByTestId("unlock-prompt");
    expect(screen.queryByTestId("key-protection-form")).toBeNull();
    expect(await screen.findByText(reason)).toBeDefined();
  });

  it("gives the reason after the unlock prompt closes because another tab turned protection off", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    renderManager();
    await screen.findByTestId("unlock-prompt");
    vi.mocked(globalVault.unlock).mockRejectedValue(new VaultLockedError("Your saved keys were changed in another tab."));
    vi.mocked(globalVault.initialize).mockImplementation(async () => {
      vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
      return { keys: { groq: "gsk-saved-canary" }, status: "passwordless" };
    });
    type("unlock-passphrase", "seven quiet rivers");
    fireEvent.click(screen.getByTestId("unlock-submit"));

    expect(await screen.findByTestId("remove-groq")).toBeDefined();
    expect(await screen.findByText(/changed in another tab/)).toBeDefined();
  });

  it("keeps keys that another tab saved while the unlock prompt was open", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    renderManager();
    await screen.findByTestId("unlock-prompt");
    vi.mocked(clearProviderVerifications).mockClear();
    vi.mocked(globalVault.clearAll).mockRejectedValue(new VaultLockedError("Your saved keys were changed in another tab."));
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    fireEvent.click(screen.getByTestId("forget-keys"));

    expect(await screen.findByTestId("remove-groq")).toBeDefined();
    expect(screen.getByText(/changed in another tab/)).toBeDefined();
    expect(screen.queryByText("Keys forgotten")).toBeNull();
    expect(clearProviderVerifications).not.toHaveBeenCalled();
  });

  it("removes nothing through a prompt that is out of date, even when the keys can't be read again", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    renderManager();
    await screen.findByTestId("unlock-prompt");
    // The vault already knows about a change, but the page doesn't show it yet.
    vi.mocked(globalVault.getStatus).mockReturnValue("passwordless");
    vi.mocked(globalVault.allKeys).mockResolvedValue({ groq: "gsk-saved-canary" });
    vi.mocked(globalVault.initialize).mockRejectedValueOnce(new Error("Local browser storage is unavailable."));
    fireEvent.click(screen.getByTestId("forget-keys"));
    await screen.findByText("Nothing was removed");
    await screen.findByTestId("vault-error");

    // It shows the keys this tab holds instead of the old prompt.
    expect(await screen.findByTestId("remove-groq")).toBeDefined();
    expect(screen.queryByTestId("unlock-prompt")).toBeNull();
    expect(globalVault.clearAll).not.toHaveBeenCalled();
  });

  it("starts a new prompt when another tab changed the passphrase", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    vi.mocked(globalVault.getLockedVault).mockReturnValue("first vault");
    renderManager();
    await screen.findByTestId("unlock-prompt");
    expect(screen.queryByTestId("vault-replaced")).toBeNull();
    type("unlock-passphrase", "seven quiet rivers");
    screen.getByText("Forgot your passphrase?").closest("details")!.open = true;

    // The vault has read the change already, but this prompt is still about the first one.
    vi.mocked(globalVault.getLockedVault).mockReturnValue("second vault");
    fireEvent.click(screen.getByTestId("forget-keys"));
    expect(await screen.findByTestId("vault-replaced")).toBeDefined();
    expect(screen.getByText("Nothing was removed")).toBeDefined();
    expect(globalVault.clearAll).not.toHaveBeenCalled();
    expect((screen.getByTestId("unlock-passphrase") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Forgot your passphrase?").closest("details")!.open).toBe(false);

    // The same happens when the tab comes back into focus.
    type("unlock-passphrase", "nine loud markets");
    await act(async () => { fireEvent.focus(window); });
    expect((screen.getByTestId("unlock-passphrase") as HTMLInputElement).value).toBe("nine loud markets");
    vi.mocked(globalVault.getLockedVault).mockReturnValue("third vault");
    await act(async () => { fireEvent.focus(window); });
    expect((screen.getByTestId("unlock-passphrase") as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByTestId("forget-keys"));
    await waitFor(() => expect(globalVault.clearAll).toHaveBeenCalledTimes(1));
  });

  it("starts a new prompt when another tab moved the vault from an older version", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "legacy" });
    vi.mocked(globalVault.getLockedVault).mockReturnValue("legacy");
    renderManager();
    await screen.findByTestId("unlock-prompt");
    type("unlock-passphrase", "old correct horse");
    vi.mocked(globalVault.migrateLegacy).mockRejectedValue(new VaultLockedError("Another tab already moved these keys."));
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    vi.mocked(globalVault.getLockedVault).mockReturnValue("first vault");
    fireEvent.click(screen.getByTestId("unlock-submit"));

    expect((await screen.findByTestId("vault-replaced")).textContent).toContain("the passphrase you chose there");
    expect((screen.getByTestId("unlock-passphrase") as HTMLInputElement).value).toBe("");
  });

  it("moves the focus to the key field after an unlock, and shows no error when it is locked again", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    renderManager();
    await screen.findByTestId("unlock-prompt");
    type("unlock-passphrase", "seven quiet rivers");
    vi.mocked(globalVault.initialize).mockRejectedValueOnce(new VaultLockedError());
    await act(async () => { fireEvent.click(screen.getByTestId("unlock-submit")); });
    expect(screen.queryByTestId("vault-error")).toBeNull();

    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    fireEvent.click(screen.getByTestId("unlock-submit"));
    await screen.findByTestId("lock-vault");
    await waitFor(() => expect(document.activeElement?.id).toBe("universal-key-input"));
  });

  it("leaves the focus alone when a form closes while the user types somewhere else", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    renderManager();
    fireEvent.click(await screen.findByTestId("change-passphrase"));
    screen.getByTestId("tavily-input").focus();
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    await act(async () => { fireEvent.focus(window); });
    expect(screen.queryByTestId("key-protection-form")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("tavily-input"));
  });

  it("drops an old message once a change worked", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked", warning: "Some keys are readable." });
    renderManager();
    await screen.findByTestId("vault-warning");
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { tavily: "tvly-canary" }, status: "unlocked" });
    type("tavily-input", "tvly-canary");
    fireEvent.click(screen.getByTestId("tavily-save"));
    await waitFor(() => expect(globalVault.setKey).toHaveBeenCalledWith("tavily", "tvly-canary"));
    await waitFor(() => expect(screen.queryByTestId("vault-warning")).toBeNull());
  });

  it("shows a change from another tab at once, without a focus event", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    renderManager();
    await screen.findByTestId("remove-groq");
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    const change = (key: string) =>
      act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });

    await change("assembly:theme");
    expect(screen.queryByTestId("unlock-prompt")).toBeNull();
    await change("assembly:keys_in_indexeddb");
    expect(await screen.findByTestId("unlock-prompt")).toBeDefined();
    // Such a read moves nothing, or two tabs could keep each other busy.
    expect(globalVault.initialize).toHaveBeenLastCalledWith({ move: false });
  });

  it("stops showing a test as running when its result was dropped", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    vi.mocked(globalVault.getKey).mockResolvedValue("gsk-saved-canary");
    renderManager();
    await waitFor(() => expect(screen.getByTestId("test-result-groq").textContent).toContain("Testing"));
    const detail = { providerId: "groq", keyFingerprint: "fingerprint", status: "unknown" };
    // "Testing" can show a moment before the page's effects have registered the key, and it
    // ignores an event for a key it doesn't know. Let them finish, then send the event once.
    await act(async () => {});
    await act(async () => { window.dispatchEvent(new CustomEvent(PROVIDER_VERIFICATION_EVENT, { detail })); });
    await waitFor(() => expect(screen.queryByText(/Testing/)).toBeNull());
  });

  it("gives the reason when a key can't be removed because localStorage can't be read", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    renderManager();
    fireEvent.click(await screen.findByTestId("remove-groq"));
    vi.mocked(globalVault.removeKey).mockRejectedValue(new KeyChangeBlockedError("Saved keys can't be changed until that works."));
    fireEvent.click(await screen.findByTestId("confirm-delete-btn"));
    expect(await screen.findByText("Saved keys can't be changed until that works.")).toBeDefined();
    expect(screen.queryByText(/Browser storage rejected/)).toBeNull();
  });

  it("lets go of the keys and gives the reason when the vault is out of reach", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    renderManager();
    await screen.findByTestId("remove-groq");
    vi.mocked(globalVault.removeKey).mockImplementation(async () => {
      vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
      vi.mocked(globalVault.getStatus).mockReturnValue("loading");
      throw new VaultOutOfReachError();
    });
    vi.mocked(globalVault.initialize).mockRejectedValue(new VaultOutOfReachError());
    fireEvent.click(screen.getByTestId("remove-groq"));
    fireEvent.click(await screen.findByTestId("confirm-delete-btn"));

    expect((await screen.findByTestId("vault-error")).textContent).toContain("this tab can't use it");
    expect(screen.getAllByText(/this tab can't use it/)).toHaveLength(2);
    expect(screen.queryByTestId("remove-groq")).toBeNull();
    expect(screen.queryByTestId("key-protection")).toBeNull();
  });

  it.each([
    ["the tab holds one of them", { groq: "gsk-saved-canary" }],
    ["the tab holds none", {}],
  ])("can remove two different keys right after the page was opened and %s", async (_case, held) => {
    vi.stubGlobal("confirm", () => true);
    // The user came here from a chat that is unlocked.
    vi.mocked(globalVault.initialize).mockRejectedValue(new TwoKeysError(["groq"]));
    vi.mocked(globalVault.getStatus).mockReturnValue("unlocked");
    vi.mocked(globalVault.allKeys).mockResolvedValue(held);
    renderManager();
    expect((await screen.findByTestId("vault-error")).textContent).toContain("two different keys for groq");
    expect(screen.getByTestId("lock-vault")).toBeDefined();
    vi.mocked(globalVault.clearAll).mockResolvedValue(undefined);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    fireEvent.click(screen.getByTestId("clear-all-keys"));
    await waitFor(() => expect(screen.queryByTestId("vault-error")).toBeNull());
    expect(globalVault.clearAll).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("is like new once keys that couldn't be read are cleared", async () => {
    vi.stubGlobal("confirm", () => true);
    vi.mocked(globalVault.initialize).mockRejectedValue(new KeyStorageError("The saved keys are damaged."));
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.getStatus).mockReturnValue("loading");
    vi.mocked(globalVault.allKeys).mockRejectedValue(new VaultLockedError());
    renderManager();
    await screen.findByTestId("vault-error");
    expect(screen.queryByTestId("key-protection")).toBeNull();
    vi.mocked(globalVault.clearAll).mockImplementation(async () => {
      vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
      vi.mocked(globalVault.getStatus).mockReturnValue("passwordless");
      vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    });
    fireEvent.click(screen.getByTestId("clear-all-keys"));
    expect(await screen.findByTestId("key-protection")).toBeDefined();
    await waitFor(() => expect(screen.queryByTestId("vault-error")).toBeNull());
    vi.unstubAllGlobals();
  });

  it("closes an open form with its old reason once all keys are cleared", async () => {
    vi.stubGlobal("confirm", () => true);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    vi.mocked(globalVault.enableProtection).mockRejectedValue(new TwoKeysError(["groq"]));
    renderManager();
    fireEvent.click(await screen.findByTestId("enable-protection"));
    type("new-passphrase", "seven quiet rivers at dawn");
    type("repeat-passphrase", "seven quiet rivers at dawn");
    fireEvent.click(screen.getByTestId("key-protection-submit"));
    expect((await screen.findByTestId("key-protection-error")).textContent).toContain("two different keys for groq");
    vi.mocked(globalVault.clearAll).mockResolvedValue(undefined);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    fireEvent.click(screen.getByTestId("clear-all-keys"));
    await waitFor(() => expect(screen.queryByTestId("key-protection-form")).toBeNull());
    vi.unstubAllGlobals();
  });

  it("shows how to remove the keys when two different ones stop an unlock", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    renderManager();
    const wayOut = () => (screen.getByTestId("forget-keys").closest("details") as HTMLDetailsElement).open;
    fireEvent.change(await screen.findByTestId("unlock-passphrase"), { target: { value: "seven quiet rivers at dawn" } });
    vi.mocked(globalVault.unlock).mockRejectedValueOnce(new Error("Incorrect passphrase"));
    fireEvent.click(screen.getByTestId("unlock-submit"));
    expect((await screen.findByTestId("unlock-error")).textContent).toContain("Incorrect");
    expect(wayOut()).toBe(false);

    await waitFor(() => expect(isDisabled("unlock-submit")).toBe(false));
    vi.mocked(globalVault.unlock).mockRejectedValueOnce(new TwoKeysError(["groq"]));
    fireEvent.click(screen.getByTestId("unlock-submit"));
    expect(await screen.findByText(/two different keys for groq/)).toBeDefined();
    expect(wayOut()).toBe(true);
  });

  it("shows what is really saved after a change that failed", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    renderManager();
    await screen.findByTestId("remove-groq");
    // Another tab removed the key in the meantime.
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    vi.mocked(globalVault.setKey).mockRejectedValue(new KeyStorageError("quota exceeded"));
    type("tavily-input", "tvly-canary");
    fireEvent.click(screen.getByTestId("tavily-save"));
    await waitFor(() => expect(screen.queryByTestId("remove-groq")).toBeNull());
  });

  it("forgets an open delete question when the keys are locked", async () => {
    vi.stubGlobal("confirm", () => true);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    renderManager();
    fireEvent.click(await screen.findByTestId("remove-groq"));
    await screen.findByTestId("delete-confirmation-dialog");
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    fireEvent.click(screen.getByTestId("clear-all-keys"));
    fireEvent.keyDown(await screen.findByTestId("unlock-passphrase"), { key: "Enter" });
    expect(globalVault.removeKey).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("removes a locked vault once, even with a double click", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    renderManager();
    await screen.findByTestId("unlock-prompt");
    fireEvent.click(screen.getByTestId("forget-keys"));
    expect(isDisabled("forget-keys")).toBe(true);
    fireEvent.click(screen.getByTestId("forget-keys"));
    await waitFor(() => expect(isDisabled("forget-keys")).toBe(false));
    expect(globalVault.clearAll).toHaveBeenCalledTimes(1);
  });

  it("shows a warning about a leftover copy until it is gone", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked", warning: "Some keys are readable." });
    renderManager();
    expect((await screen.findByTestId("vault-warning")).textContent).toBe("Some keys are readable.");
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked", warning: "An old copy is left." });
    type("unlock-passphrase", "seven quiet rivers");
    fireEvent.click(screen.getByTestId("unlock-submit"));
    await waitFor(() => expect(screen.getByTestId("vault-warning").textContent).toBe("An old copy is left."));

    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTestId("vault-warning")).toBeNull());
  });

  it("doesn't clear all keys when they were locked before the page showed it", async () => {
    vi.stubGlobal("confirm", () => true);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    renderManager();
    await screen.findByTestId("remove-groq");
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    fireEvent.click(screen.getByTestId("clear-all-keys"));

    expect(await screen.findByTestId("unlock-prompt")).toBeDefined();
    expect(screen.getByText("Nothing was removed")).toBeDefined();
    expect(globalVault.clearAll).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("says what to check when a failed removal couldn't be undone", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "unlocked" });
    renderManager();
    fireEvent.click(await screen.findByTestId("remove-groq"));
    vi.mocked(globalVault.removeKey).mockRejectedValue(new UndoFailedError());
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    fireEvent.click(await screen.findByTestId("confirm-delete-btn"));

    expect(await screen.findByText(/couldn't be fully undone/)).toBeDefined();
    expect(screen.getByText("Check your saved keys")).toBeDefined();
    await waitFor(() => expect(screen.queryByTestId("remove-groq")).toBeNull());
  });

  it("drops a storage error once storage works again", async () => {
    vi.mocked(globalVault.initialize).mockRejectedValue(new Error("Local browser storage is unavailable."));
    renderManager();
    await screen.findByTestId("vault-error");

    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" });
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTestId("vault-error")).toBeNull());
    expect(screen.getByTestId("key-protection-state").textContent).toBe("Off");

    // A tab that comes back shows a new storage error too, but not that it was locked meanwhile.
    vi.mocked(globalVault.initialize).mockRejectedValueOnce(new VaultLockedError());
    await act(async () => { fireEvent.focus(window); });
    expect(screen.queryByTestId("vault-error")).toBeNull();
    vi.mocked(globalVault.initialize).mockRejectedValueOnce(new KeyStorageError("They are still readable."));
    fireEvent.focus(window);
    expect((await screen.findByTestId("vault-error")).textContent).toBe("They are still readable.");

    vi.mocked(globalVault.initialize).mockRejectedValueOnce(new Error("Local browser storage is unavailable."));
    fireEvent.click(screen.getByTestId("enable-protection"));
    type("new-passphrase", "seven quiet rivers");
    type("repeat-passphrase", "seven quiet rivers");
    vi.mocked(globalVault.enableProtection).mockRejectedValue(new Error("Couldn't turn it on."));
    fireEvent.click(screen.getByTestId("key-protection-submit"));
    await screen.findByTestId("vault-error");
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTestId("vault-error")).toBeNull());
  });

  it("changes the passphrase only with the current one", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "unlocked" });
    renderManager();
    fireEvent.click(await screen.findByTestId("change-passphrase"));
    type("new-passphrase", "nine loud markets");
    type("repeat-passphrase", "nine loud markets");
    expect(isDisabled("key-protection-submit")).toBe(true);
    type("current-passphrase", "seven quiet rivers");
    fireEvent.click(screen.getByTestId("key-protection-submit"));
    await waitFor(() =>
      expect(globalVault.changePassphrase).toHaveBeenCalledWith("seven quiet rivers", "nine loud markets"),
    );
  });

  it("shows only the unlock prompt while locked, then the saved keys", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    renderManager();
    await screen.findByTestId("unlock-prompt");
    expect(screen.queryByTestId("universal-save")).toBeNull();
    expect(screen.queryByTestId("keep-passphrase")).toBeNull();

    vi.mocked(globalVault.unlock).mockRejectedValueOnce(new Error("Incorrect passphrase or damaged vault."));
    type("unlock-passphrase", "wrong one");
    fireEvent.click(screen.getByTestId("unlock-submit"));
    expect(isDisabled("forget-keys")).toBe(true);
    expect((await screen.findByTestId("unlock-error")).textContent).toContain("Incorrect passphrase");
    await waitFor(() => expect(isDisabled("forget-keys")).toBe(false));

    vi.mocked(globalVault.isUnlocked).mockReturnValue(true);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "unlocked" });
    await waitFor(() => expect(isDisabled("unlock-submit")).toBe(false));
    type("unlock-passphrase", "seven quiet rivers");
    fireEvent.click(screen.getByTestId("unlock-submit"));
    expect(await screen.findByTestId("remove-groq")).toBeDefined();
    expect(screen.queryByTestId("unlock-prompt")).toBeNull();
  });

  it("locks this tab and clears what was typed, even when storage can't be read again", async () => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "unlocked" });
    renderManager();
    await screen.findByTestId("lock-vault");
    type("tavily-input", "tvly-typed-canary");
    fireEvent.change(document.querySelector("#universal-key-input")!, { target: { value: "gsk-typed-canary" } });
    vi.mocked(globalVault.initialize).mockRejectedValue(new Error("Local browser storage is unavailable."));
    vi.mocked(globalVault.getStatus).mockReturnValue("locked");
    fireEvent.click(screen.getByTestId("lock-vault"));
    await screen.findByTestId("unlock-prompt");
    expect(globalVault.lock).toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId("unlock-passphrase"));

    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "unlocked" });
    type("unlock-passphrase", "seven quiet rivers");
    fireEvent.click(screen.getByTestId("unlock-submit"));
    expect((await screen.findByTestId("tavily-input") as HTMLInputElement).value).toBe("");
    expect(document.querySelector<HTMLInputElement>("#universal-key-input")?.value).toBe("");
  });

  it("keeps the passphrase of an older vault unless the user picks otherwise", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "legacy" });
    renderManager();
    expect((await screen.findByTestId("keep-passphrase") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("unlock-prompt").textContent).toContain("saved as readable text");
    type("unlock-passphrase", "old correct horse");
    fireEvent.click(screen.getByTestId("unlock-submit"));
    await waitFor(() =>
      expect(globalVault.migrateLegacy).toHaveBeenCalledWith("old correct horse", "old correct horse"),
    );

    await waitFor(() => expect(isDisabled("unlock-submit")).toBe(false));
    fireEvent.click(screen.getByTestId("drop-passphrase"));
    fireEvent.click(screen.getByTestId("unlock-submit"));
    await waitFor(() => expect(globalVault.migrateLegacy).toHaveBeenLastCalledWith("old correct horse", null));
  });

  it("asks for a longer passphrase before it keeps a short old one", async () => {
    vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "legacy" });
    renderManager();
    await screen.findByTestId("unlock-prompt");
    vi.mocked(globalVault.migrateLegacy).mockRejectedValueOnce(new Error("Incorrect legacy passphrase."));
    type("unlock-passphrase", "ninechar");
    fireEvent.click(screen.getByTestId("unlock-submit"));
    expect((await screen.findByTestId("unlock-error")).textContent).toContain("Incorrect");
    expect(screen.queryByTestId("new-passphrase")).toBeNull();

    vi.mocked(globalVault.migrateLegacy).mockRejectedValueOnce(new WeakPassphraseError());
    type("unlock-passphrase", "ninechars");
    await waitFor(() => expect(isDisabled("unlock-submit")).toBe(false));
    fireEvent.click(screen.getByTestId("unlock-submit"));
    await screen.findByTestId("new-passphrase");
    expect(screen.queryByTestId("unlock-error")).toBeNull();
    expect(isDisabled("unlock-submit")).toBe(true);

    type("new-passphrase", "seven quiet rivers");
    type("repeat-passphrase", "seven quiet rivers");
    fireEvent.click(screen.getByTestId("unlock-submit"));
    await waitFor(() =>
      expect(globalVault.migrateLegacy).toHaveBeenLastCalledWith("ninechars", "seven quiet rivers"),
    );
  });

  it.each([
    ["saving a search key", "setKey", async () => {
      type("tavily-input", "tvly-canary");
      fireEvent.click(screen.getByTestId("tavily-save"));
    }],
    ["saving a provider key", "setKey", async () => {
      fireEvent.change(document.querySelector("#universal-key-input")!, { target: { value: "gsk-new-canary" } });
      fireEvent.click(screen.getByTestId("universal-save"));
    }],
    ["removing a key", "removeKey", async () => {
      fireEvent.click(screen.getByTestId("remove-groq"));
      fireEvent.click(await screen.findByTestId("confirm-delete-btn"));
    }],
    ["clearing all keys", "clearAll", async () => {
      vi.stubGlobal("confirm", () => true);
      fireEvent.click(screen.getByTestId("clear-all-keys"));
    }],
  ] as const)("asks for the passphrase when another tab turned protection on before %s", async (_case, method, act) => {
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: { groq: "gsk-saved-canary" }, status: "passwordless" });
    renderManager();
    await screen.findByTestId("remove-groq");
    vi.mocked(globalVault[method]).mockImplementation(async () => {
      vi.mocked(globalVault.isUnlocked).mockReturnValue(false);
      throw new VaultLockedError("Passphrase protection was turned on in another tab.");
    });
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "locked" });
    await act();

    expect(await screen.findByTestId("unlock-prompt")).toBeDefined();
    expect(screen.getByText("Passphrase protection was turned on in another tab.")).toBeDefined();
    expect(screen.queryByText(/clear browser\/site data/)).toBeNull();
    vi.unstubAllGlobals();
  });

  it("removes hidden overlay contract controls from keyboard tab order when not under automation", async () => {
    renderManager();
    const card = await screen.findByTestId("provider-card-groq");
    const controls = card.querySelectorAll("button, input, summary");
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(control.getAttribute("tabindex")).toBe("-1");
    }
    const input = card.querySelector<HTMLInputElement>("#key-groq");
    expect(input?.style.pointerEvents).toBe("none");
  });

  it("keeps hidden overlay contract controls focusable and clickable under WebDriver after hydration", async () => {
    const original = Object.getOwnPropertyDescriptor(window.navigator, "webdriver");
    Object.defineProperty(window.navigator, "webdriver", {
      value: true,
      configurable: true,
    });
    try {
      renderManager();
      const card = await screen.findByTestId("provider-card-groq");
      const controls = card.querySelectorAll("button, input, summary");
      expect(controls.length).toBeGreaterThan(0);
      for (const control of controls) {
        expect(control.getAttribute("tabindex")).toBeNull();
      }
      const input = card.querySelector<HTMLInputElement>("#key-groq");
      const saveButton = Array.from(card.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Save & Test"),
      );
      expect(input?.style.pointerEvents).toBe("auto");
      expect(saveButton?.style.pointerEvents).toBe("auto");
    } finally {
      if (original) {
        Object.defineProperty(window.navigator, "webdriver", original);
      } else {
        delete (window.navigator as { webdriver?: boolean }).webdriver;
      }
    }
  });
});
