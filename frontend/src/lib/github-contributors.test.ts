import { describe, expect, it } from "vitest";
import { aggregateContributors } from "./github-contributors";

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
