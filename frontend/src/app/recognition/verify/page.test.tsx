// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VerifyRecognitionPage from "./page";

vi.mock("@/components/landing-header", () => ({
  LandingHeader: () => null,
}));
vi.mock("@/components/landing-footer", () => ({
  LandingFooter: () => null,
}));

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("recognition badge verification", () => {
  beforeEach(() => {
    window.history.replaceState(
      {},
      "",
      "/recognition/verify?user=old-name&id=ASM-111-2&count=2",
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("resolves a renamed account by numeric ID and uses its current login", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/user/111") {
        return jsonResponse({ id: 111, login: "new-name" });
      }
      if (url.pathname === "/search/issues") {
        expect(url.searchParams.get("q")).toContain("author:new-name");
        return jsonResponse({ total_count: 3, incomplete_results: false });
      }
      throw new Error("Unexpected GitHub API request: " + url.toString());
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<VerifyRecognitionPage />);

    expect(
      await screen.findByText(/This Bronze badge was issued to @new-name/),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/user/111");
  });

  it("rejects a malformed badge ID without making a GitHub request", async () => {
    window.history.replaceState(
      {},
      "",
      "/recognition/verify?user=old-name&id=ASM-not-a-number-2&count=2",
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<VerifyRecognitionPage />);

    expect(
      await screen.findByText(
        "The badge reference, issue count, or GitHub username is missing or invalid.",
      ),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
