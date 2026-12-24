"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ApiClient, type FreshnessReport } from "@/lib/api-client"
import { PROVIDER_VERIFICATION_EVENT } from "@/lib/provider-verification-scheduler"

/**
 * Catalog quota-metadata freshness panel (GET /api/providers/freshness).
 *
 * Refresh semantics: re-fetches on mount and whenever the existing verification
 * store emits PROVIDER_VERIFICATION_EVENT (display-only); it does not follow the
 * backend scheduler's 24-hour cadence.
 */
const STATE_STYLES: Record<string, string> = {
  fresh: "bg-emerald-500/15 text-emerald-400 border-emerald-500/40",
  stale: "bg-amber-500/15 text-amber-400 border-amber-500/40",
  missing: "bg-zinc-500/15 text-zinc-400 border-zinc-500/40",
  invalid: "bg-red-500/15 text-red-400 border-red-500/40",
  incomplete: "bg-amber-500/15 text-amber-400 border-amber-500/40",
  disabled: "bg-zinc-500/15 text-zinc-400 border-zinc-500/40",
}

function stateChipClass(state: string): string {
  return STATE_STYLES[state] ?? STATE_STYLES.missing
}

/**
 * Renders ", last sweep <time>" only when the backend's last_sweep_at
 * parses to a real date — a missing or malformed value must never
 * surface as "last sweep Invalid Date" in the UI.
 */
function lastSweepSuffix(lastSweepAt: string | null | undefined): string {
  if (!lastSweepAt) return ""
  const parsed = new Date(lastSweepAt)
  if (Number.isNaN(parsed.getTime())) return ""
  return `, last sweep ${parsed.toLocaleString()}`
}

/**
 * Actionable banner summary derived from the providers' states, not
 * assumed: a dashboard re-check only clears stale/missing quota
 * metadata, while invalid or incomplete rows (e.g. an enabled provider
 * with no models) need a models.yaml fix — a dashboard visit would not
 * make those routable. Each provider's note says exactly what failed.
 */
function bannerSummary(dashboardCount: number, catalogCount: number): string {
  const phrase = (count: number, action: string) =>
    `${count} provider${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} ${action}`
  const parts: string[] = []
  if (dashboardCount > 0) {
    parts.push(phrase(dashboardCount, "a dashboard re-check"))
  }
  if (catalogCount > 0) {
    parts.push(phrase(catalogCount, "a models.yaml fix"))
  }
  return `${parts.join(" and ")} (limits are not counted until then).`
}

/**
 * Surfaces GET /api/providers/freshness: catalog quota-metadata
 * freshness, evidence sources and actionable failure reasons per
 * provider, plus the backend scheduler's liveness. This panel reports
 * catalog metadata only — keyring/key verification verdicts live in the
 * keys list, not here. Reuses the PR #155 verification event to re-check
 * whenever a key verification completes — no separate polling loop.
 */
export function ProviderFreshnessReport() {
  const [report, setReport] = useState<FreshnessReport | null>(null)
  const [failed, setFailed] = useState(false)
  // Request generation: a superseded in-flight request (e.g. a
  // verification event fired while an earlier fetch was still pending)
  // must never overwrite a newer report or flip the failed state.
  const generation = useRef(0)

  const load = useCallback(async () => {
    const request = ++generation.current
    try {
      const data = await ApiClient.freshness()
      if (request !== generation.current) return
      setReport(data)
      setFailed(false)
    } catch {
      if (request !== generation.current) return
      // Read-only status panel: a failed fetch degrades to nothing rather
      // than blocking the keys UI.
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    // Defer the first state write so the effect only starts the external
    // fetch (matches the models page pattern for the set-state-in-effect rule).
    queueMicrotask(() => void load())
    const onVerification = () => void load()
    window.addEventListener(PROVIDER_VERIFICATION_EVENT, onVerification)
    return () => {
      window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onVerification)
      // Retire the in-flight request on unmount so its late response is
      // ignored (also covers StrictMode remounts, where the remount's
      // fetch owns the panel).
      generation.current += 1
    }
  }, [load])

  if (failed || !report) return null

  // The "all current" banner is scoped to enabled providers: a disabled
  // provider's unverified metadata is not actionable and must not turn
  // the whole banner red. Remediation is derived from each provider's
  // state (see bannerSummary) so non-quota failures never get told to
  // re-check a dashboard that cannot fix them.
  const needsAttention = report.providers.filter(
    (provider) => provider.enabled && provider.state !== "fresh",
  )
  const dashboardRecheck = needsAttention.filter(
    (provider) => provider.state === "stale" || provider.state === "missing",
  ).length
  const catalogFix = needsAttention.length - dashboardRecheck
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Quota metadata freshness</CardTitle>
        <CardDescription>
          {needsAttention.length === 0
            ? "All enabled providers' catalog quota metadata is verified and current."
            : bannerSummary(dashboardRecheck, catalogFix)}
          {report.scheduler.running
            ? ` Backend catalog sweep runs every ${Math.round(report.scheduler.refresh_interval_hours)}h${lastSweepSuffix(
                report.scheduler.last_sweep_at,
              )}. This panel re-checks when a key verification completes.`
            : " Backend catalog sweep is not running."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {report.providers.map((provider) => (
          <div
            key={provider.provider_id}
            className="flex flex-wrap items-center gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm"
          >
            <span className="font-medium">{provider.provider_id}</span>
            <span
              className={`rounded-full border px-2 py-0.5 text-xs ${stateChipClass(provider.state)}`}
            >
              {provider.state}
            </span>
            {!provider.routable && (
              <span className="text-xs text-zinc-500">not routable</span>
            )}
            {provider.issue && (
              <span className="text-xs text-amber-400">{provider.issue}</span>
            )}
            <span className="ml-auto text-xs text-zinc-500">
              {provider.quota_source
                ? `evidence: ${provider.quota_source}${
                    provider.quota_last_verified
                      ? ` (verified ${provider.quota_last_verified}${
                          provider.expires_on ? `, expires ${provider.expires_on}` : ""
                        })`
                      : ""
                  }`
                : "evidence: none (Not recorded)"}
            </span>
            {/* Actionable manual steps render for every evidence type that
                declares one — not just dashboard_manual (e.g. OpenRouter's
                account-api note and Groq's header-evidence note). */}
            {provider.capabilities.manual_confirmation && (
              <span className="w-full text-xs text-zinc-500">
                {provider.capabilities.manual_confirmation}
              </span>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
