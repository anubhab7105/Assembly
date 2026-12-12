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
  Users,
  XCircle,
} from "lucide-react"
import type { ExecutionState } from "@/hooks/use-execution"
import { sourceAnchorId } from "@/components/final-answer"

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

  const verifiedSources = state.sources.filter((source) => source.verified).length
  const allRetrievedSources = state.retrievedSources ?? state.sources
  const citedUrls = new Set(state.sources.map((source) => source.url))
  const retrievedOnly = allRetrievedSources.filter((source) => !citedUrls.has(source.url))
  const resolvedDisagreements = state.disagreements.filter((item) => item.resolved).length

  const evidenceValue = state.sources.length
    ? verifiedSources / state.sources.length
    : 0
  const confidenceValue =
    state.confidence === "High"
      ? 1
      : state.confidence === "Moderate"
        ? 0.62
        : state.confidence === "Low"
          ? 0.3
          : state.consensusScore ?? 0
  const contradictionValue = state.disagreements.length
    ? state.disagreements.filter((item) => !item.resolved).length / state.disagreements.length
    : 0
  const newInfoValue = Math.min(1, (state.sources.length || retrievedOnly.length) / 6)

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
              <span className="ag-inline-tag is-brand">{consensusPct}% agree</span>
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
            <span className="ag-meta-pill">
              Evidence{" "}
              <b>
                {evidenceValue >= 0.6
                  ? "Good"
                  : evidenceValue > 0
                    ? "Partial"
                    : retrievedOnly.length > 0
                      ? `${retrievedOnly.length} searched`
                      : "Thin"}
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

          {/* Slim consensus and evidence meters */}
          <div className="ag-meters">
            {[
              { label: "Evidence", value: evidenceValue },
              { label: "Confidence", value: confidenceValue },
              { label: "Contradictions", value: contradictionValue },
              { label: "New info", value: newInfoValue },
            ].map((meter) => (
              <div className="ag-meter-row" key={meter.label}>
                <span>{meter.label}</span>
                <span className="ag-meter-track">
                  <i style={{ width: `${Math.round(meter.value * 100)}%` }} />
                </span>
                <b>{Math.round(meter.value * 100)}%</b>
              </div>
            ))}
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
          <section className="ag-section" aria-label="Verified sources">
            <div className="ag-section-head">
              <span>
                <LinkIcon className="size-3.5" aria-hidden />
                Sources &amp; Research
              </span>
              <small>
                {verifiedSources}/{state.sources.length} cited
                {retrievedOnly.length > 0 ? ` · ${retrievedOnly.length} searched` : ""}
              </small>
            </div>
            {state.sources.length === 0 && retrievedOnly.length === 0 ? (
              <p className="ag-empty-note">
                {active ? "Checking sources…" : "No external sources were retrieved."}
              </p>
            ) : (
              <div className="ag-source-list">
                {state.sources.map((source, sIdx) => (
                  <div
                    key={source.id || `cited-${sIdx}`}
                    id={sourceAnchorId(sIdx + 1, entry.runId)}
                    className="ag-source-row"
                  >
                    {source.verified ? (
                      <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden />
                    ) : (
                      <span className="ag-spin-dot shrink-0" aria-hidden />
                    )}
                    <div className="min-w-0 flex-1">
                      <a
                        href={source.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ag-source-link"
                      >
                        [{sIdx + 1}] {source.title || hostFor(source.url)}
                      </a>
                      <span className="ag-source-url">{source.url}</span>
                    </div>
                  </div>
                ))}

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
                          <a
                            href={source.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ag-source-link"
                          >
                            {source.title || hostFor(source.url)}
                          </a>
                          <span className="ag-source-url">{source.url}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Cross-examinations (only detailed when present or compact empty) */}
          {state.disagreements.length > 0 && (
            <section className="ag-section" aria-label="Cross-examinations">
              <div className="ag-section-head">
                <span>
                  <MessageSquareWarning className="size-3.5" aria-hidden />
                  Cross-examinations
                </span>
                <small>
                  {resolvedDisagreements}/{state.disagreements.length} resolved
                </small>
              </div>
              <div className="ag-source-list">
                {state.disagreements.map((item) => (
                  <div key={item.id} className="ag-source-row">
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
