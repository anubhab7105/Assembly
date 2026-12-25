import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aggregateContributors,
  getAssemblyContributors,
  resolveContributorName,
} from "./github-contributors";

describe("aggregateContributors", () => {
  it("includes only human authors of PRs merged into main", () => {
    const contributors = aggregateContributors([
      {
        merged_at: "2026-12-10T10:00:00Z",
        base: { ref: "main" },
        user: {
          login: "first-contributor",
          avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
          type: "User",
        },
      },
      {
        merged_at: null,
        base: { ref: "main" },
        user: { login: "unmerged-user", type: "User" },
      },
      {
        merged_at: "2026-12-10T11:00:00Z",
        base: { ref: "develop" },
        user: { login: "other-branch-user", type: "User" },
      },
      {
        merged_at: "2026-12-10T12:00:00Z",
        base: { ref: "main" },
        user: { login: "automation[bot]", type: "Bot" },
      },
    ]);

    expect(contributors).toHaveLength(1);
    expect(contributors[0]).toMatchObject({
      login: "first-contributor",
      mergedPullRequests: 1,
      profileUrl: "https://github.com/first-contributor",
    });
  });

  it("deduplicates usernames case-insensitively and counts merged PRs", () => {
    const contributors = aggregateContributors([
      {
        merged_at: "2026-12-01T10:00:00Z",
        base: { ref: "main" },
        user: { login: "AssemblyDev", avatar_url: "https://avatars.githubusercontent.com/u/2?v=4" },
      },
      {
        merged_at: "2026-12-12T10:00:00Z",
        base: { ref: "main" },
        user: { login: "assemblydev", avatar_url: "https://avatars.githubusercontent.com/u/2?v=4" },
      },
    ]);

    expect(contributors).toHaveLength(1);
    expect(contributors[0].mergedPullRequests).toBe(2);
    expect(contributors[0].latestMergedAt).toBe("2026-12-12T10:00:00Z");
  });

  it("sorts by merged PR count, then by latest merge date", () => {
    const contributors = aggregateContributors([
      {
        merged_at: "2026-12-10T10:00:00Z",
        base: { ref: "main" },
        user: { login: "one-pr" },
      },
      {
        merged_at: "2026-12-11T10:00:00Z",
        base: { ref: "main" },
        user: { login: "two-prs" },
      },
      {
        merged_at: "2026-12-09T10:00:00Z",
        base: { ref: "main" },
        user: { login: "two-prs" },
      },
    ]);

    expect(contributors.map((contributor) => contributor.login)).toEqual([
      "two-prs",
      "one-pr",
    ]);
    expect(contributors[0].mergedPullRequests).toBe(2);
  });

  it("constructs a GitHub avatar URL when the API omits one", () => {
    const contributors = aggregateContributors([
      {
        merged_at: "2026-12-12T10:00:00Z",
        base: { ref: "main" },
        user: { login: "avatar-fallback" },
      },
    ]);

    expect(contributors[0].avatarUrl).toBe("https://github.com/avatar-fallback.png");
  });
});

describe("resolveContributorName", () => {
  it("uses a contributor's public GitHub profile name", () => {
    expect(resolveContributorName("anubhab7105", "Anubhab Das")).toBe("Anubhab Das");
  });

  it("trims whitespace around a public profile name", () => {
    expect(resolveContributorName("developer123", "  Developer Name  ")).toBe("Developer Name");
  });

  it("falls back to the GitHub login when the public name is missing or blank", () => {
    expect(resolveContributorName("developer123", null)).toBe("developer123");
    expect(resolveContributorName("developer123", "   ")).toBe("developer123");
  });
});

describe("getAssemblyContributors", () => {
  const PAGE_SIZE = 100;

  type FakeReply = { status?: number; body?: unknown } | Error;

  function mergedPullRequest(login: string, mergedAt = "2026-12-10T10:00:00Z") {
    return { merged_at: mergedAt, base: { ref: "main" }, user: { login, type: "User" } };
  }

  function unmergedPullRequests(count: number) {
    return Array.from({ length: count }, () => ({
      merged_at: null,
      base: { ref: "main" },
      user: { login: "unmerged-user", type: "User" },
    }));
  }

  /** Replaces fetch with canned replies; pages and profiles not listed reply with 404. */
  function mockGitHub(replies: { pages: FakeReply[]; profiles?: Record<string, FakeReply> }) {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      void init;
      const url = new URL(input);
      const reply = url.pathname.startsWith("/users/")
        ? replies.profiles?.[decodeURIComponent(url.pathname.slice("/users/".length))]
        : replies.pages[Number(url.searchParams.get("page")) - 1];

      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply?.body ?? null), {
        status: reply ? (reply.status ?? 200) : 404,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const requestedUrls = () => fetchMock.mock.calls.map(([input]) => new URL(input));
    return {
      fetchMock,
      requestedPages: () =>
        requestedUrls()
          .filter((url) => url.pathname === "/repos/anubhab7105/Assembly/pulls")
          .map((url) => url.searchParams.get("page")),
      requestedProfiles: () =>
        requestedUrls()
          .filter((url) => url.pathname.startsWith("/users/"))
          .map((url) => url.pathname.slice("/users/".length)),
    };
  }

  beforeEach(() => {
    // A token on the developer's machine or in CI must not affect these tests.
    vi.stubEnv("GITHUB_TOKEN", undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("requests pages until one is not full and combines contributors across them", async () => {
    const github = mockGitHub({
      pages: [
        { body: [mergedPullRequest("alice"), ...unmergedPullRequests(PAGE_SIZE - 1)] },
        {
          body: [
            mergedPullRequest("alice", "2026-12-12T10:00:00Z"),
            ...unmergedPullRequests(PAGE_SIZE - 1),
          ],
        },
        { body: [mergedPullRequest("bob")] },
      ],
    });

    const result = await getAssemblyContributors();

    expect(github.requestedPages()).toEqual(["1", "2", "3"]);
    expect(result.unavailable).toBe(false);
    expect(result.contributors).toMatchObject([
      { login: "alice", mergedPullRequests: 2, latestMergedAt: "2026-12-12T10:00:00Z" },
      { login: "bob", mergedPullRequests: 1 },
    ]);
  });

  it("requests one more page when the last page is exactly full", async () => {
    const github = mockGitHub({
      pages: [
        { body: [mergedPullRequest("alice"), ...unmergedPullRequests(PAGE_SIZE - 1)] },
        { body: [] },
      ],
    });

    const result = await getAssemblyContributors();

    expect(github.requestedPages()).toEqual(["1", "2"]);
    expect(result.contributors.map((contributor) => contributor.login)).toEqual(["alice"]);
  });

  it("asks for closed pull requests in full pages", async () => {
    const github = mockGitHub({ pages: [{ body: [] }] });

    await expect(getAssemblyContributors()).resolves.toEqual({
      contributors: [],
      unavailable: false,
    });

    expect(github.fetchMock).toHaveBeenCalledTimes(1);
    const { searchParams } = new URL(github.fetchMock.mock.calls[0][0]);
    expect(searchParams.get("state")).toBe("closed");
    expect(searchParams.get("per_page")).toBe(String(PAGE_SIZE));
  });

  it.each<[string, FakeReply]>([
    // A usable body proves that the status alone marks the request as failed.
    ["returns an error status", { status: 403, body: [mergedPullRequest("ignored")] }],
    ["is rejected", new TypeError("network down")],
  ])("reports contributors as unavailable when a pull-request request %s", async (_, failure) => {
    const firstPage = mockGitHub({ pages: [failure] });
    await expect(getAssemblyContributors()).resolves.toEqual({
      contributors: [],
      unavailable: true,
    });
    expect(firstPage.fetchMock).toHaveBeenCalledTimes(1);

    // A later failure must not publish a partial list.
    const laterPage = mockGitHub({
      pages: [
        { body: [mergedPullRequest("alice"), ...unmergedPullRequests(PAGE_SIZE - 1)] },
        failure,
      ],
    });
    await expect(getAssemblyContributors()).resolves.toEqual({
      contributors: [],
      unavailable: true,
    });
    expect(laterPage.requestedPages()).toEqual(["1", "2"]);
    expect(laterPage.requestedProfiles()).toEqual([]);
  });

  it("uses trimmed profile names and falls back to the login when a name is blank or unavailable", async () => {
    mockGitHub({
      pages: [
        {
          body: [
            mergedPullRequest("alice", "2026-12-12T10:00:00Z"),
            mergedPullRequest("bob", "2026-12-11T10:00:00Z"),
            mergedPullRequest("carol", "2026-12-10T10:00:00Z"),
            mergedPullRequest("dave", "2026-12-09T10:00:00Z"),
          ],
        },
      ],
      profiles: {
        alice: { body: { name: "  Alice Example  " } },
        bob: { status: 500, body: { name: "Not Used" } },
        carol: new TypeError("network down"),
        dave: { body: { name: "   " } },
      },
    });

    const result = await getAssemblyContributors();

    expect(result.unavailable).toBe(false);
    expect(result.contributors.map(({ login, name }) => ({ login, name }))).toEqual([
      { login: "alice", name: "Alice Example" },
      { login: "bob", name: "bob" },
      { login: "carol", name: "carol" },
      { login: "dave", name: "dave" },
    ]);
  });

  it("fetches each distinct contributor's profile once", async () => {
    const github = mockGitHub({
      pages: [
        {
          body: [
            mergedPullRequest("Alice", "2026-12-12T10:00:00Z"),
            mergedPullRequest("alice", "2026-12-11T10:00:00Z"),
            mergedPullRequest("bob"),
            ...unmergedPullRequests(PAGE_SIZE - 3),
          ],
        },
        { body: [mergedPullRequest("alice", "2026-12-09T10:00:00Z")] },
      ],
    });

    await getAssemblyContributors();

    expect(github.requestedProfiles()).toEqual(["Alice", "bob"]);
  });

  it.each<[string, string | undefined, Record<string, string>]>([
    ["without an Authorization header when no token is set", undefined, {}],
    ["without an Authorization header when the token is blank", "   ", {}],
    ["with a trimmed token", "  test-token  ", { Authorization: "Bearer test-token" }],
  ])("sends the same GitHub headers on every request %s", async (_, token, authorization) => {
    vi.stubEnv("GITHUB_TOKEN", token);
    const github = mockGitHub({
      pages: [
        { body: [mergedPullRequest("alice"), ...unmergedPullRequests(PAGE_SIZE - 1)] },
        { body: [] },
      ],
      profiles: { alice: { body: { name: "Alice" } } },
    });

    await getAssemblyContributors();

    expect(github.fetchMock).toHaveBeenCalledTimes(3);
    for (const [input, init] of github.fetchMock.mock.calls) {
      // The token must only ever be sent to GitHub's API.
      expect(new URL(input).origin).toBe("https://api.github.com");
      expect(init?.headers).toEqual({
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...authorization,
      });
    }
  });
});
