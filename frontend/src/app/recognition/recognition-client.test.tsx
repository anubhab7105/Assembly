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
let renderedBadgeSize: [number, number] | null = null;
let renderedBadgeText: string[] = [];
let renderedBadgeImageDraws = 0;
let renderedBadgeLogoSource: string | null = null;
let renderedBadgeFontAssignments: string[] = [];
let renderedBadgeScaleCalls: Array<[number, number]> = [];

function stubBadgeEnvironment() {
  const canvasPrototype = HTMLCanvasElement.prototype;
  const originalGetContext = Object.getOwnPropertyDescriptor(canvasPrototype, "getContext");
  const originalToBlob = Object.getOwnPropertyDescriptor(canvasPrototype, "toBlob");
  const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const originalAnchorClick = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "click");
  const originalImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    set src(value: string) {
      renderedBadgeLogoSource = value;
      queueMicrotask(() => this.onload?.());
    }
  }
  Object.defineProperty(globalThis, "Image", {
    configurable: true,
    writable: true,
    value: MockImage,
  });
  const gradient = { addColorStop: vi.fn() };
  const context = new Proxy<Record<string, unknown>>({}, {
    get(_target, property) {
      if (property === "createLinearGradient" || property === "createRadialGradient") {
        return vi.fn(() => gradient);
      }
      if (property === "measureText") return vi.fn(() => ({ width: 800 }));
      if (property === "scale") {
        return vi.fn((x: number, y: number) => {
          renderedBadgeScaleCalls.push([x, y]);
        });
      }
      if (property === "fillText") return vi.fn((text: string) => { renderedBadgeText.push(String(text)); });
      if (property === "drawImage") return vi.fn(() => { renderedBadgeImageDraws += 1; });
      return vi.fn();
    },
    set(target, property, value) {
      if (property === "font") renderedBadgeFontAssignments.push(String(value));
      Reflect.set(target, property, value);
      return true;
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
      [globalThis, "Image", originalImage],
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
    expect(screen.getByRole("button", { name: "Share on LinkedIn" })).toBeTruthy();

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
  it("moves the lookup form left of a tier-themed contributor details panel after verification", async () => {
    mockAliceContributionCounts(7, 7);

    render(<RecognitionClient />);
    const username = screen.getByLabelText("Your GitHub username");
    const initialLookupColumn = username.closest("form")?.parentElement;
    const initialWorkspace = initialLookupColumn?.parentElement;

    expect(initialWorkspace?.classList.contains("recognition-workspace--centered")).toBe(true);
    expect(initialWorkspace?.classList.contains("recognition-workspace--verified")).toBe(false);
    expect(screen.queryByText("alice")).toBeNull();

    fireEvent.change(username, {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));

    const profileLogin = await screen.findByText("alice");
    const resultsPanel = profileLogin.closest(".recognition-results");
    const workspace = resultsPanel?.parentElement;
    const lookupForm = screen.getByLabelText("Your GitHub username").closest("form");
    const lookupColumn = lookupForm?.parentElement;
    const claimHeading = screen.getByRole("heading", { name: "Make it official." });

    expect(workspace?.classList.contains("recognition-workspace--verified")).toBe(true);
    expect(workspace?.classList.contains("recognition-workspace--centered")).toBe(false);
    expect(resultsPanel?.classList.contains("recognition-tier-silver")).toBe(true);
    expect(claimHeading.closest(".recognition-lookup-column")).toBe(lookupColumn);
    expect(lookupForm?.parentElement).toBe(lookupColumn);
    expect(lookupColumn?.parentElement).toBe(workspace);
    expect(resultsPanel?.parentElement).toBe(workspace);
    expect(Array.from(workspace?.children ?? [])).toEqual([lookupColumn, resultsPanel]);
  });

  it("builds a LinkedIn-only composer URL with the prepared caption", () => {
    const caption = "Proud to earn my Bronze badge.\nVerify: https://example.com/verify";
    const composerUrl = new URL(buildLinkedInComposerUrl(caption));

    expect(composerUrl.origin).toBe("https://www.linkedin.com");
    expect(composerUrl.pathname).toBe("/feed/");
    expect(composerUrl.searchParams.get("shareActive")).toBe("true");
    expect(composerUrl.searchParams.get("text")).toBe(caption);
  });

  it("falls back to GitHub user search when the core profile endpoint is rate limited", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/users/alice") {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/search/users") {
        expect(url.searchParams.get("q")).toBe("user:alice");
        return jsonResponse({
          total_count: 1,
          incomplete_results: false,
          items: [
            {
              id: alice.id,
              login: alice.login,
              avatar_url: alice.avatar_url,
              html_url: alice.html_url,
            },
          ],
        });
      }
      if (url.pathname === "/search/issues") {
        return jsonResponse({ total_count: 7, incomplete_results: false });
      }
      throw new Error("Unexpected GitHub API request: " + url.toString());
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));

    expect(await screen.findByText("alice")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Download my Silver badge" })).toBeTruthy();
  });

  it("treats an incomplete fallback user search without a match as temporarily unavailable", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/users/alice") {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/search/users") {
        return jsonResponse({
          total_count: 0,
          incomplete_results: true,
          items: [],
        });
      }
      throw new Error("Unexpected GitHub API request: " + url.toString());
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));

    expect(
      await screen.findByText(
        "GitHub username lookup is temporarily unavailable. Please try again later.",
      ),
    ).toBeTruthy();
  });

  it("reports not found when a complete fallback user search returns no match", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/users/missing-user") {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/search/users") {
        return jsonResponse({
          total_count: 0,
          incomplete_results: false,
          items: [],
        });
      }
      throw new Error("Unexpected GitHub API request: " + url.toString());
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "missing-user" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));

    expect(await screen.findByText("GitHub username not found.")).toBeTruthy();
  });

});

describe("LinkedIn recognition sharing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanupBadgeEnvironment?.();
    cleanupBadgeEnvironment = null;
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
    expect(caption).toContain("@Assembly");
    expect(caption).not.toContain("Anubhab");
    expect(caption).not.toContain("linkedin.com/in/anubhab7105");
  });

  it("shows the no-tier state when a share refresh finds zero merged pull requests", async () => {
    const { getContributionLookups } = mockAliceContributionCounts(1, 0);
    const noTierPopup = {
      opener: null,
      closed: false,
      location: { href: "" },
      close: vi.fn(),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(noTierPopup);

    render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Share on LinkedIn" }));

    expect(await screen.findByText("No merged pull requests were found for this account yet. Your Bronze recognition becomes available with your first merged PR.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/No qualifying merged pull requests were found/);
    expect(noTierPopup.close).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Share on LinkedIn" })).toBeNull();
    expect(getContributionLookups()).toBe(2);
  });

  it("opens LinkedIn with the refreshed caption from the single Share on LinkedIn action", async () => {
    cleanupBadgeEnvironment = stubBadgeEnvironment();
    const { getContributionLookups } = mockAliceContributionCounts(1, 2);
    const popupLocation = { href: "" };
    const openedWindow = {
      opener: null,
      closed: false,
      location: popupLocation,
      close: vi.fn(),
    } as unknown as Window;
    const openLinkedIn = vi.spyOn(window, "open").mockReturnValue(openedWindow);

    render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));
    const shareButton = await screen.findByRole("button", { name: "Share on LinkedIn" });

    expect(screen.queryByRole("button", { name: "Prepare badge for LinkedIn" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue to LinkedIn" })).toBeNull();
    fireEvent.click(shareButton);

    expect(openLinkedIn).toHaveBeenCalledWith("about:blank", "_blank");
    await waitFor(() => expect(popupLocation.href).not.toBe(""));

    const composerUrl = new URL(popupLocation.href);
    const caption = composerUrl.searchParams.get("text") ?? "";
    expect(composerUrl.origin).toBe("https://www.linkedin.com");
    expect(caption).toContain("2 merged pull requests into main.");
    expect(caption).toContain("@Assembly");
    expect(caption).not.toContain("Anubhab");
    expect(caption).not.toContain("linkedin.com/in/anubhab7105");
    expect(screen.queryByLabelText("Prepared LinkedIn caption")).toBeNull();
    expect(getContributionLookups()).toBe(2);
  });

  it("does not download a badge when its refresh completes after unmount", async () => {
    cleanupBadgeEnvironment = stubBadgeEnvironment();
    const delayedProfile = deferred<Response>();
    let profileLookups = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/users/alice") {
        profileLookups += 1;
        return profileLookups === 1 ? jsonResponse(alice) : delayedProfile.promise;
      }
      if (url.pathname === "/search/issues") {
        return jsonResponse({ total_count: 2, incomplete_results: false });
      }
      throw new Error("Unexpected GitHub API request: " + url.toString());
    });
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download my Bronze badge" }));
    await waitFor(() => expect(profileLookups).toBe(2));

    unmount();
    delayedProfile.resolve(jsonResponse(alice));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });

  it("does not download or redirect a pending share after unmount", async () => {
    cleanupBadgeEnvironment = stubBadgeEnvironment();
    const delayedProfile = deferred<Response>();
    let profileLookups = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/users/alice") {
        profileLookups += 1;
        return profileLookups === 1 ? jsonResponse(alice) : delayedProfile.promise;
      }
      if (url.pathname === "/search/issues") {
        return jsonResponse({ total_count: 2, incomplete_results: false });
      }
      throw new Error("Unexpected GitHub API request: " + url.toString());
    });
    vi.stubGlobal("fetch", fetchMock);

    const popupLocation = { href: "" };
    const openedWindow = {
      opener: null,
      closed: false,
      location: popupLocation,
      close: vi.fn(),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(openedWindow);

    const { unmount } = render(<RecognitionClient />);
    fireEvent.change(screen.getByLabelText("Your GitHub username"), {
      target: { value: "alice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check my contributions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Share on LinkedIn" }));
    await waitFor(() => expect(profileLookups).toBe(2));

    unmount();
    delayedProfile.resolve(jsonResponse(alice));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(openedWindow.close).toHaveBeenCalled();
    expect(popupLocation.href).toBe("");
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });
});


describe("certificate badge design", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    renderedBadgeSize = null;
    renderedBadgeText = [];
    renderedBadgeImageDraws = 0;
    renderedBadgeFontAssignments = [];
    renderedBadgeScaleCalls = [];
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

      await waitFor(() => expect(renderedBadgeSize).toEqual([1200, 1470]));
      expect(renderedBadgeImageDraws).toBe(1);
      expect(renderedBadgeLogoSource).toBe("/assembly-dotted-a.png");
      expect(renderedBadgeFontAssignments.some((font) => font.includes("Dancing Script"))).toBe(true);
      expect(renderedBadgeScaleCalls).toContainEqual(
        tierName === "Diamond" ? [1.16, 1.16] : [1.2, 1.15],
      );
      expect(renderedBadgeText).toEqual(expect.arrayContaining([
        "SSEMBLY",
        "Let intelligence challenge itself",
        "A NOTE OF RECOGNITION",
        "For making Assembly better through meaningful contributions",
        "This recognition is presented to",
        "Alice",
        tierLabel,
        "GitHub: alice",
        "Repo: anubhab7105/Assembly",
        "No. of PR(s) Merged: " + merged,
        "“For The Developers, By The Developers”",
      ]));
      expect(renderedBadgeText).not.toContain("CONTRIBUTOR");
      expect(renderedBadgeText).not.toContain("SCAN TO VERIFY");
      expect(renderedBadgeText).not.toContain("For the Devs, By the Devs");
    },
  );
});
