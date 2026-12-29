import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import { ProviderFreshnessReport } from "./provider-freshness-report";
import { ApiClient, type FreshnessReport } from "@/lib/api-client";
import { isDesktopTauriRuntime } from "@/lib/desktop-auth";
import { PROVIDER_VERIFICATION_EVENT } from "@/lib/provider-verification-scheduler";

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    ApiClient: {
      ...actual.ApiClient,
      freshness: vi.fn(),
    },
  };
});

// The component branches on the desktop runtime only for the
// verification-event coalescing; the browser default keeps every other
// test on the fetch path. The desktop-coalescing test flips this.
vi.mock("@/lib/desktop-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/desktop-auth")>();
  return {
    ...actual,
    isDesktopTauriRuntime: vi.fn((): boolean => false),
  };
});

const dashboardCapabilities = {
  key_validation: true,
  model_discovery: false,
  quota_evidence: "dashboard_manual",
  observable_quota_fields: [],
  manual_confirmation: "Confirm limits in the provider dashboard.",
};

const fixture: FreshnessReport = {
  checked_at: "2026-12-23T12:00:00Z",
  // The backend's own classification date for this snapshot — the
  // authoritative comparison date for expiry checks.
  classified_on: "2026-12-23",
  stale_providers: ["groq"],
  providers: [
    {
      provider_id: "groq",
      enabled: true,
      state: "stale",
      routable: false,
      quota_source: "groq console",
      quota_last_verified: "2026-12-06",
      stale_after_days: 14,
      expires_on: "2026-12-20",
      issue: "Quota metadata is stale; re-check the provider dashboard.",
      capabilities: dashboardCapabilities,
    },
    {
      provider_id: "gemini",
      enabled: true,
      state: "fresh",
      routable: true,
      quota_source: "ai studio",
      quota_last_verified: "2026-12-22",
      stale_after_days: 14,
      expires_on: "2027-01-05",
      issue: null,
      capabilities: dashboardCapabilities,
    },
  ],
  scheduler: {
    running: true,
    refresh_interval_hours: 24,
    refresh_jitter: 0.2,
    sweep_count: 3,
    last_sweep_at: "2026-12-23T11:00:00Z",
  },
};

beforeEach(() => {
  // vitest.config.mts has no global clearMocks — reset here so
  // call-count assertions stay isolated between tests.
  vi.clearAllMocks();
  vi.mocked(ApiClient.freshness).mockResolvedValue(fixture);
});

afterEach(() => {
  // The interval-tick test uses fake timers; restore real timers even if
  // an assertion throws so later tests keep real Date/interval behavior.
  vi.useRealTimers();
});

describe("ProviderFreshnessReport (issue #39 phase 4)", () => {
  it("surfaces stale providers, failure reasons, and evidence sources", async () => {
    render(<ProviderFreshnessReport />);

    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });

    expect(screen.getByText(/1 provider needs a dashboard re-check/)).toBeTruthy();
    expect(screen.getByText("groq")).toBeTruthy();
    expect(screen.getByText("stale")).toBeTruthy();
    expect(screen.getByText("not routable")).toBeTruthy();
    expect(
      screen.getByText("Quota metadata is stale; re-check the provider dashboard."),
    ).toBeTruthy();
    expect(
      screen.getByText(/evidence: groq console \(verified 2026-12-06, expires 2026-12-20\)/),
    ).toBeTruthy();
    // Both fixture providers declare the same manual-confirmation
    // capability, so the confirmation line renders once per provider row.
    const confirmations = screen.getAllByText(
      "Confirm limits in the provider dashboard.",
    );
    expect(confirmations).toHaveLength(2);
    // The scheduler sentence describes the backend sweep, not this panel:
    // point 1 of review #6494518731 — keep the cadences distinguishable.
    expect(screen.getByText(/Backend catalog sweep runs every 24h/)).toBeTruthy();
    // The snapshot's checked_at is displayed so a stale "all current"
    // message is never presented as current (review 6505630379).
    expect(screen.getByText(/, snapshot checked /)).toBeTruthy();
  });

  it("shows a clean banner when every enabled provider is fresh", async () => {
    // Genuinely fresh response: the backend derives stale_providers from
    // enabled providers whose state is not "fresh", so keeping a stale row
    // here would model a state the endpoint never returns.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2026-12-23",
        expires_on: "2027-01-06",
      })),
    });

    render(<ProviderFreshnessReport />);

    await waitFor(() => {
      // Regex matcher: the banner shares its container with the
      // scheduler sentence, so exact-string matching would fail.
      expect(
        screen.getByText(
          /All enabled providers' catalog quota metadata is verified and current\./,
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/needs a dashboard re-check/)).toBeNull();
    expect(screen.queryByText("not routable")).toBeNull();
  });

  it("shows a non-blocking unavailable state with a retry when the endpoint fails", async () => {
    vi.mocked(ApiClient.freshness).mockRejectedValue(new Error("unavailable"));

    render(<ProviderFreshnessReport />);
    // The unavailable card must be visible (issue #39: network failures
    // stay visible without affecting the usability of the keys UI).
    await waitFor(() => {
      expect(
        screen.getByText("Quota metadata freshness is unavailable right now."),
      ).toBeTruthy();
    });
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry).toBeTruthy();

    // Retrying re-fetches and restores the panel when the endpoint
    // recovers — the failure state must not stick.
    vi.mocked(ApiClient.freshness).mockResolvedValue(fixture);
    retry.click();
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(screen.getByText("groq")).toBeTruthy();
    expect(
      screen.queryByText("Quota metadata freshness is unavailable right now."),
    ).toBeNull();
  });

  it("shows the unavailable state when a refresh fails after a successful load", async () => {
    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(screen.getByText("groq")).toBeTruthy();

    // A later verification-event refresh rejects: the panel must switch to
    // the unavailable state instead of keeping the already-rendered
    // (potentially outdated) report visible.
    vi.mocked(ApiClient.freshness).mockRejectedValueOnce(new Error("unavailable"));
    window.dispatchEvent(new Event(PROVIDER_VERIFICATION_EVENT));
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    });
    await act(async () => {});

    expect(screen.queryByText("groq")).toBeNull();
    expect(
      screen.getByText("Quota metadata freshness is unavailable right now."),
    ).toBeTruthy();
  });

  it("re-checks when a key verification completes (PR #155 event)", async () => {
    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
    expect(screen.getByText("not routable")).toBeTruthy();

    // The event-triggered refresh returns an updated report: the panel
    // must display the new data, not merely re-fetch it. A provider whose
    // state flips to "fresh" also carries current verification and expiry
    // dates — the backend would never report stale dates on a fresh row.
    vi.mocked(ApiClient.freshness).mockResolvedValueOnce({
      ...fixture,
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2026-12-23",
        expires_on: "2027-01-06",
      })),
    });
    window.dispatchEvent(new Event(PROVIDER_VERIFICATION_EVENT));
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByText("not routable")).toBeNull();
    });
    expect(
      screen.getByText(
        /All enabled providers' catalog quota metadata is verified and current\./,
      ),
    ).toBeTruthy();
  });

  it("derives the banner remediation from the provider state (Codex P3)", async () => {
    // An enabled provider with no models is 'incomplete' — a dashboard
    // re-check cannot make it routable, so the banner must point at a
    // models.yaml fix instead, and the provider's note says exactly what.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      stale_providers: ["nvidia"],
      providers: [
        {
          provider_id: "nvidia",
          enabled: true,
          state: "incomplete",
          routable: false,
          quota_source: "provider console: build.nvidia.com",
          quota_last_verified: "2026-12-22",
          stale_after_days: 14,
          expires_on: "2027-01-05",
          issue:
            "NO MODELS CONFIGURED for provider 'nvidia': add at least one model or set enabled: false",
          capabilities: dashboardCapabilities,
        },
      ],
    });

    render(<ProviderFreshnessReport />);

    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(screen.getByText(/1 provider needs a models\.yaml fix/)).toBeTruthy();
    // The dashboard phrase must not appear: a dashboard visit cannot
    // fix a missing-models provider, so implying it would restore
    // routability would be misleading.
    expect(screen.queryByText(/dashboard re-check/)).toBeNull();
    expect(screen.getByText(/limits are not counted until then/)).toBeTruthy();
    expect(
      screen.getByText(
        "NO MODELS CONFIGURED for provider 'nvidia': add at least one model or set enabled: false",
      ),
    ).toBeTruthy();
    expect(screen.getByText("not routable")).toBeTruthy();
  });

  it("excludes disabled providers from the attention banner", async () => {
    // A disabled provider can be stale without turning the banner red:
    // its unverified metadata is not actionable, so needsAttention
    // filters on provider.enabled while the row itself still renders.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      providers: [
        { ...fixture.providers[0]!, enabled: false },
        fixture.providers[1]!,
      ],
    });

    render(<ProviderFreshnessReport />);

    await waitFor(() => {
      expect(
        screen.getByText(
          /All enabled providers' catalog quota metadata is verified and current\./,
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/needs a dashboard re-check/)).toBeNull();
    // The disabled provider's row is still listed with its stale chip.
    expect(screen.getByText("groq")).toBeTruthy();
    expect(screen.getByText("stale")).toBeTruthy();
  });

  it("never renders 'last sweep Invalid Date' for a malformed timestamp", async () => {
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      scheduler: { ...fixture.scheduler, last_sweep_at: "not-a-date" },
    });

    render(<ProviderFreshnessReport />);

    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(screen.queryByText(/Invalid Date/)).toBeNull();
    // The cadence sentence still renders; the suffixes (last sweep,
    // snapshot checked) are inserted before the closing period.
    expect(screen.getByText(/Backend catalog sweep runs every 24h/)).toBeTruthy();
  });

  it("splits the incomplete state into its two distinct remediations", async () => {
    // The backend's incomplete state has two causes with different fixes
    // (src/providers/freshness.py + config.py): an enabled provider with
    // zero models ("NO MODELS CONFIGURED") vs. models missing limit
    // values ("LIMITS NOT FILLED"). The banner must give each its own
    // remediation instead of one generic message.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      stale_providers: ["nvidia", "mistral"],
      providers: [
        {
          provider_id: "nvidia",
          enabled: true,
          state: "incomplete",
          routable: false,
          quota_source: "provider console: build.nvidia.com",
          quota_last_verified: "2026-12-22",
          stale_after_days: 14,
          expires_on: "2027-01-05",
          issue:
            "NO MODELS CONFIGURED for provider 'nvidia': add at least one model or set enabled: false",
          capabilities: dashboardCapabilities,
        },
        {
          provider_id: "mistral",
          enabled: true,
          state: "incomplete",
          routable: false,
          quota_source: "console.mistral.ai",
          quota_last_verified: "2026-12-22",
          stale_after_days: 14,
          expires_on: "2027-01-05",
          issue:
            "LIMITS NOT FILLED for enabled provider 'mistral' (fill from the dashboard or set enabled: false): mistral-large: rpm, rpd",
          capabilities: dashboardCapabilities,
        },
      ],
    });

    render(<ProviderFreshnessReport />);

    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    // No-models case: a dashboard visit cannot add models — point at
    // models.yaml.
    expect(
      screen.getByText(
        /1 provider needs a models\.yaml fix \(no models configured\)/,
      ),
    ).toBeTruthy();
    // Missing-limit-values case: limits exist on the dashboard but must be
    // reviewed into models.yaml — its own distinct remediation.
    expect(
      screen.getByText(
        /1 provider needs dashboard confirmation and a reviewed models\.yaml update/,
      ),
    ).toBeTruthy();
    // The generic dashboard re-check phrase must not appear for either.
    expect(screen.queryByText(/dashboard re-check/)).toBeNull();
    expect(screen.getByText(/limits are not counted until then/)).toBeTruthy();
    expect(
      screen.getByText(
        "LIMITS NOT FILLED for enabled provider 'mistral' (fill from the dashboard or set enabled: false): mistral-large: rpm, rpd",
      ),
    ).toBeTruthy();
  });

  it("derives the missing-state remediation from the provider's actual gap", async () => {
    // A 'missing' provider never had quota evidence recorded in
    // models.yaml — the backend issue says "add quota_source" — so the
    // banner must not send the user to a dashboard that cannot fix it.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      stale_providers: ["cerebras"],
      providers: [
        {
          provider_id: "cerebras",
          enabled: true,
          state: "missing",
          routable: false,
          quota_source: null,
          quota_last_verified: null,
          stale_after_days: 14,
          expires_on: null,
          issue:
            "QUOTA METADATA MISSING for provider 'cerebras': add quota_source",
          capabilities: dashboardCapabilities,
        },
      ],
    });

    render(<ProviderFreshnessReport />);

    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(
      screen.getByText(
        /1 provider needs quota evidence \(source or verification date\) recorded/,
      ),
    ).toBeTruthy();
    // A dashboard visit cannot record evidence that was never captured —
    // the missing state must not imply a dashboard re-check.
    expect(screen.queryByText(/dashboard re-check/)).toBeNull();
    expect(
      screen.getByText(
        "QUOTA METADATA MISSING for provider 'cerebras': add quota_source",
      ),
    ).toBeTruthy();
    expect(screen.getByText("evidence: none (Not recorded)")).toBeTruthy();
  });

  it("re-checks when the view becomes active with an outdated snapshot", async () => {
    // checked_at older than the 24h sweep interval: the displayed
    // snapshot predates the backend's latest sweep, so an active view
    // must refresh it (issue #39 review: no stale "all current" banner).
    const outdated = new Date(Date.now() - 25 * 3_600_000).toISOString();
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: outdated,
    });

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
    expect(screen.getByText("not routable")).toBeTruthy();

    // The event-triggered refresh returns the post-sweep report: the
    // panel must display the new snapshot, not merely re-fetch it.
    vi.mocked(ApiClient.freshness).mockResolvedValueOnce({
      ...fixture,
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2026-12-23",
        expires_on: "2027-01-06",
      })),
    });
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByText("not routable")).toBeNull();
    });
    expect(
      screen.getByText(
        /All enabled providers' catalog quota metadata is verified and current\./,
      ),
    ).toBeTruthy();
  });

  it("leaves a current snapshot untouched when the view becomes active", async () => {
    // checked_at is one minute old — well inside the sweep interval. The
    // base fixture's groq row is *stale* with an already-expired
    // expires_on: non-fresh rows are excluded from the expiry gate, so
    // a stale provider must never force continuous re-fetches on focus
    // or the 60s tick (review: avoid endless re-check loops).
    const current = new Date(Date.now() - 60_000).toISOString();
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: current,
    });

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });

    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
  });

  it("treats the expiry day itself as still verified (backend: today > expires_on)", async () => {
    // The backend only marks a row stale when the classification date is
    // strictly greater than expires_on (src/providers/freshness.py), so
    // fresh rows expiring *today* are still verified — no activity
    // re-check. classified_on is the backend's own classification date,
    // so the comparison never touches the browser's local calendar.
    const current = new Date(Date.now() - 60_000).toISOString();
    const today = new Date();
    const iso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: current,
      classified_on: iso(today),
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        expires_on: iso(today),
      })),
    });

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });

    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
  });

  it("re-checks a fresh provider whose evidence expired yesterday (backend: today > expires_on)", async () => {
    // The day after expiry the backend classifies the row stale, so an
    // active view re-checks — but only while the fetch is not already
    // pending (duplicate guard on the activity handlers).
    const current = new Date(Date.now() - 60_000).toISOString();
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const iso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: current,
      classified_on: iso(today),
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        expires_on: iso(yesterday),
      })),
    });

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    });
  });

  it("never re-fetches just because the browser is ahead of the server's classification date", async () => {
    // Timezone-skew regression (Codex P3 / review 6505630379): the server
    // classified this snapshot on 2020-01-01 and the evidence expires
    // that same day — per the backend's own date the row is still
    // verified. A browser in a far-ahead timezone (or just later in
    // time) must not force continuous re-fetches; the old local-calendar
    // comparison would have re-fetched here on every tick and focus.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: new Date(Date.now() - 60_000).toISOString(),
      classified_on: "2020-01-01",
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2019-12-18",
        expires_on: "2020-01-01",
      })),
    });

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
  });

  it("still re-checks expired evidence when the server is ahead of the browser's clock", async () => {
    // The mirror direction: the backend's classification date says the
    // evidence is already expired (2099-01-02 > 2099-01-01), so an
    // active view must re-check even though the browser's own calendar
    // is far behind — a behind browser must not keep an expired row
    // displayed as current.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: new Date(Date.now() - 60_000).toISOString(),
      classified_on: "2099-01-02",
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2098-12-19",
        expires_on: "2099-01-01",
      })),
    });

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    });
  });

  it("never re-fetches when the browser clock is a day ahead and next_midnight_utc is present", async () => {
    // Server-anchored boundary (review: the browser wall clock must never
    // be trusted): the backend classified this snapshot at
    // 2026-12-24T12:00Z and its next calendar midnight is the
    // server-provided instant 2026-12-25T00:00Z, but the browser's clock
    // is a full day ahead. checked_at plus the locally-measured elapsed
    // time since receipt still lands before that instant, so a fresh
    // snapshot must not be re-fetched — the pre-fix raw Date.now() read
    // would roll the server date forward and force refetches on every
    // focus and tick.
    const aheadSpy = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-12-25T12:00:00Z"));
    try {
      vi.mocked(ApiClient.freshness).mockResolvedValue({
        ...fixture,
        checked_at: "2026-12-24T12:00:00Z",
        classified_on: "2026-12-24",
        next_midnight_utc: "2026-12-25T00:00:00Z",
        stale_providers: [],
        providers: fixture.providers.map((provider) => ({
          ...provider,
          state: "fresh",
          routable: true,
          issue: null,
          quota_last_verified: "2026-12-10",
          expires_on: "2027-01-06",
        })),
      });

      render(<ProviderFreshnessReport />);
      await waitFor(() => {
        expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
      });
      expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

      window.dispatchEvent(new Event("focus"));
      await act(async () => {});
      expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
    } finally {
      aheadSpy.mockRestore();
    }
  });

  it("still re-checks expired evidence when the browser clock is a day behind and next_midnight_utc is present", async () => {
    // Mirror direction: the server classified on 2026-12-24 and the
    // fresh provider's evidence expired 2026-12-23, but the browser's
    // clock is a full day behind. Anchoring to checked_at keeps the
    // server's date authoritative — while the server is still on its
    // classification day the backend's `today > expires_on` rule is a
    // pure date comparison — so the active view re-checks; the pre-fix
    // raw Date.now() read would roll the server date back and keep the
    // expired row displayed as current.
    const behindSpy = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-12-23T12:00:00Z"));
    try {
      vi.mocked(ApiClient.freshness).mockResolvedValue({
        ...fixture,
        checked_at: "2026-12-24T12:00:00Z",
        classified_on: "2026-12-24",
        next_midnight_utc: "2026-12-25T00:00:00Z",
        stale_providers: [],
        providers: fixture.providers.map((provider) => ({
          ...provider,
          state: "fresh",
          routable: true,
          issue: null,
          quota_last_verified: "2026-12-09",
          expires_on: "2026-12-23",
        })),
      });

      render(<ProviderFreshnessReport />);
      await waitFor(() => {
        expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
      });
      expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

      window.dispatchEvent(new Event("focus"));
      await act(async () => {});
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    } finally {
      behindSpy.mockRestore();
    }
  });

  it("does not stack a duplicate fetch when the view becomes active while one is pending", async () => {
    // Focus while the initial fetch is still in flight must not start a
    // second request; once it settles, the next activity re-check is
    // allowed again (review: pendingLoads guard).
    let release: ((value: FreshnessReport) => void) | undefined;
    vi.mocked(ApiClient.freshness).mockImplementation(
      () =>
        new Promise<FreshnessReport>((resolve) => {
          release = resolve;
        }),
    );

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
    });

    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // Settle the pending fetch with an outdated snapshot, then the next
    // focus re-check runs — the guard must not stick.
    const outdated = new Date(Date.now() - 25 * 3_600_000).toISOString();
    release?.({ ...fixture, checked_at: outdated });
    await act(async () => {});
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    });
  });

  it("re-checks an outdated snapshot on the visible-only interval tick (continuously-open views)", async () => {
    // A Keys Manager left open past the sweep interval never fires focus
    // (review 6505630379): a slow 60s tick must re-check an outdated
    // snapshot while the tab is visible — and never redundantly once the
    // displayed snapshot is current.
    const outdated = new Date(Date.now() - 25 * 3_600_000).toISOString();
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: outdated,
    });
    vi.useFakeTimers();

    render(<ProviderFreshnessReport />);
    // Mount fetch + first tick: the outdated snapshot gets re-checked.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);

    // The next tick returns a current snapshot (fresh rows, recent
    // checked_at, no expired evidence) and the panel displays it.
    vi.mocked(ApiClient.freshness).mockResolvedValue({
      ...fixture,
      checked_at: new Date(Date.now() - 60_000).toISOString(),
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2026-12-23",
        expires_on: "2027-01-06",
      })),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(3);
    expect(
      screen.getByText(
        /All enabled providers' catalog quota metadata is verified and current\./,
      ),
    ).toBeTruthy();

    // A current snapshot is never re-fetched by the tick.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(3);
  });

  it("degrades a stalled fetch to the unavailable state instead of pinning pending forever", async () => {
    // CodeRabbit review (f619045): a request that never settles must not
    // keep the last verdict visible with no recovery path — after the
    // request deadline the panel degrades to the unavailable/retry
    // state, a late response is ignored, and activity re-checks work
    // again (the deadline cleared the in-flight flag).
    let release: ((value: FreshnessReport) => void) | undefined;
    let stalledSignal: AbortSignal | undefined;
    vi.mocked(ApiClient.freshness).mockImplementation(
      (signal?: AbortSignal) =>
        new Promise<FreshnessReport>((resolve) => {
          stalledSignal = signal;
          release = resolve;
        }),
    );
    vi.useFakeTimers();

    render(<ProviderFreshnessReport />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // While the read is stalled, activity must not stack duplicates.
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // The request deadline (20s) retires the stalled read: the panel
    // degrades to the unavailable state with a manual retry.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(
      screen.getByText("Quota metadata freshness is unavailable right now."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    // The deadline also cancels the underlying fetch (CodeRabbit review
    // on db03758): the stalled connection is released, not just ignored.
    expect(stalledSignal?.aborted).toBe(true);

    // A late response is ignored via the retired generation — the
    // unavailable state stands, the stale read never lands.
    release?.(fixture);
    await act(async () => {});
    expect(screen.queryByText("groq")).toBeNull();
    expect(
      screen.getByText("Quota metadata freshness is unavailable right now."),
    ).toBeTruthy();

    // Recovery: pending was cleared by the deadline and no snapshot is
    // displayed, so the next activity re-check fetches again.
    vi.mocked(ApiClient.freshness).mockResolvedValue(fixture);
    window.dispatchEvent(new Event("focus"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    expect(screen.getByText("groq")).toBeTruthy();
  });

  it("aborts the superseded in-flight fetch when a newer load starts", async () => {
    // CodeRabbit review (db03758) / review 6513200613: retiring the
    // generation alone leaves the superseded request occupying browser
    // network resources — a newer load must cancel the previous fetch.
    let supersededSignal: AbortSignal | undefined;
    vi.mocked(ApiClient.freshness)
      .mockImplementationOnce(
        (signal?: AbortSignal) =>
          new Promise<FreshnessReport>((_resolve, reject) => {
            supersededSignal = signal;
            signal?.addEventListener(
              "abort",
              () =>
                reject(
                  new DOMException("The operation was aborted.", "AbortError"),
                ),
              { once: true },
            );
          }),
      )
      .mockResolvedValue(fixture);

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
    });
    expect(supersededSignal).toBeTruthy();
    expect(supersededSignal?.aborted).toBe(false);

    // A verification event starts a newer load: the superseded fetch is
    // cancelled outright, and the newer snapshot owns the panel.
    window.dispatchEvent(new Event(PROVIDER_VERIFICATION_EVENT));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    expect(supersededSignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(screen.getByText("groq")).toBeTruthy();
    });
  });

  it("aborts the in-flight fetch on unmount", async () => {
    // Review 6513200613: unmount must release the underlying request,
    // not just ignore its late response (also covers StrictMode
    // remounts, where the remount's fetch owns the panel).
    let unmountSignal: AbortSignal | undefined;
    vi.mocked(ApiClient.freshness).mockImplementation(
      (signal?: AbortSignal) =>
        new Promise<FreshnessReport>(() => {
          unmountSignal = signal;
        }),
    );

    const { unmount } = render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
    });
    expect(unmountSignal).toBeTruthy();
    expect(unmountSignal?.aborted).toBe(false);

    act(() => {
      unmount();
    });
    expect(unmountSignal?.aborted).toBe(true);
  });

  it("re-checks when the server's calendar crosses past the snapshot's classification date", async () => {
    // CodeRabbit review (f619045): the backend classifies with
    // date.today(), so verdicts flip at the *server's* midnight — which
    // can be far sooner than a full elapsed sweep interval. The visible
    // tick must re-check at that calendar boundary, and must not
    // re-fetch while the server is still on the same calendar day.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T20:00:00Z"));
    const freshSnapshot: FreshnessReport = {
      ...fixture,
      checked_at: "2026-12-23T19:59:00Z",
      classified_on: "2026-12-23",
      // Exact backend-calendar path: the response carries the server's
      // next calendar midnight as an absolute UTC instant, so the
      // boundary comparison never touches the browser's clock.
      next_midnight_utc: "2026-12-24T00:00:00Z",
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2026-12-23",
        expires_on: "2027-01-06",
      })),
    };
    // After the midnight re-check the endpoint returns the day-24
    // classification — no further re-fetch may fire for it.
    vi.mocked(ApiClient.freshness)
      .mockResolvedValueOnce(freshSnapshot)
      .mockResolvedValue({
        ...freshSnapshot,
        checked_at: "2026-12-24T00:00:30Z",
        classified_on: "2026-12-24",
        next_midnight_utc: "2026-12-25T00:00:00Z",
      });

    render(<ProviderFreshnessReport />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // Same server calendar day, snapshot current: the tick must not
    // re-fetch (well under the 24h sweep interval since receipt).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // The server's calendar crosses midnight: the next tick re-checks.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * 3_600_000 + 60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);

    // The day-24 snapshot is current again — no further re-fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
  });

  it("re-checks at the server-provided midnight instant, never offset arithmetic (DST-shifted zone)", async () => {
    // CodeRabbit review 6514132986 / finding 5060221658: a UTC offset
    // captured at request time goes stale when the server's zone
    // shifts its midnight across a DST transition. The boundary must
    // be the server-provided instant, not a client-side derivation:
    // this server's next calendar midnight is 2026-12-25T04:00:00Z (a
    // zone whose local midnight sits four hours into the UTC day).
    // Pre-fix code had no boundary field and would fall back to
    // whole-elapsed-days arithmetic — 8 hours is 0 whole days, so it
    // would never re-check here.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T20:00:00Z"));
    const dstSnapshot: FreshnessReport = {
      ...fixture,
      checked_at: "2026-12-24T20:00:00Z",
      classified_on: "2026-12-24",
      next_midnight_utc: "2026-12-25T04:00:00Z",
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2026-12-24",
        expires_on: "2027-01-07",
      })),
    };
    vi.mocked(ApiClient.freshness)
      .mockResolvedValueOnce(dstSnapshot)
      .mockResolvedValue({
        ...dstSnapshot,
        checked_at: "2026-12-25T04:00:30Z",
        classified_on: "2026-12-25",
        next_midnight_utc: "2026-12-26T04:00:00Z",
      });

    render(<ProviderFreshnessReport />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // Before the server's midnight instant the snapshot stays current
    // (7 elapsed hours is well under the 24h sweep interval).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7 * 3_600_000 + 60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // The server-anchored clock reaches the server's own midnight
    // instant (04:00Z — not 00:00Z offset arithmetic would guess):
    // the next tick re-checks even though a full day has not elapsed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600_000 + 60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);

    // The day-25 snapshot is current again — no further re-fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
  });

  it("coalesces verification events and ignores Retry clicks behind an in-flight desktop request instead of stacking a concurrent op", async () => {
    // CodeRabbit review 6514132986 + Retry guard (discussion_r5082441520):
    // in the Tauri runtime an abort cannot cancel the underlying HTTP op
    // (Rust owns the call), so neither verification events nor repeated
    // Retry clicks arriving while a desktop request is pending may start
    // a second concurrent backend operation — verification events
    // coalesce into exactly one trailing refresh that runs when the
    // in-flight request settles.
    vi.mocked(isDesktopTauriRuntime).mockReturnValue(true);
    let call = 0;
    let releaseSecond: ((value: FreshnessReport) => void) | undefined;
    let releaseThird: ((value: FreshnessReport) => void) | undefined;
    vi.mocked(ApiClient.freshness).mockImplementation(() => {
      call += 1;
      if (call === 1) return Promise.reject(new Error("offline"));
      if (call === 2) {
        return new Promise<FreshnessReport>((resolve) => {
          releaseSecond = resolve;
        });
      }
      return new Promise<FreshnessReport>((resolve) => {
        releaseThird = resolve;
      });
    });
    try {
      render(<ProviderFreshnessReport />);
      // First load fails so the unavailable card and Retry button are visible.
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

      // Clicking Retry starts the second (in-flight) desktop request.
      act(() => {
        retry.click();
      });
      await waitFor(() => {
        expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
      });

      // Repeated Retry clicks and two verification events while the
      // desktop request is in flight: Retry is ignored and the events
      // coalesce — no concurrent backend operation starts.
      act(() => {
        retry.click();
        window.dispatchEvent(new Event(PROVIDER_VERIFICATION_EVENT));
        window.dispatchEvent(new Event(PROVIDER_VERIFICATION_EVENT));
        retry.click();
      });
      await act(async () => {});
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);

      // The in-flight request settles: exactly one trailing refresh
      // runs for the coalesced verification events (not per event/click).
      releaseSecond?.(fixture);
      await waitFor(() => {
        expect(ApiClient.freshness).toHaveBeenCalledTimes(3);
      });
      releaseThird?.(fixture);
      await act(async () => {});
      expect(ApiClient.freshness).toHaveBeenCalledTimes(3);
    } finally {
      vi.mocked(isDesktopTauriRuntime).mockReturnValue(false);
    }
  });

  it("re-checks immediately when the snapshot's boundary instant has already passed", async () => {
    // CodeRabbit/codex reviews on the backend boundary: a response that
    // crossed the server's midnight mid-request pairs yesterday's
    // classification with an already-passed boundary. The panel must
    // treat such a snapshot as outdated on the very next activity —
    // well before the sweep interval — so yesterday's verdicts are
    // never displayed as current for almost a day. (The fix is
    // backend-side: the boundary is derived from classified_on, not
    // the request clock; this test locks the client contract.)
    const now = Date.now();
    const crossedMidnight: FreshnessReport = {
      ...fixture,
      checked_at: new Date(now).toISOString(),
      // Classified yesterday server-side; the boundary after that day
      // has already passed by an hour.
      classified_on: new Date(now - 86_400_000).toISOString().slice(0, 10),
      next_midnight_utc: new Date(now - 3_600_000).toISOString(),
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: new Date(now - 86_400_000).toISOString().slice(0, 10),
        expires_on: "2099-01-01",
      })),
    };
    const refreshed: FreshnessReport = {
      ...fixture,
      checked_at: new Date(now).toISOString(),
      classified_on: new Date(now).toISOString().slice(0, 10),
      next_midnight_utc: new Date(now + 86_400_000).toISOString(),
      stale_providers: [],
      providers: crossedMidnight.providers,
    };
    vi.mocked(ApiClient.freshness)
      .mockResolvedValueOnce(crossedMidnight)
      .mockResolvedValue(refreshed);

    render(<ProviderFreshnessReport />);
    await waitFor(() => {
      expect(screen.getByText("Quota metadata freshness")).toBeTruthy();
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // The boundary is already behind the server-anchored clock, so the
    // very next focus re-checks — no sweep-interval wait, no expired
    // evidence required.
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
    });

    // The refreshed snapshot carries a future boundary and unexpired
    // evidence: no further re-fetch.
    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
  });

  it("re-checks strictly on the 24-hour receipt-age gate even when calendar and expiry are still current", async () => {
    // Isolated regression test for the receipt-age branch
    // (Date.now() - receivedAt >= intervalMs): next_midnight_utc sits a
    // week ahead and all enabled rows are fresh with unexpired evidence,
    // so neither the calendar boundary nor evidence expiry can trigger
    // this re-fetch.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
    const longLivedSnapshot: FreshnessReport = {
      ...fixture,
      checked_at: "2026-12-23T12:00:00Z",
      classified_on: "2026-12-23",
      next_midnight_utc: "2026-12-30T00:00:00Z",
      stale_providers: [],
      providers: fixture.providers.map((provider) => ({
        ...provider,
        state: "fresh",
        routable: true,
        issue: null,
        quota_last_verified: "2026-12-23",
        expires_on: "2027-01-06",
      })),
    };
    vi.mocked(ApiClient.freshness).mockResolvedValue(longLivedSnapshot);

    render(<ProviderFreshnessReport />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // 23h 59m 59s after receipt: still below the 24h sweep interval, so
    // focus must not re-fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(24 * 3_600_000 - 1_000);
    });
    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(1);

    // Exactly 24h after receipt: the receipt-age gate alone triggers a
    // re-check while next_midnight_utc and expires_on remain in the future.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    window.dispatchEvent(new Event("focus"));
    await act(async () => {});
    expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
  });

  it("still re-checks after a backward wall-clock jump using monotonic elapsed time", async () => {
    // CodeRabbit review (discussion_r5083578679): a backward NTP/clock
    // correction after receipt must not make elapsed time appear shorter
    // for either the calendar-boundary or receipt-age check. Also covers
    // receivedAt === 0 as a valid monotonic reading (null is the sentinel).
    const startWall = Date.parse("2026-12-23T20:00:00Z");
    const perfSpy = vi.spyOn(performance, "now").mockReturnValue(0);
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(startWall);
    try {
      const snapshot: FreshnessReport = {
        ...fixture,
        checked_at: "2026-12-23T20:00:00Z",
        classified_on: "2026-12-23",
        next_midnight_utc: "2026-12-24T00:00:00Z",
        stale_providers: [],
        providers: fixture.providers.map((provider) => ({
          ...provider,
          state: "fresh",
          routable: true,
          issue: null,
          quota_last_verified: "2026-12-23",
          expires_on: "2027-01-06",
        })),
      };
      vi.mocked(ApiClient.freshness).mockResolvedValue(snapshot);

      render(<ProviderFreshnessReport />);
      await waitFor(() => {
        expect(ApiClient.freshness).toHaveBeenCalledTimes(1);
      });

      // Rewind the browser wall clock back 6h while monotonic time
      // advances 4h to the server's midnight boundary.
      dateSpy.mockReturnValue(startWall - 6 * 3_600_000);
      perfSpy.mockReturnValue(4 * 3_600_000);
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => {
        expect(ApiClient.freshness).toHaveBeenCalledTimes(2);
      });
    } finally {
      dateSpy.mockRestore();
      perfSpy.mockRestore();
    }
  });
});
