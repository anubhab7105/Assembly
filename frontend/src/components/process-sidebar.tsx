"use client"

import React, { useEffect, useRef, useState } from "react"
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Globe,
  Link as LinkIcon,
  MessageSquareWarning,
  MessagesSquare,
  Users,
  XCircle,
} from "lucide-react"
import type { ExecutionState } from "@/hooks/use-execution"
import { ExternalLink } from "@/components/external-link"
import { sourceAnchorId } from "@/components/final-answer"
import { summarizeEvidenceState, type ClaimAssessmentData } from "@/lib/events"
import type { ConsensusMetrics, CritiqueActivity } from "@/lib/run-metrics"
import { describeStaleQuota } from "@/lib/stale-quota"

export interface ProcessRunEntry {
  runId: string
  question: string
  state: ExecutionState
  createdAt?: string
}

export interface CitationScrollRequest {
  runId: string
  sourceNumber: number
  nonce: number
}

interface ProcessSidebarProps {
  runs: ProcessRunEntry[]
  activeRunId?: string | null
  sessionKey: string
  citationRequest?: CitationScrollRequest | null
}

const MIN_SIDEBAR_WIDTH = 280
const MAX_SIDEBAR_WIDTH = 620
const DEFAULT_SIDEBAR_WIDTH = 384
const COLLAPSE_DRAG_THRESHOLD = 210
const TERMINAL_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed",
  "failed_partial",
  "interrupted",
  "unknown",
])

function formatClock(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—:—"
  const safe = Math.max(0, Math.round(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${m}:${s.toString().padStart(2, "0")}`
}

function hostFor(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

function asPercent(value: number): string {
  return `${Math.round(value * 100)}%`
}

function describeScore(metrics: ConsensusMetrics | null, active: boolean): string {
  if (!metrics?.score_basis) {
    return active ? "Pending" : "How this score was calculated was not recorded."
  }
  if (metrics.score_basis === "no_sources") {
    return "Blend of confidence, agreement and absence of contradictions. Evidence is left out because this run neither needed nor used outside sources."
  }
  const weights = metrics.weights
  if (!weights) {
    return "Weighted mix of agreement, confidence, evidence quality, absence of contradictions and stability."
  }
  return `Weighted mix: agreement ${asPercent(weights.agreement)}, confidence ${asPercent(weights.confidence)}, evidence quality ${asPercent(weights.evidence)}, absence of contradictions ${asPercent(weights.contradiction)}, stability ${asPercent(weights.stability)}.`
}

function describeCritiques(item: CritiqueActivity, active: boolean): string {
  const parts = [
    `${item.attempted} attempted`,
    `${item.completed} completed`,
    `${item.failed} failed`,
  ]
  const open = item.attempted - item.completed - item.failed
  if (open > 0) parts.push(active ? `${open} in progress` : `${open} without a recorded outcome`)
  if (item.independent_reruns > 0) parts.push(`${item.independent_reruns} re-ran alone (not a critique)`)
  return parts.join(" · ")
}

function ProcessRunBlock({
  entry,
  index,
  total,
  expanded,
  onToggleExpanded,
}: {
  entry: ProcessRunEntry
  index: number
  total: number
  expanded: boolean
  onToggleExpanded: () => void
}) {
  const { state, question } = entry
  const terminal = TERMINAL_STATUSES.has(state.status)
  const active = !terminal
  const failed = ["failed", "failed_partial", "interrupted", "unknown"].includes(state.status)
  const stopped = failed || state.status === "cancelled"

  const [traceOpen, setTraceOpen] = useState(active)
  const [prevActive, setPrevActive] = useState(active)
  if (active && !prevActive) {
    setPrevActive(true)
    setTraceOpen(true)
  } else if (!active && prevActive) {
    setPrevActive(false)
  }

  const allRetrievedSources = state.retrievedSources ?? state.sources
  const citedUrls = new Set(state.sources.map((source) => source.url))
  const retrievedOnly = allRetrievedSources.filter((source) => !citedUrls.has(source.url))
  const resolvedDisagreements = state.disagreements.filter((item) => item.resolved).length
  const evidenceSummary = summarizeEvidenceState(
    state.summary?.verification,
    state.claimAssessments,
    state.sources.length,
  )
  const assessmentsByCitation = new Map<number, ClaimAssessmentData[]>()
  for (const item of state.claimAssessments ?? []) {
    if (typeof item.citation_number === "number" && item.citation_number >= 1) {
      const existing = assessmentsByCitation.get(item.citation_number) ?? []
      existing.push(item)
      assessmentsByCitation.set(item.citation_number, existing)
    }
  }

  // Backend values only. Anything missing stays null rather than being estimated.
  const metrics = state.consensusMetrics ?? null
  const factors = metrics?.factors ?? null
  const missingLabel = active ? "Pending" : "Not recorded"
  const meters = [
    {
      label: "Confidence",
      value: factors?.calibrated_confidence ?? null,
      definition:
        "Average calibrated confidence of the agents with a valid answer. The High, Moderate or Low label is separate: it is based mainly on the overall score.",
    },
    {
      label: "Evidence quality",
      value: factors?.evidence_quality ?? null,
      definition:
        "Average evidence score of the agents' answers, based on how many claims and sources each one gave. It does not show that the sources were checked or support the claims.",
    },
    {
      label: "Contradictions",
      value: factors?.contradiction_ratio ?? null,
      definition:
        "Share of model-family pairs, counted in both directions, where one family disagrees with the other. This is not the share of unresolved disagreements.",
    },
    {
      label: "New info",
      value: metrics?.new_info_rate ?? null,
      definition:
        "Share of agents whose position is new or changed since the previous evaluation. The first evaluation is always 100%. This is not a count of sources.",
    },
  ]
  const critiqueActivity = state.critiqueActivity ?? null
  const critiquesAttempted = critiqueActivity?.reduce((sum, item) => sum + item.attempted, 0) ?? 0
  const critiquesCompleted = critiqueActivity?.reduce((sum, item) => sum + item.completed, 0) ?? 0

  const consensusPct = state.consensusScore !== null ? Math.round(state.consensusScore * 100) : null
  const elapsedLabel =
    state.summary?.elapsedSeconds !== null && state.summary?.elapsedSeconds !== undefined
      ? formatClock(state.summary.elapsedSeconds)
      : state.timerSeconds !== null
        ? `${formatClock(state.timerSeconds)} left`
        : null

  const headline = active
    ? `Working${state.team.length ? ` · ${state.team.length} agents` : ""}`
    : failed
      ? `Ended (${state.status.replace("_", " ")})`
      : state.status === "cancelled"
        ? "Cancelled"
        : elapsedLabel
          ? `Worked for ${elapsedLabel}`
          : "Completed"

  return (
    <article
      className={`ag-run-block ${expanded ? "is-expanded" : "is-collapsed"} ${active ? "is-active" : ""}`}
      data-run-id={entry.runId}
    >
      <button
        type="button"
        className="ag-run-header"
        onClick={onToggleExpanded}
        aria-expanded={expanded}
      >
        <div className="ag-run-header-top">
          <span className="ag-run-status-label">
            {active ? (
              <span className="ag-pulse-dot" aria-hidden />
            ) : failed || state.status === "cancelled" ? (
              <XCircle className="size-3.5 text-danger" aria-hidden />
            ) : (
              <CheckCircle2 className="size-3.5 text-success" aria-hidden />
            )}
            <span>{headline}</span>
            {consensusPct !== null && (
              <span className="ag-inline-tag is-brand">{consensusPct}% consensus</span>
            )}
          </span>
          <span className="ag-run-chevron" aria-hidden>
            {total > 1 && <span className="ag-turn-index">Q{index + 1}</span>}
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </span>
        </div>
        <p className="ag-run-question" title={question}>
          {question}
        </p>
      </button>

      {expanded && (
        <div className="ag-run-body">
          {/* Highlighted top metrics & quick tags */}
          <div className="ag-highlight-strip">
            {state.confidence && (
              <span className="ag-meta-pill">
                Confidence <b>{state.confidence}</b>
              </span>
            )}
            <span
              className="ag-meta-pill"
              data-testid="source-verification-pill"
              title={evidenceSummary.detail}
            >
              Source verification{" "}
              <b
                className={
                  evidenceSummary.tone === "contradicted"
                    ? "text-danger"
                    : evidenceSummary.tone === "supported"
                      ? "text-success"
                      : evidenceSummary.tone === "insufficient"
                        ? "text-warning"
                        : undefined
                }
              >
                {evidenceSummary.shortLabel}
              </b>
            </span>
            {state.summary?.tokens !== null && state.summary?.tokens !== undefined && (
              <span className="ag-meta-pill">
                <b>{state.summary.tokens.toLocaleString()}</b> tok
              </span>
            )}
            {(state.summary?.providers?.length ?? 0) > 0 && (
              <span className="ag-meta-pill">
                <b>{state.summary?.providers?.join(", ")}</b>
              </span>
            )}
          </div>

          {(state.staleQuota?.length ?? 0) > 0 && (
            <p className="ag-empty-note" data-testid="stale-quota-note">
              <AlertTriangle className="mr-1 inline size-3.5 align-text-bottom text-warning" aria-hidden />
              Outdated quota limits: {describeStaleQuota(state.staleQuota ?? [])}. Capacity was estimated from them.
            </p>
          )}

          {/* Backend consensus factors */}
          <div className="ag-meters">
            {meters.map((meter) => (
              <div className="ag-meter-row" key={meter.label}>
                <span>{meter.label}</span>
                <span className="ag-meter-track">
                  {meter.value !== null && <i style={{ width: asPercent(meter.value) }} />}
                </span>
                <b>{meter.value === null ? missingLabel : asPercent(meter.value)}</b>
              </div>
            ))}
            <details className="ag-metric-help">
              <summary>What these numbers mean</summary>
              <dl>
                <dt>Consensus score</dt>
                <dd>{describeScore(metrics, active)}</dd>
                {meters.map((meter) => (
                  <React.Fragment key={meter.label}>
                    <dt>{meter.label}</dt>
                    <dd>{meter.definition}</dd>
                  </React.Fragment>
                ))}
              </dl>
            </details>
          </div>

          {/* Team roles & model families */}
          <section className="ag-section" aria-label="Research team">
            <div className="ag-section-head">
              <span>
                <Users className="size-3.5" aria-hidden />
                Agents
              </span>
              <small>
                {(state.summary?.agentCount ?? state.team.length).toString().padStart(2, "0")} roles
              </small>
            </div>
            {state.team.length > 0 ? (
              <div className="ag-agent-list">
                {state.team.map((agent) => {
                  const isTerminalIdle =
                    terminal && (agent.state === "idle" || agent.state === "working")
                  const displayState = isTerminalIdle
                    ? (stopped ? "failed-replaced" : "done")
                    : agent.state
                  const displayActivity = isTerminalIdle
                    ? (stopped ? "Stopped" : "Completed")
                    : agent.activity
                  return (
                    <div key={agent.id} className="ag-agent-row" title={displayActivity}>
                      <span className="ag-agent-role">
                        {displayState === "done" && (
                          <CheckCircle2 className="size-3 text-success shrink-0" aria-hidden />
                        )}
                        {displayState === "failed-replaced" && (
                          <XCircle className="size-3 text-danger shrink-0" aria-hidden />
                        )}
                        {displayState === "working" && (
                          <span className="ag-pulse-dot shrink-0" aria-hidden />
                        )}
                        {displayState === "idle" && (
                          <span className="ag-idle-dot shrink-0" aria-hidden />
                        )}
                        <b>{agent.role}</b>
                        {agent.model_family && <code>{agent.model_family}</code>}
                      </span>
                      <span className="ag-agent-activity">{displayActivity}</span>
                    </div>
                  )
                })}
              </div>
            ) : (
              <p className="ag-empty-note">
                {terminal
                  ? (state.summary?.agentCount ?? 0) > 0
                    ? `${state.summary?.agentCount} agents served this run.`
                    : state.status === "cancelled"
                      ? "Stopped before team formation."
                      : "No agents were formed for this run."
                  : "Forming team…"}
              </p>
            )}
          </section>

          {/* Sources & Research (cited + retrieved) */}
          <section className="ag-section" aria-label="Sources and research">
            <div className="ag-section-head">
              <span>
                <LinkIcon className="size-3.5" aria-hidden />
                Sources &amp; Research
              </span>
              <small>
                {state.sources.length} {state.status === "completed" ? "cited" : "found"}
                {retrievedOnly.length > 0 ? ` · ${retrievedOnly.length} searched` : ""}
              </small>
            </div>
            {state.sources.length > 0 && evidenceSummary.tone !== "none" && (
              <p className="ag-empty-note" data-testid="source-verification-detail">
                {evidenceSummary.detail}
              </p>
            )}
            {state.sources.length === 0 && retrievedOnly.length === 0 ? (
              <p className="ag-empty-note">
                {active ? "Checking sources…" : "No external sources were retrieved."}
              </p>
            ) : (
              <div className="ag-source-list">
                {state.sources.map((source, sIdx) => {
                  const sourceAssessments = assessmentsByCitation.get(sIdx + 1) ?? []
                  const contradictedItems = sourceAssessments.filter((a) => a.status === "contradicted")
                  const supportedItems = sourceAssessments.filter((a) => a.status === "supported")
                  const insufficientItems = sourceAssessments.filter(
                    (a) => a.status === "insufficient_evidence",
                  )
                  const hasCorroborated = supportedItems.some((a) => a.corroborated)
                  const pickWithReason = (items: ClaimAssessmentData[]): ClaimAssessmentData | undefined =>
                    items.find((a) => Boolean(a.reason)) ?? items[0]
                  const statusBadge =
                    contradictedItems.length > 0
                      ? { label: "Contradicted", className: "text-danger" }
                      : supportedItems.length > 0
                        ? {
                            label: hasCorroborated ? "Supported · Corroborated" : "Supported",
                            className: "text-success",
                          }
                        : insufficientItems.length > 0
                          ? { label: "Insufficient evidence", className: "text-warning" }
                          : sourceAssessments.length > 0
                            ? { label: "Not assessed", className: "text-muted-foreground" }
                            : null
                  const primaryAssessment =
                    contradictedItems.length > 0
                      ? pickWithReason(contradictedItems)
                      : supportedItems.length > 0
                        ? (hasCorroborated
                            ? pickWithReason(supportedItems.filter((a) => a.corroborated))
                            : undefined) ?? pickWithReason(supportedItems)
                        : insufficientItems.length > 0
                          ? pickWithReason(insufficientItems)
                          : pickWithReason(sourceAssessments)
                  const primaryReason = primaryAssessment?.reason ?? ""
                  return (
                    <div
                      key={source.id || `cited-${sIdx}`}
                      id={sourceAnchorId(sIdx + 1, entry.runId)}
                      className="ag-source-row"
                    >
                      <LinkIcon className="size-3.5 shrink-0" aria-hidden />
                      <div className="min-w-0 flex-1">
                        <ExternalLink
                          href={source.url}
                          className="ag-source-link"
                        >
                          [{sIdx + 1}] {source.title || hostFor(source.url)}
                        </ExternalLink>
                        <span className="ag-source-url">{source.url}</span>
                        {statusBadge && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span className={`font-semibold ${statusBadge.className}`}>
                              {statusBadge.label}
                            </span>
                            {primaryReason && (
                              <span className="text-muted-foreground">— {primaryReason}</span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}

                {retrievedOnly.length > 0 && (
                  <div className="ag-retrieved-group">
                    <div className="ag-retrieved-title">
                      <Globe className="size-3" aria-hidden />
                      Retrieved in research ({retrievedOnly.length})
                    </div>
                    {retrievedOnly.map((source, rIdx) => (
                      <div key={source.id || `retrieved-${rIdx}`} className="ag-source-row">
                        <Globe className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                        <div className="min-w-0 flex-1">
                          <ExternalLink
                            href={source.url}
                            className="ag-source-link"
                          >
                            {source.title || hostFor(source.url)}
                          </ExternalLink>
                          <span className="ag-source-url">{source.url}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Agent-to-agent critique calls, from backend telemetry only */}
          {(critiqueActivity !== null || !active) && (
            <section className="ag-section" aria-label="Critiques">
              <div className="ag-section-head">
                <span>
                  <MessagesSquare className="size-3.5" aria-hidden />
                  Critiques
                </span>
                {critiquesAttempted > 0 && (
                  <small>
                    {critiquesCompleted}/{critiquesAttempted} completed
                  </small>
                )}
              </div>
              {critiqueActivity === null ? (
                <p className="ag-empty-note">Not recorded for this run.</p>
              ) : critiqueActivity.length === 0 ? (
                <p className="ag-empty-note">No critique round ran.</p>
              ) : (
                critiqueActivity.map((item) => (
                  <p className="ag-empty-note" key={`${item.round}-${item.kind}`}>
                    <b>
                      Round {item.round}
                      {item.kind === "adversarial" ? " (adversarial)" : ""}:
                    </b>{" "}
                    {describeCritiques(item, active)}
                  </p>
                ))
              )}
            </section>
          )}

          {/* Disagreement records; these do not count critiques */}
          {state.disagreements.length > 0 && (
            <section className="ag-section" aria-label="Disagreements">
              <div className="ag-section-head">
                <span>
                  <MessageSquareWarning className="size-3.5" aria-hidden />
                  Disagreements
                </span>
                <small>
                  {resolvedDisagreements}/{state.disagreements.length} resolved
                </small>
              </div>
              <div className="ag-source-list">
                {state.disagreements.map((item, index) => (
                  <div key={`${item.id}-${index}`} className="ag-source-row">
                    {item.resolved ? (
                      <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden />
                    ) : (
                      <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="m-0 text-xs leading-snug text-foreground">{item.issue}</p>
                      <span className="ag-source-url">Raised by {item.agent_id}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Collapsible Process Trace */}
          <section className="ag-section" aria-label="Event log">
            <button
              type="button"
              className="ag-trace-toggle"
              onClick={() => setTraceOpen((prev) => !prev)}
              aria-expanded={traceOpen}
            >
              <span className="inline-flex items-center gap-1.5">
                <Activity className="size-3.5" aria-hidden />
                Process trace ({state.feed.length})
              </span>
              {traceOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            </button>
            {traceOpen && (
              <div className="ag-trace-list">
                {state.feed.length === 0 ? (
                  <p className="ag-empty-note">Awaiting events…</p>
                ) : (
                  [...state.feed].reverse().map((log) => (
                    <div key={log.id} className="ag-trace-row" data-type={log.type}>
                      <time>{new Date(log.timestamp).toLocaleTimeString([], { hour12: false })}</time>
                      <span>{log.message}</span>
                    </div>
                  ))
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </article>
  )
}

export function ProcessSidebar({
  runs,
  activeRunId,
  sessionKey,
  citationRequest = null,
}: ProcessSidebarProps) {
  const [width, setWidth] = useState(DEFAULT_SIDEBAR_WIDTH)
  const [collapsed, setCollapsed] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({})
  const [prevSessionKey, setPrevSessionKey] = useState(sessionKey)
  const [prevCitationNonce, setPrevCitationNonce] = useState<number | null>(
    citationRequest?.nonce ?? null,
  )
  const dragStartRef = useRef<{ x: number; width: number } | null>(null)
  const didDragRef = useRef(false)

  if (sessionKey !== prevSessionKey) {
    setPrevSessionKey(sessionKey)
    setCollapsed(false)
    setExpandedMap({})
  }
  if (citationRequest && citationRequest.nonce !== prevCitationNonce) {
    setPrevCitationNonce(citationRequest.nonce)
    if (collapsed) setCollapsed(false)
    setExpandedMap((prev) => ({ ...prev, [citationRequest.runId]: true }))
  }

  useEffect(() => {
    if (!citationRequest || collapsed) return
    const targetId = sourceAnchorId(citationRequest.sourceNumber, citationRequest.runId)
    const raf = requestAnimationFrame(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "nearest" })
    })
    return () => cancelAnimationFrame(raf)
  }, [citationRequest, collapsed])

  useEffect(() => {
    if (!resizing) return
    const handleMove = (event: PointerEvent) => {
      if (!dragStartRef.current) return
      const delta = dragStartRef.current.x - event.clientX
      if (Math.abs(delta) > 3) didDragRef.current = true
      const candidate = dragStartRef.current.width + delta
      if (candidate < COLLAPSE_DRAG_THRESHOLD) {
        setCollapsed(true)
        return
      }
      setCollapsed(false)
      setWidth(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, candidate)))
    }
    const handleUp = () => {
      setResizing(false)
      dragStartRef.current = null
    }
    window.addEventListener("pointermove", handleMove)
    window.addEventListener("pointerup", handleUp)
    return () => {
      window.removeEventListener("pointermove", handleMove)
      window.removeEventListener("pointerup", handleUp)
    }
  }, [resizing])

  const beginResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    didDragRef.current = false
    dragStartRef.current = { x: event.clientX, width: collapsed ? MIN_SIDEBAR_WIDTH : width }
    setResizing(true)
  }

  const handleToggleGrip = () => {
    if (didDragRef.current) {
      didDragRef.current = false
      return
    }
    setCollapsed((prev) => !prev)
  }

  const runningCount = runs.filter((entry) => !TERMINAL_STATUSES.has(entry.state.status)).length

  return (
    <>
      {collapsed ? (
        <div className="ag-sidebar-collapsed-rail" data-testid="details-collapsed-rail">
          <button
            type="button"
            className="ag-collapse-rail-btn"
            onClick={() => setCollapsed(false)}
            aria-label="Expand process sidebar"
            data-testid="toggle-details-sidebar"
            title="Drag or click to expand process panel"
          >
            <ChevronLeft className="size-4" aria-hidden />
            <span>Process ({runs.length})</span>
          </button>
        </div>
      ) : (
        <aside
          id={`details-sidebar-${sessionKey}`}
          className={`ag-right-sidebar ${resizing ? "is-resizing" : ""}`}
          style={{ "--ag-sidebar-width": `${width}px` } as React.CSSProperties}
          aria-label="Process and research timeline"
          data-testid="execution-details-sidebar"
        >
          {/* Draggable resize + collapse separator */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize or collapse process sidebar"
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={MAX_SIDEBAR_WIDTH}
            aria-valuenow={width}
            tabIndex={0}
            className="ag-resize-handle"
            onPointerDown={beginResize}
            onDoubleClick={() => setCollapsed((prev) => !prev)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") setWidth((w) => Math.min(MAX_SIDEBAR_WIDTH, w + 24))
              if (e.key === "ArrowRight") setWidth((w) => Math.max(MIN_SIDEBAR_WIDTH, w - 24))
              if (e.key === "Enter" || e.key === " ") setCollapsed(true)
            }}
          >
            <button
              type="button"
              className="ag-resize-grip"
              onClick={handleToggleGrip}
              aria-label="Collapse process sidebar"
              data-testid="toggle-details-sidebar"
              title="Drag edge to resize · Click to collapse"
            >
              <ChevronLeft className="size-3" aria-hidden />
              <ChevronRight className="size-3" aria-hidden />
            </button>
          </div>

          <div className="ag-sidebar-header">
            <div className="ag-sidebar-title">
              <span className="ag-sidebar-kicker">Process &amp; Research</span>
              <span className="ag-sidebar-meta">
                {runningCount > 0 ? `${runningCount} active` : `${runs.length} ${runs.length === 1 ? "run" : "runs"}`}
              </span>
            </div>
          </div>

          <div className="ag-sidebar-scroll">
            {runs.map((entry, idx) => {
              const isActive = !TERMINAL_STATUSES.has(entry.state.status)
              const defaultExpanded = isActive || (activeRunId ? entry.runId === activeRunId : idx === runs.length - 1)
              const isExpanded = expandedMap[entry.runId] ?? defaultExpanded
              return (
                <ProcessRunBlock
                  key={entry.runId}
                  entry={entry}
                  index={idx}
                  total={runs.length}
                  expanded={isExpanded}
                  onToggleExpanded={() =>
                    setExpandedMap((prev) => ({
                      ...prev,
                      [entry.runId]: !(prev[entry.runId] ?? defaultExpanded),
                    }))
                  }
                />
              )
            })}
          </div>
        </aside>
      )}
    </>
  )
}
