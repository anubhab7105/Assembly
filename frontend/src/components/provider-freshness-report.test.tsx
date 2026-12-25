import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import { ProviderFreshnessReport } from "./provider-freshness-report";
import { ApiClient, type FreshnessReport } from "@/lib/api-client";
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

const dashboardCapabilities = {
  key_validation: true,
  model_discovery: false,
  quota_evidence: "dashboard_manual",
  observable_quota_fields: [],
  manual_confirmation: "Confirm limits in the provider dashboard.",
};

const fixture: FreshnessReport = {
  checked_at: "2026-12-23T12:00:00Z",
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
    // The cadence sentence still renders without the sweep suffix.
    expect(screen.getByText(/Backend catalog sweep runs every 24h\./)).toBeTruthy();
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
      screen.getByText(/1 provider needs quota evidence recorded/),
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
    // checked_at is one minute old — well inside the sweep interval — so
    // an active view must not spam the endpoint with redundant fetches.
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
});
