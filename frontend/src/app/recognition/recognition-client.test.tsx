// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { getContributorRecognitionTier } from "@/lib/contributor-recognition";
import {
  buildLinkedInComposerUrl,
  createLinkedInCaption,
  RecognitionClient,
} from "./recognition-client";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const alice = {
  id: 111,
  login: "alice",
  name: "Alice",
  avatar_url: "https://avatars.example/alice.png",
  html_url: "https://github.com/alice",
};
const bob = {
  id: 222,
  login: "bob",
  name: "Bob",
  avatar_url: "https://avatars.example/bob.png",
  html_url: "https://github.com/bob",
};

let cleanupBadgeEnvironment: (() => void) | null = null;
let cleanupClipboard: (() => void) | null = null;
let renderedBadgeSize: [number, number] | null = null;
let renderedBadgeText: string[] = [];

function stubBadgeEnvironment() {
  const canvasPrototype = HTMLCanvasElement.prototype;
  const originalGetContext = Object.getOwnPropertyDescriptor(canvasPrototype, "getContext");
  const originalToBlob = Object.getOwnPropertyDescriptor(canvasPrototype, "toBlob");
  const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const originalAnchorClick = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "click");
  const gradient = { addColorStop: vi.fn() };
  const context = new Proxy<Record<string, unknown>>({}, {
    get(_target, property) {
      if (property === "createLinearGradient" || property === "createRadialGradient") {
        return vi.fn(() => gradient);
      }
      if (property === "measureText") return vi.fn(() => ({ width: 800 }));
      if (property === "fillText") return vi.fn((text: string) => { renderedBadgeText.push(String(text)); });
      return vi.fn();
    },
  }) as unknown as CanvasRenderingContext2D;

  Object.defineProperty(canvasPrototype, "getContext", {
    configurable: true,
    value: vi.fn(function (this: HTMLCanvasElement) {
      renderedBadgeSize = [this.width, this.height];
      return context;
    }),
  });
  Object.defineProperty(canvasPrototype, "toBlob", {
    configurable: true,
    value(callback: BlobCallback) {
      callback(new Blob(["badge"], { type: "image/png" }));
    },
  });
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:recognition-badge"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLAnchorElement.prototype, "click", {
    configurable: true,
    value: vi.fn(),
  });

  return () => {
    for (const [target, property, descriptor] of [
      [canvasPrototype, "getContext", originalGetContext],
      [canvasPrototype, "toBlob", originalToBlob],
      [URL, "createObjectURL", originalCreateObjectURL],
      [HTMLAnchorElement.prototype, "click", originalAnchorClick],
    ] as const) {
      if (descriptor) Object.defineProperty(target, property, descriptor);
      else Reflect.deleteProperty(target, property);
    }
  };
}

function mockAliceContributionCounts(initialCount: number, refreshedCount: number) {
  let contributionLookups = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/users/alice") return jsonResponse(alice);
    if (url.pathname === "/search/issues") {
      contributionLookups += 1;
      return jsonResponse({
        total_count: contributionLookups === 1 ? initialCount : refreshedCount,
        incomplete_results: false,
      });
    }
    throw new Error("Unexpected GitHub API request: " + url.toString());
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, getContributionLookups: () => contributionLookups };
}

describe("RecognitionClient lookup concurrency", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanupBadgeEnvironment?.();
    cleanupBadgeEnvironment = null;
    cleanupClipboard?.();
    cleanupClipboard = null;
    vi.unstubAllGlobals();
  });

  it("keeps the newer account selected when an older download refresh completes late", async () => {
    const delayedAliceRefresh = deferred<Response>();
    let aliceSearches = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/users/alice") return jsonResponse(alice);
      if (url.pathname === "/users/bob") return jsonResponse(bob);

      if (url.pathname === "/search/issues") {
        const query = url.searchParams.get("q") ?? "";
        if (query.includes("author:alice")) {
          aliceSearches += 1;
          return aliceSearches === 1
            ? jsonResponse({ total_count: 6, incomplete_results: false })
            : delayedAliceRefresh.promise;
        }
        if (query.includes("author:bob")) {
          return jsonResponse({ total_count: 2, incomplete_results: false });
        }
      }
      throw new Error("Unexpected GitHub API request: " + url.toString());
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<RecognitionClient />);
    const username = screen.getByLabelText("Your GitHub username") as HTMLInputElement;
    const lookupForm = username.closest("form");
    if (!lookupForm) throw new Error("GitHub lookup form was not rendered");

    fireEvent.change(username, { target: { value: "alice" } });
    fireEvent.submit(lookupForm);
    expect(await screen.findByText("alice")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download my Silver badge" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Prepare badge for LinkedIn" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Download my Silver badge" }));
    await waitFor(() => expect(aliceSearches).toBe(2));

    fireEvent.change(username, { target: { value: "bob" } });
    fireEvent.submit(lookupForm);
    expect(await screen.findByText("bob")).toBeTruthy();
    expect(
      (screen.getByLabelText("Name displayed on your certificate") as HTMLInputElement).value,
    ).toBe("Bob");
    expect(
      (screen.getByRole("button", { name: "Rechecking current contributions…" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    delayedAliceRefresh.resolve(
      jsonResponse({ total_count: 6, incomplete_results: false }),
    );

    await waitFor(() => {
      expect(
        (screen.getByLabelText("Your GitHub username") as HTMLInputElement).value,
      ).toBe("bob");
      expect(screen.getByText("bob")).toBeTruthy();
      expect((screen.getByRole("button", { name: "Download my Bronze badge" }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.queryByText("Alice")).toBeNull();
  });
  it("builds a LinkedIn-only composer URL with the prepared caption", () => {
    const caption = "Proud to earn my Bronze badge.\nVerify: https://example.com/verify";
    const composerUrl = new URL(buildLinkedInComposerUrl(caption));

    expect(composerUrl.origin).toBe("https://www.linkedin.com");
    expect(composerUrl.pathname).toBe("/feed/");
    expect(composerUrl.searchParams.get("shareActive")).toBe("true");
    expect(composerUrl.searchParams.get("text")).toBe(caption);
  });

});

describe("LinkedIn recognition sharing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanupBadgeEnvironment?.();
    cleanupBadgeEnvironment = null;
    cleanupClipboard?.();
    cleanupClipboard = null;
    vi.unstubAllGlobals();
  });

  it.each([
    [1, "pull request"],
    [2, "pull requests"],
  ] as const)("uses the correct caption noun for %i merged contribution(s)", (merged, noun) => {
    const tier = getContributorRecognitionTier(merged);
    expect(tier).not.toBeNull();
    const caption = createLinkedInCaption(
      { profile: alice, merged },
      tier!,
      "https://getassembly.vercel.app/recognition/verify?count=" + merged,
    );

    expect(caption).toContain(`with ${merged} merged ${noun} into main.`);
  });

  it("shows the no-tier state when a share refresh finds zero merged pull requests", async () => {
    const { getContributionLookups } = mockAliceContributionCounts(1, 0);

    render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Prepare badge for LinkedIn" }));

    expect(await screen.findByText("No merged pull requests were found for this account yet. Your Bronze recognition becomes available with your first merged PR.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/No qualifying merged pull requests were found/);
    expect(screen.queryByRole("button", { name: "Prepare badge for LinkedIn" })).toBeNull();
    expect(getContributionLookups()).toBe(2);
  });

  it.each(["unavailable", "rejected"] as const)(
    "refreshes the badge count and waits for an explicit LinkedIn click when clipboard access is %s",
    async (clipboardMode) => {
      cleanupBadgeEnvironment = stubBadgeEnvironment();
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: clipboardMode === "rejected"
          ? { writeText: vi.fn().mockRejectedValue(new Error("clipboard denied")) }
          : undefined,
      });
      cleanupClipboard = () => {
        if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
        else Reflect.deleteProperty(navigator, "clipboard");
      };

      const { getContributionLookups } = mockAliceContributionCounts(1, 2);
      const openedWindow = { opener: null } as unknown as Window;
      const openLinkedIn = vi.spyOn(window, "open").mockReturnValue(openedWindow);

      render(<RecognitionClient />);
      fireEvent.change(screen.getByLabelText("Your GitHub username"), {
        target: { value: "alice" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));
      fireEvent.click(await screen.findByRole("button", { name: "Prepare badge for LinkedIn" }));

      const continueButton = await screen.findByRole("button", { name: "Continue to LinkedIn" });
      const caption = screen.getByLabelText("Prepared LinkedIn caption") as HTMLTextAreaElement;

      expect(caption.value).toContain("2 merged pull requests into main.");
      expect(getContributionLookups()).toBe(2);
      expect(screen.getByRole("alert").textContent).toMatch(
        clipboardMode === "unavailable" ? /clipboard access is unavailable/ : /could not be copied automatically/,
      );
      expect(openLinkedIn).not.toHaveBeenCalled();

      fireEvent.click(continueButton);
      expect(openLinkedIn).toHaveBeenCalledTimes(1);
      const composerUrl = new URL(String(openLinkedIn.mock.calls[0][0]));
      expect(composerUrl.origin).toBe("https://www.linkedin.com");
      expect(composerUrl.searchParams.get("text")).toContain("2 merged pull requests into main.");
    },
  );
});


describe("certificate badge design", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    renderedBadgeSize = null;
    renderedBadgeText = [];
  });

  afterEach(() => {
    cleanupBadgeEnvironment?.();
    cleanupBadgeEnvironment = null;
    vi.unstubAllGlobals();
  });

  it.each([
    [1, "Bronze", "BRONZE CONTRIBUTOR"],
    [5, "Silver", "SILVER CONTRIBUTOR"],
    [10, "Gold", "GOLD CONTRIBUTOR"],
    [20, "Diamond", "DIAMOND CONTRIBUTOR"],
  ] as const)(
    "renders the portrait PDF-style %s tier certificate",
    async (merged, tierName, tierLabel) => {
      cleanupBadgeEnvironment = stubBadgeEnvironment();
      mockAliceContributionCounts(merged, merged);

      render(<RecognitionClient />);
      fireEvent.change(screen.getByLabelText("Your GitHub username"), {
        target: { value: "alice" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));

      const downloadButton = await screen.findByRole("button", {
        name: "Download my " + tierName + " badge",
      });
      fireEvent.click(downloadButton);

      await waitFor(() => expect(renderedBadgeSize).toEqual([1200, 1389]));
      expect(renderedBadgeText).toEqual(expect.arrayContaining([
        "SSEMBLY",
        "Let intelligence challenge itself",
        "For the Devs, By the Devs",
        "A NOTE OF RECOGNITION",
        "CONTRIBUTION",
        "For making Assembly better through meaningful, merged contributions",
        "GitHub: alice",
        "No. of PR(s) Merged: " + merged,
        "Merged Pull Requests: anubhab7105/Assembly",
        "SCAN TO VERIFY",
        "This recognition is presented to",
        tierLabel,
      ]));
    },
  );
});
