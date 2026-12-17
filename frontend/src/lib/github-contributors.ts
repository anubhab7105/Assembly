export type AssemblyContributor = {
  login: string;
  name: string;
  avatarUrl: string;
  profileUrl: string;
  mergedPullRequests: number;
  latestMergedAt: string;
};

export type ContributorResult = {
  contributors: AssemblyContributor[];
  unavailable: boolean;
};

type GitHubPullRequest = {
  merged_at?: string | null;
  base?: { ref?: string } | null;
  user?: {
    login?: string;
    avatar_url?: string;
    type?: string;
  } | null;
};

const REPOSITORY = "anubhab7105/Assembly";
const DEFAULT_BRANCH = "main";
const PAGE_SIZE = 100;

export function resolveContributorName(login: string, profileName?: string | null): string {
  const trimmedName = profileName?.trim();
  return trimmedName || login;
}

type GitHubProfile = {
  name?: string | null;
};

export function aggregateContributors(
  pullRequests: GitHubPullRequest[],
): AssemblyContributor[] {
  const contributors = new Map<string, AssemblyContributor>();

  for (const pullRequest of pullRequests) {
    const user = pullRequest.user;
    const login = user?.login?.trim();
    const mergedAt = pullRequest.merged_at;

    if (
      !user ||
      !login ||
      !mergedAt ||
      pullRequest.base?.ref !== DEFAULT_BRANCH ||
      user?.type === "Bot" ||
      login.toLowerCase().endsWith("[bot]")
    ) {
      continue;
    }

    const key = login.toLowerCase();
    const existing = contributors.get(key);

    if (existing) {
      existing.mergedPullRequests += 1;
      if (mergedAt > existing.latestMergedAt) {
        existing.latestMergedAt = mergedAt;
      }
      continue;
    }

    contributors.set(key, {
      login,
      name: login,
      avatarUrl: user.avatar_url || ("https://github.com/" + encodeURIComponent(login) + ".png"),
      profileUrl: "https://github.com/" + encodeURIComponent(login),
      mergedPullRequests: 1,
      latestMergedAt: mergedAt,
    });
  }

  return [...contributors.values()].sort((a, b) => {
    if (a.mergedPullRequests !== b.mergedPullRequests) {
      return b.mergedPullRequests - a.mergedPullRequests;
    }
    return b.latestMergedAt.localeCompare(a.latestMergedAt);
  });
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 45000;

type ContributorCacheState = {
  inFlight: Promise<ContributorResult> | null;
  cached: { result: ContributorResult; expiresAt: number } | null;
};

const globalCacheHost = globalThis as typeof globalThis & {
  __assemblyContributorsCache?: ContributorCacheState;
};

function getCacheState(): ContributorCacheState {
  if (!globalCacheHost.__assemblyContributorsCache) {
    globalCacheHost.__assemblyContributorsCache = { inFlight: null, cached: null };
  }
  return globalCacheHost.__assemblyContributorsCache;
}

async function fetchAssemblyContributors(): Promise<ContributorResult> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (token) {
    headers.Authorization = "Bearer " + token;
  }

  const pullRequests: GitHubPullRequest[] = [];

  try {
    for (let page = 1; ; page += 1) {
      const url = new URL("https://api.github.com/repos/" + REPOSITORY + "/pulls");
      url.searchParams.set("state", "closed");
      url.searchParams.set("per_page", String(PAGE_SIZE));
      url.searchParams.set("sort", "updated");
      url.searchParams.set("direction", "desc");
      url.searchParams.set("page", String(page));

      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        return { contributors: [], unavailable: true };
      }

      const pagePullRequests = (await response.json()) as GitHubPullRequest[];
      pullRequests.push(...pagePullRequests);

      if (pagePullRequests.length < PAGE_SIZE) {
        break;
      }
    }

    const contributors = aggregateContributors(pullRequests);

    // Pull-request payloads expose usernames, not profile display names.
    // Fetch each distinct contributor's public profile once during the static build.
    const contributorsWithNames = await Promise.all(
      contributors.map(async (contributor) => {
        try {
          const profileResponse = await fetch(
            "https://api.github.com/users/" + encodeURIComponent(contributor.login),
            {
              headers,
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            },
          );

          if (!profileResponse.ok) {
            return contributor;
          }

          const profile = (await profileResponse.json()) as GitHubProfile;
          return {
            ...contributor,
            name: resolveContributorName(contributor.login, profile.name),
          };
        } catch {
          // A missing/unavailable public name should never hide a valid contributor.
          return contributor;
        }
      }),
    );

    return {
      contributors: contributorsWithNames,
      unavailable: false,
    };
  } catch {
    // Keep a transient GitHub API failure from breaking the static-site build.
    return { contributors: [], unavailable: true };
  }
}

/**
 * The frontend is configured with output: "export", so this request runs
 * during next build and its result is embedded in the generated page.
 * Vercel rebuilds the static site when a merged PR updates the main branch.
 * In dev mode, deduplicate concurrent prefetches/renders and cache briefly
 * so client navigation does not stall on repeated GitHub API calls.
 */
export async function getAssemblyContributors(): Promise<ContributorResult> {
  const state = getCacheState();
  const now = Date.now();

  if (state.cached && state.cached.expiresAt > now) {
    return state.cached.result;
  }

  if (state.inFlight) {
    return state.inFlight;
  }

  const request = fetchAssemblyContributors()
    .then((result) => {
      if (!result.unavailable) {
        state.cached = { result, expiresAt: Date.now() + CACHE_TTL_MS };
      }
      return result;
    })
    .finally(() => {
      if (state.inFlight === request) {
        state.inFlight = null;
      }
    });

  state.inFlight = request;
  return request;
}
