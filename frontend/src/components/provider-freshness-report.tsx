"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { ApiClient, type FreshnessReport } from "@/lib/api-client"
import { PROVIDER_VERIFICATION_EVENT } from "@/lib/provider-verification-scheduler"

/**
 * Catalog quota-metadata freshness panel (GET /api/providers/freshness).
 *
 * Refresh semantics: re-fetches on mount, whenever the existing verification
 * store emits PROVIDER_VERIFICATION_EVENT, and when the view becomes active
 * again while the displayed snapshot is older than the backend's sweep
 * interval (display-only); it does not run its own verification scheduler.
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
 * True when the displayed snapshot is at least as old as the backend's
 * sweep interval — i.e. the panel could be showing pre-sweep
 * classifications. A missing or malformed checked_at counts as outdated
 * so an active view re-checks once. Used only on window-activity events:
 * no polling loop of our own (issue #39: reuse the backend lifecycle).
 */
function snapshotOutdated(report: FreshnessReport | null): boolean {
  if (!report) return true
  const checked = new Date(report.checked_at)
  if (Number.isNaN(checked.getTime())) return true
  const intervalMs =
    Math.max(1, report.scheduler.refresh_interval_hours) * 3_600_000
  return Date.now() - checked.getTime() >= intervalMs
}

/**
 * Actionable banner summary derived from the providers' states, not
 * assumed: only `stale` rows (evidence exists but has aged out) are told
 * to re-check a dashboard — the backend's own issue text for stale rows
 * says exactly that. `missing` rows never had quota evidence recorded in
 * models.yaml, so their remediation is recording that evidence, not a
 * dashboard visit; invalid or incomplete rows (e.g. an enabled provider
 * with no models) need a models.yaml fix. Each provider's note says
 * exactly what failed.
 */
function bannerSummary(
  staleCount: number,
  missingEvidenceCount: number,
  catalogFixCount: number,
): string {
  const phrase = (count: number, action: string) =>
    `${count} provider${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} ${action}`
  const parts: string[] = []
  if (staleCount > 0) {
    parts.push(phrase(staleCount, "a dashboard re-check"))
  }
  if (missingEvidenceCount > 0) {
    parts.push(phrase(missingEvidenceCount, "quota evidence recorded"))
  }
  if (catalogFixCount > 0) {
    parts.push(phrase(catalogFixCount, "a models.yaml fix"))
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
  // Latest report for the activity listeners — reading state inside a
  // window event handler would close over a stale snapshot.
  const reportRef = useRef<FreshnessReport | null>(null)

  const load = useCallback(async () => {
    const request = ++generation.current
    try {
      const data = await ApiClient.freshness()
      if (request !== generation.current) return
      reportRef.current = data
      setReport(data)
      setFailed(false)
    } catch {
      if (request !== generation.current) return
      // Read-only status panel: a failed fetch degrades to the small
      // unavailable state below (with a manual retry) rather than
      // blocking the keys UI — issue #39 keeps network failures visible.
      reportRef.current = null
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    // Defer the first state write so the effect only starts the external
    // fetch (matches the models page pattern for the set-state-in-effect rule).
    queueMicrotask(() => void load())
    const onVerification = () => void load()
    // Lightweight freshness follow-up (issue #39): when the window becomes
    // active again and the displayed snapshot is older than the backend's
    // sweep interval, re-fetch once. This reuses the backend lifecycle —
    // no timer, no second scheduler; a fresh snapshot is left untouched.
    const onWindowActive = () => {
      if (typeof document === "undefined") return
      if (document.visibilityState !== "visible") return
      if (snapshotOutdated(reportRef.current)) void load()
    }
    window.addEventListener(PROVIDER_VERIFICATION_EVENT, onVerification)
    window.addEventListener("focus", onWindowActive)
    document.addEventListener("visibilitychange", onWindowActive)
    return () => {
      window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onVerification)
      window.removeEventListener("focus", onWindowActive)
      document.removeEventListener("visibilitychange", onWindowActive)
      // Retire the in-flight request on unmount so its late response is
      // ignored (also covers StrictMode remounts, where the remount's
      // fetch owns the panel).
      generation.current += 1
    }
  }, [load])

  if (failed) {
    // Non-blocking unavailable state: the keys UI stays fully usable and
    // the user can retry the read-only report fetch manually.
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 py-3 text-sm text-zinc-500">
          <span>Quota metadata freshness is unavailable right now.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void load()}
          >
            Retry
          </Button>
        </CardContent>
      </Card>
    )
  }
  if (!report) return null

  // The "all current" banner is scoped to enabled providers: a disabled
  // provider's unverified metadata is not actionable and must not turn
  // the whole banner red. Remediation is derived from each provider's
  // state (see bannerSummary) so non-quota failures never get told to
  // re-check a dashboard that cannot fix them.
  const needsAttention = report.providers.filter(
    (provider) => provider.enabled && provider.state !== "fresh",
  )
  const staleEvidence = needsAttention.filter(
    (provider) => provider.state === "stale",
  ).length
  const missingEvidence = needsAttention.filter(
    (provider) => provider.state === "missing",
  ).length
  const catalogFix = needsAttention.length - staleEvidence - missingEvidence
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Quota metadata freshness</CardTitle>
        <CardDescription>
          {needsAttention.length === 0
            ? "All enabled providers' catalog quota metadata is verified and current."
            : bannerSummary(staleEvidence, missingEvidence, catalogFix)}
          {report.scheduler.running
            ? ` Backend catalog sweep runs every ${Math.round(report.scheduler.refresh_interval_hours)}h${lastSweepSuffix(
                report.scheduler.last_sweep_at,
              )}. This panel re-checks when a key verification completes or the view becomes active with an outdated snapshot.`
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
