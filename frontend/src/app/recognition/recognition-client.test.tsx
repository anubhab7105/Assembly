// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { buildLinkedInComposerUrl, RecognitionClient } from "./recognition-client";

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

describe("RecognitionClient lookup concurrency", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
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
    expect(screen.getByRole("button", { name: "Share badge on LinkedIn" })).toBeTruthy();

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
    const caption = "Proud to earn my Bronze badge.\\nVerify: https://example.com/verify";
    const composerUrl = new URL(buildLinkedInComposerUrl(caption));

    expect(composerUrl.origin).toBe("https://www.linkedin.com");
    expect(composerUrl.pathname).toBe("/feed/");
    expect(composerUrl.searchParams.get("shareActive")).toBe("true");
    expect(composerUrl.searchParams.get("text")).toBe(caption);
  });

});
