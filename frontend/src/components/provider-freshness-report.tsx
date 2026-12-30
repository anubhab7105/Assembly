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
import { isDesktopTauriRuntime } from "@/lib/desktop-auth"
import { PROVIDER_VERIFICATION_EVENT } from "@/lib/provider-verification-scheduler"

/**
 * Catalog quota-metadata freshness panel (GET /api/providers/freshness).
 *
 * Refresh semantics: re-fetches on mount, whenever the existing verification
 * store emits PROVIDER_VERIFICATION_EVENT (in the desktop runtime an event
 * that fires mid-flight coalesces into one trailing refresh — the Tauri IPC
 * op cannot be cancelled mid-flight), and when the displayed snapshot is
 * outdated while the view is active — the panel re-checks on window focus and
 * on a lightweight visible-only interval tick, using the backend's own sweep
 * interval plus the server-provided next-midnight boundary (plus per-provider
 * evidence expiry) as the staleness gate. The
 * banner shows the snapshot's checked_at timestamp so a stale "all current"
 * message is never presented as current. This panel never verifies keys and
 * does not run its own scheduler (issue #39: reuse the backend lifecycle).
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
 * True when the backend has *already* classified a fresh provider's
 * evidence as stale: the backend only marks a row stale when
 * `today > expires_on` (src/providers/freshness.py) — a date-only,
 * strictly-greater comparison where the expiry day itself still counts
 * as verified. The comparison date comes from backendToday (the
 * backend's own classification date), never the browser's local
 * calendar, so browser/server timezone skew can neither force endless
 * re-fetches nor keep an expired row displayed as current. Non-fresh
 * rows are excluded on purpose: a stale/missing/incomplete row already
 * displays its issue, and re-fetching cannot change it — including it
 * here would keep the gate true forever and re-fetch on every tick and
 * focus event.
 */
function evidenceExpired(expiresOn: string, backendDay: number): boolean {
  // Date-only, UTC comparison mirroring the backend's
  // `today > expires_on` check — no local clock, no time-of-day.
  // backendDay is the midnight-UTC timestamp of the server's calendar
  // date, so this is a pure date comparison that cannot fire early or
  // late regardless of the server's timezone offset.
  const expiry = Date.parse(`${expiresOn}T00:00:00Z`)
  if (Number.isNaN(expiry)) return false
  return backendDay > expiry
}

/**
 * Midnight-UTC timestamp of the backend's calendar date — the date
 * `date.today()` yields server-side (src/providers/freshness.py).
 * Fallback estimate for older snapshots without the boundary instant
 * (`next_midnight_utc`): the backend's own classification date plus
 * whole elapsed days since checked_at. A missing or malformed value
 * returns null and callers skip the date-based sub-checks.
 */
function backendToday(report: FreshnessReport, checked: number): number | null {
  if (!report.classified_on) return null
  const classified = Date.parse(`${report.classified_on}T00:00:00Z`)
  if (Number.isNaN(classified)) return null
  const elapsedDays = Math.floor((Date.now() - checked) / 86_400_000)
  return classified + elapsedDays * 86_400_000
}

/**
 * True when the displayed snapshot could predate the backend's latest
 * classifications (CodeRabbit review: re-check at the server's calendar
 * boundary, not only after a full elapsed interval): either the
 * snapshot has been on screen for at least one sweep interval — age
 * measured from local receipt time, the clock the user is actually
 * experiencing, not the server's checked_at — or the server-anchored
 * clock has reached the server's first midnight after the snapshot's
 * classification date (`next_midnight_utc`, an absolute UTC instant
 * derived from classified_on itself and resolved with the server's
 * own timezone rules at the target instant, so a DST transition
 * between fetch and boundary is handled by the zone database, never by
 * offset arithmetic on the client — and a response that crossed the
 * server's midnight mid-flight carries an already-passed boundary,
 * which counts as outdated immediately), or a *fresh* enabled
 * provider's quota evidence has
 * already crossed the backend's staleness boundary (the endpoint
 * classifies live on each request, so an expiry inside the sweep
 * interval still warrants a re-check). While the server is still on
 * the snapshot's classification date, the backend's `today >
 * expires_on` rule reduces to a pure date comparison against
 * classified_on — no clock, no offset. A missing or malformed
 * checked_at counts as outdated so an active view re-checks once.
 * Used only while the view is visible: no polling loop of our own
 * (issue #39: reuse the backend lifecycle).
 */
function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

function snapshotOutdated(
  report: FreshnessReport | null,
  receivedAt: number | null,
): boolean {
  if (!report) return true
  if (receivedAt === null) return true
  const checked = new Date(report.checked_at).getTime()
  if (Number.isNaN(checked)) return true
  const intervalMs =
    Math.max(1, report.scheduler.refresh_interval_hours) * 3_600_000
  const elapsedMs = Math.max(0, monotonicNow() - receivedAt)
  if (elapsedMs >= intervalMs) return true
  // Server-anchored clock: checked_at comes from the backend's clock
  // and elapsed time since receipt is measured monotonically, so both
  // constant browser clock skew and backward wall-clock corrections
  // (e.g. NTP adjustments) cannot underestimate elapsed time.
  const serverNow = checked + elapsedMs
  if (report.next_midnight_utc) {
    const nextMidnight = Date.parse(report.next_midnight_utc)
    if (!Number.isNaN(nextMidnight)) {
      // Calendar boundary: the server's first midnight after the
      // classification date — the backend derives it from classified_on
      // itself, so it may already have passed for a response assembled
      // as the server's calendar flipped; reaching it means the
      // server's calendar date has moved past the snapshot's day, so
      // the backend classifies with date.today() and verdicts may have
      // flipped at this exact instant even mid-interval.
      if (serverNow >= nextMidnight) return true
      // Still the server's classification day, so `today` equals
      // classified_on and the expiry check is a pure date comparison —
      // no offset arithmetic that a DST transition could invalidate.
      if (report.classified_on) {
        const classified = Date.parse(`${report.classified_on}T00:00:00Z`)
        if (!Number.isNaN(classified)) {
          return report.providers.some(
            (provider) =>
              provider.enabled &&
              provider.state === "fresh" &&
              typeof provider.expires_on === "string" &&
              evidenceExpired(provider.expires_on, classified),
          )
        }
      }
      return false
    }
  }
  // Fallback for older snapshots without the boundary instant:
  // estimate the server's day from its classification date plus whole
  // elapsed days since checked_at.
  const backendDay = backendToday(report, checked)
  if (backendDay === null) return false
  if (report.classified_on) {
    const classified = Date.parse(`${report.classified_on}T00:00:00Z`)
    if (!Number.isNaN(classified) && backendDay > classified) {
      return true
    }
  }
  // Expiry uses the backend's classification date, never the browser's
  // local calendar (review: timezone consistency with date.today()).
  return report.providers.some(
    (provider) =>
      provider.enabled &&
      provider.state === "fresh" &&
      typeof provider.expires_on === "string" &&
      evidenceExpired(provider.expires_on, backendDay),
  )
}

/**
 * Renders ", snapshot checked <time>" only when the report's checked_at
 * parses to a real date — the same guard as lastSweepSuffix, so a missing
 * or malformed value never surfaces as "Invalid Date" in the UI.
 */
function snapshotSuffix(checkedAt: string | null | undefined): string {
  if (!checkedAt) return ""
  const parsed = new Date(checkedAt)
  if (Number.isNaN(parsed.getTime())) return ""
  return `, snapshot checked ${parsed.toLocaleString()}`
}

/**
 * Upper bound on a single freshness fetch. A response that takes longer
 * is treated as stalled (CodeRabbit review) so the panel degrades to
 * the unavailable/retry state instead of pinning `pending` forever.
 */
const REQUEST_DEADLINE_MS = 20_000

/**
 * Actionable banner summary derived from the providers' states and
 * backend issue texts, not assumed: only `stale` rows (evidence exists
 * but has aged out) are told to re-check a dashboard — the backend's own
 * issue text for stale rows says exactly that. `missing` rows lack a
 * recorded quota source *or* verification date, so their remediation is
 * recording that evidence — the backend classifies either gap as missing
 * (src/providers/freshness.py). `incomplete` rows split by the backend's
 * two distinct issue texts: an enabled provider with no models needs a
 * models.yaml fix, while missing limit values need dashboard confirmation
 * and a reviewed models.yaml update. `invalid` rows need a models.yaml
 * fix. Each provider's own issue note says exactly what failed.
 */
function bannerSummary(
  staleCount: number,
  missingEvidenceCount: number,
  noModelsCount: number,
  limitsReviewCount: number,
  catalogFixCount: number,
): string {
  const phrase = (count: number, action: string) =>
    `${count} provider${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} ${action}`
  const parts: string[] = []
  if (staleCount > 0) {
    parts.push(phrase(staleCount, "a dashboard re-check"))
  }
  if (missingEvidenceCount > 0) {
    parts.push(
      phrase(
        missingEvidenceCount,
        "quota evidence (source or verification date) recorded",
      ),
    )
  }
  if (noModelsCount > 0) {
    parts.push(phrase(noModelsCount, "a models.yaml fix (no models configured)"))
  }
  if (limitsReviewCount > 0) {
    parts.push(
      phrase(
        limitsReviewCount,
        "dashboard confirmation and a reviewed models.yaml update",
      ),
    )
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
 * whenever a key verification completes, plus activity-gated re-checks
 * (window focus and a lightweight visible-only interval tick) for views
 * that stay open past the backend's sweep interval — no second
 * scheduler, no verification loop of its own.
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
  // Monotonic reading when the current snapshot was received (ms), or
  // null before any snapshot has landed. Used for both receipt-age and
  // server-anchored boundary checks so backward wall-clock corrections
  // cannot underestimate elapsed time (CodeRabbit review).
  const receivedAt = useRef<number | null>(null)
  // In-flight request flag for the activity handlers (focus /
  // visibilitychange / tick): while a fetch is pending, activity events
  // must not stack a duplicate request on top of it.
  const pending = useRef(false)
  // Active in-flight request's abort controller: the deadline, a
  // superseding load, and unmount all cancel the underlying fetch so a
  // stalled or superseded read stops occupying browser network resources
  // (CodeRabbit review: the generation guard alone leaves the request
  // alive).
  const activeController = useRef<AbortController | null>(null)
  // A verification event that arrived while a request was in flight in
  // the desktop runtime coalesces into this flag: the Tauri IPC op
  // cannot be cancelled mid-flight (Rust owns the HTTP call), so the
  // event queues exactly one trailing refresh instead of stacking a
  // concurrent backend operation (CodeRabbit review 6514132986).
  const refreshQueued = useRef(false)

  // Named function expression: the deadline and settle handlers schedule
  // the coalesced trailing refresh by calling the function through its own
  // name (bound to the function itself, never the outer const), so the
  // self-recursion stays lint-clean (react-hooks/immutability).
  const load = useCallback(async function load() {
    const request = ++generation.current
    pending.current = true
    // Supersession cancels the previous in-flight fetch: the generation
    // guard already ignores its late response, and now the request itself
    // is released as well.
    activeController.current?.abort()
    const controller = new AbortController()
    activeController.current = controller
    // Stalled-read deadline (CodeRabbit review): a request that never
    // settles (hung connection) would pin `pending` forever and keep
    // the last verdict visible with no path to the retry state. The
    // deadline aborts the fetch — freeing the connection — retires the
    // request, clears the flag, and degrades the panel to the
    // unavailable/retry state; a late response is ignored via the
    // retired generation.
    const deadline = window.setTimeout(() => {
      if (request !== generation.current) return
      controller.abort()
      generation.current += 1
      pending.current = false
      reportRef.current = null
      setFailed(true)
      // A coalesced verification event runs its trailing refresh now
      // that the stalled request has been retired — the panel gets one
      // more chance at fresh data instead of silently dropping the
      // event.
      if (refreshQueued.current) {
        refreshQueued.current = false
        void load()
      }
    }, REQUEST_DEADLINE_MS)
    try {
      const data = await ApiClient.freshness(controller.signal)
      if (request !== generation.current) return
      reportRef.current = data
      receivedAt.current = monotonicNow()
      setReport(data)
      setFailed(false)
    } catch {
      // An aborted fetch lands here with a retired generation and is
      // ignored below — only the newest request owns the panel state.
      if (request !== generation.current) return
      // Read-only status panel: a failed fetch degrades to the small
      // unavailable state below (with a manual retry) rather than
      // blocking the keys UI — issue #39 keeps network failures visible.
      reportRef.current = null
      receivedAt.current = null
      setFailed(true)
    } finally {
      window.clearTimeout(deadline)
      if (activeController.current === controller) {
        activeController.current = null
      }
      // Only the newest request owns the flag; a superseded request's
      // finally must not clear it while the newer fetch is still in
      // flight. A coalesced verification event (desktop) runs its one
      // trailing refresh as soon as the in-flight request settles.
      if (request === generation.current) {
        pending.current = false
        if (refreshQueued.current) {
          refreshQueued.current = false
          void load()
        }
      }
    }
  }, [])

  useEffect(() => {
    // StrictMode remounts run mount → cleanup → mount: the first mount's
    // deferred load must not fire after cleanup retired its generation.
    let mounted = true
    // Defer the first state write so the effect only starts the external
    // fetch (matches the models page pattern for the set-state-in-effect rule).
    queueMicrotask(() => {
      if (mounted) void load()
    })
    const onVerification = () => {
      // In the Tauri runtime an abort cannot cancel the underlying
      // HTTP op, so an event during flight must not stack a concurrent
      // desktop request: it coalesces into one trailing refresh that
      // runs when the in-flight request settles. The browser path
      // keeps the immediate supersede-and-cancel behavior (the abort
      // actually frees the connection there).
      if (isDesktopTauriRuntime() && pending.current) {
        refreshQueued.current = true
        return
      }
      void load()
    }
    // Activity-gated re-check shared by focus, visibilitychange and the
    // tick: never while a fetch is already in flight (duplicate guard),
    // and only when the displayed snapshot is actually outdated.
    const maybeLoad = () => {
      if (pending.current) return
      if (snapshotOutdated(reportRef.current, receivedAt.current)) void load()
    }
    // Lightweight freshness follow-up (issue #39): when the window becomes
    // active again and the displayed snapshot is outdated, re-fetch once.
    // This reuses the backend lifecycle — no second scheduler.
    const onWindowActive = () => {
      if (typeof document === "undefined") return
      if (document.visibilityState !== "visible") return
      maybeLoad()
    }
    // Continuously-open views (review 6505630379): a Keys Manager that
    // stays open past the sweep interval never fires a focus event, so a
    // slow visible-only tick re-checks an outdated snapshot. The gate is
    // snapshotOutdated — a current snapshot is left untouched, and a
    // hidden tab (visibilityState !== "visible") never ticks.
    const VISIBILITY_TICK_MS = 60_000
    const tick = window.setInterval(() => {
      if (typeof document === "undefined") return
      if (document.visibilityState !== "visible") return
      maybeLoad()
    }, VISIBILITY_TICK_MS)
    window.addEventListener(PROVIDER_VERIFICATION_EVENT, onVerification)
    window.addEventListener("focus", onWindowActive)
    document.addEventListener("visibilitychange", onWindowActive)
    return () => {
      mounted = false
      window.clearInterval(tick)
      window.removeEventListener(PROVIDER_VERIFICATION_EVENT, onVerification)
      window.removeEventListener("focus", onWindowActive)
      document.removeEventListener("visibilitychange", onWindowActive)
      // Cancel and retire the in-flight request on unmount: the underlying
      // fetch is released and its late response ignored (also covers
      // StrictMode remounts, where the remount's fetch owns the panel).
      activeController.current?.abort()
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
            onClick={() => {
              if (!pending.current) void load()
            }}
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
  // state *and* backend issue text (see bannerSummary) so non-quota
  // failures never get told to re-check a dashboard that cannot fix
  // them, and the two incomplete sub-cases (no models configured vs.
  // missing limit values) get distinct guidance.
  const needsAttention = report.providers.filter(
    (provider) => provider.enabled && provider.state !== "fresh",
  )
  const staleEvidence = needsAttention.filter(
    (provider) => provider.state === "stale",
  ).length
  const missingEvidence = needsAttention.filter(
    (provider) => provider.state === "missing",
  ).length
  // The backend marks an enabled provider with zero models as
  // incomplete with a "NO MODELS CONFIGURED" issue; incomplete rows with
  // any other issue are missing limit values (src/providers/freshness.py).
  const noModels = needsAttention.filter(
    (provider) =>
      provider.state === "incomplete" &&
      (provider.issue ?? "").startsWith("NO MODELS CONFIGURED"),
  ).length
  const limitsReview = needsAttention.filter(
    (provider) =>
      provider.state === "incomplete" &&
      !(provider.issue ?? "").startsWith("NO MODELS CONFIGURED"),
  ).length
  const catalogFix =
    needsAttention.length - staleEvidence - missingEvidence - noModels - limitsReview
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Quota metadata freshness</CardTitle>
        <CardDescription>
          {needsAttention.length === 0
            ? "All enabled providers' catalog quota metadata is verified and current."
            : bannerSummary(
                staleEvidence,
                missingEvidence,
                noModels,
                limitsReview,
                catalogFix,
              )}
          {report.scheduler.running
            ? ` Backend catalog sweep runs every ${Math.round(report.scheduler.refresh_interval_hours)}h${lastSweepSuffix(
                report.scheduler.last_sweep_at,
              )}${snapshotSuffix(
                report.checked_at,
              )}. This panel re-checks when a key verification completes or the displayed snapshot is outdated while the view is active.`
            : ` Backend catalog sweep is not running.${snapshotSuffix(
                report.checked_at,
              )}`}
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
