"use client"

import React, { Suspense } from "react"
import Link from "next/link"
import { useSearchParams, useRouter } from "next/navigation"
import { useExecution } from "@/hooks/use-execution"
import { ApiClient } from "@/lib/api-client"
import { liveRun } from "@/lib/live-run"
import { FinalAnswer } from "@/components/final-answer"
import { ProcessSidebar } from "@/components/process-sidebar"
import { TrafficDots } from "@/components/cinematic/window-card"
import {
  AlertTriangle,
  WifiOff,
  XCircle,
  ArrowRight,
  Square,
  Search,
} from "lucide-react"

const STAGES = ["Plan", "Solve", "Compare", "Synthesize"]

function formatClock(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—:—"
  const safe = Math.max(0, Math.round(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${m}:${s.toString().padStart(2, "0")}`
}

function ExecutionContent() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const rawId = searchParams?.get("id")
  const id: string | null = rawId || null

  const state = useExecution(id)

  React.useEffect(() => {
    if (!id || !id.startsWith("local-") || !liveRun.isActive(id)) return
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!liveRun.isActive(id)) return
      event.preventDefault()
    }
    window.addEventListener("beforeunload", warnBeforeUnload)
    return () => window.removeEventListener("beforeunload", warnBeforeUnload)
  }, [id, state.status])

  const handleCancel = async () => {
    if (id && confirm("Stop this run? The team will stop and you can start a new investigation.")) {
      if (id.startsWith("local-")) {
        liveRun.stop(id, (runId) => ApiClient.cancelRun(runId))
        return
      }
      try {
        await ApiClient.cancelExecution(id)
      } catch {
        // The execution may already have settled.
      }
      router.push("/chat")
    }
  }

  if (!id) {
    return (
      <div className="cin-page">
        <main id="main-content" tabIndex={-1} className="cin-main">
          <div className="cin-shell cin-page-inner">
            <div className="cin-empty-state cin-window px-6 py-14">
              <span className="cin-kicker">03 — Result</span>
              <h1 className="cin-title">No run selected</h1>
              <p>
                Choose a saved run from History, or start a new investigation to watch the team work
                through the question.
              </p>
              <div className="mt-7 flex flex-wrap justify-center gap-3">
                <Link href="/history" className="cin-btn cin-btn-outline">
                  <Search className="size-4" aria-hidden />
                  Open history
                </Link>
                <Link href="/chat" className="cin-btn cin-btn-primary">
                  Start an investigation
                  <ArrowRight className="size-4" aria-hidden />
                </Link>
              </div>
            </div>
          </div>
        </main>
      </div>
    )
  }

  const terminal = ["completed", "cancelled", "failed", "failed_partial", "interrupted", "unknown"].includes(state.status)
  const active = !terminal
  const failedBanner = ["failed", "failed_partial", "interrupted", "unknown"].includes(state.status)

  const stageIndex = state.finalAnswer
    ? 3
    : state.round > 0 || state.disagreements.length > 0
      ? 2
      : state.team.length > 0
        ? 1
        : 0

  const kicker = state.finalAnswer ? "04 — Answer" : terminal ? "03 — Compare" : "02 — Watch"
  const title = state.finalAnswer
    ? "Your answer"
    : terminal
      ? "Run ended"
      : state.team.length > 0
        ? "Agents are working"
        : "Assembling the team"

  const timerLabel = terminal ? "Elapsed" : "Time left"
  const timerValue = terminal
    ? state.summary?.elapsedSeconds ?? null
    : state.timerSeconds

  const activeAgents = state.team.filter((agent) => agent.state === "working").length
  const ringProgress = Math.max(8, Math.min(96, 14 + stageIndex * 25))
  const allRetrievedSources = state.retrievedSources ?? state.sources

  return (
    <div key={id} className="cin-page cin-exec-page">
      {state.connectionState !== "connected" && (
        <div
          className="cin-run-banner"
          data-tone={
            state.connectionState === "blocked" || state.connectionState === "disconnected"
              ? "danger"
              : "warning"
          }
        >
          <span className="inline-flex items-center gap-2">
            <WifiOff className="size-3.5 animate-pulse" aria-hidden />
            {state.connectionState === "reconnecting"
              ? "Connection lost. Reconnecting…"
              : state.connectionState === "blocked"
                ? "Live updates blocked: untrusted API destination."
                : "Live updates disconnected."}
          </span>
          {state.connectionState === "disconnected" && (
            <button
              type="button"
              onClick={state.retryConnection}
              className="cin-btn cin-btn-outline ml-3 px-2.5 py-1 text-xs"
            >
              Retry
            </button>
          )}
        </div>
      )}
      {state.quotaWarning && (
        <div className="cin-run-banner" data-tone="danger">
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="size-3.5" aria-hidden />
            {state.quotaWarning}
            {state.degradedMode && <span className="cin-chip cin-chip-danger ml-2">Degraded mode</span>}
          </span>
        </div>
      )}
      {state.status === "cancelled" && (
        <div className="cin-run-banner" data-tone="warning">
          <span className="inline-flex items-center gap-2">
            <WifiOff className="size-3.5" aria-hidden />
            This run was cancelled. The browser stopped its live stream and the server cancelled the run on disconnect.
          </span>
        </div>
      )}
      {failedBanner && (
        <div className="cin-run-banner" data-tone="danger" data-testid="run-failed-banner">
          <span className="inline-flex items-center gap-2">
            <XCircle className="size-3.5" aria-hidden />
            {state.status === "failed_partial"
              ? "This run ended with partial failures. Review the event log for details."
              : state.status === "interrupted" || state.status === "unknown"
                ? "This web run was interrupted. Live streams cannot resume after a reload; start a new investigation."
                : "This run failed before producing an answer. Check your provider keys and quota, then start a new run."}
          </span>
        </div>
      )}

      <div className="ag-workspace">
        <main id="main-content" tabIndex={-1} className="cin-main cin-exec-center">
          <div className="cin-exec-center-inner">
            <header className="cin-run-head">
              <div className="min-w-0">
                <span className="cin-kicker">{kicker}</span>
                <h1 className="cin-title">{title}</h1>
                <p className="cin-run-id">Run ID: {id}</p>
                <Link href="/history" className="cin-quiet-link mt-1 !px-0">
                  ← All runs
                </Link>
              </div>
              <div className="cin-run-head-meta">
                <div className="cin-timer">
                  <span>{timerLabel}</span>
                  <b>{timerValue === null ? "Unavailable" : formatClock(timerValue)}</b>
                </div>
                {!terminal && (
                  <button
                    type="button"
                    className="cin-btn cin-btn-sm cin-btn-outline"
                    onClick={() => void handleCancel()}
                  >
                    <Square className="size-3.5" aria-hidden />
                    Stop run
                  </button>
                )}
                <Link href={`/chat?id=${id}`} className="cin-btn cin-btn-sm cin-btn-outline">
                  Open in chat
                </Link>
                <Link href="/chat" className="cin-btn cin-btn-sm cin-btn-primary">
                  Ask another
                  <ArrowRight className="size-3.5" aria-hidden />
                </Link>
              </div>
            </header>

            <div className="cin-stage-rail" aria-label="Run stages">
              {STAGES.map((stage, index) => {
                const stageState =
                  terminal && index <= stageIndex
                    ? "done"
                    : index < stageIndex
                      ? "done"
                      : index === stageIndex
                        ? "active"
                        : "todo"
                return (
                  <div key={stage} className="cin-stage" data-state={stageState}>
                    <span className="cin-stage-track">
                      <i
                        style={{
                          width: stageState === "todo" ? "0%" : stageState === "active" ? "62%" : "100%",
                        }}
                      />
                    </span>
                    <span>
                      {index < stageIndex || (terminal && index <= stageIndex) ? "✓ " : ""}
                      {stage}
                    </span>
                  </div>
                )
              })}
            </div>

            {terminal && state.summary && (
              <div data-testid="run-summary-strip" className="cin-run-summary">
                <span>
                  {state.summary.agentCount === null ? "agents unavailable" : `${state.summary.agentCount} agents`}
                </span>
                {(state.summary.providers?.length ?? 0) > 0 && (
                  <span>providers: {state.summary.providers?.join(", ")}</span>
                )}
                {state.summary.debateRounds !== null ? (
                  <span>{state.summary.debateRounds} debate rounds</span>
                ) : (
                  <span>debate rounds unavailable</span>
                )}
                {state.summary.tokens !== null && <span>{state.summary.tokens.toLocaleString()} tokens</span>}
                {state.summary.elapsedSeconds !== null && (
                  <span>finished in {formatClock(Math.round(state.summary.elapsedSeconds))}</span>
                )}
              </div>
            )}

            {state.question && (
              <section className="cin-question-brief" aria-label="Investigation question and attachments">
                <span className="cin-kicker !mb-0">The question</span>
                <p className="whitespace-pre-wrap break-words">{state.question}</p>
                {state.attachments.length > 0 && (
                  <div
                    className="mt-4 flex flex-wrap gap-2"
                    aria-label="Attached files used in this investigation"
                  >
                    {state.attachments.map((attachment) => (
                      <span key={attachment.filename} className="cin-attachment">
                        <b>{attachment.filename}</b>
                        <span>
                          {attachment.filename.toLowerCase().endsWith(".env.example")
                            ? "ENV.EXAMPLE"
                            : (attachment.filename.split(".").pop() || "TEXT").toUpperCase()}
                        </span>
                        <span>{Math.max(1, Math.ceil(attachment.size_bytes / 1024))} KB</span>
                      </span>
                    ))}
                    <p className="w-full text-[10px] leading-relaxed text-muted-foreground">
                      Only attachment names and sizes are kept in local history; original file contents are
                      not saved.
                    </p>
                  </div>
                )}
              </section>
            )}

            {active && !state.finalAnswer && (
              <section className="cin-window cin-watch-stage mt-5" aria-label="Live team activity">
                <div className="mb-1 flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <span className="cin-kicker !mb-1 !text-[0.68rem]">Live team</span>
                    <p className="m-0 text-sm text-muted-foreground">
                      {activeAgents > 0
                        ? `${activeAgents} agent${activeAgents === 1 ? "" : "s"} reasoning now`
                        : "Waiting for the next agent to report"}
                    </p>
                  </div>
                  <span className="cin-chip cin-chip-brand">
                    <span className="size-1.5 animate-pulse rounded-full bg-brand" aria-hidden />
                    {STAGES[Math.min(stageIndex, STAGES.length - 1)]}
                  </span>
                </div>

                <div className="cin-orbit">
                  <span className="cin-orbit-ring" aria-hidden />
                  <div
                    className="cin-timer-ring"
                    style={{ "--cin-progress": ringProgress } as React.CSSProperties}
                  >
                    <div className="cin-timer-center">
                      <strong>{formatClock(state.timerSeconds)}</strong>
                      <span>{state.timerSeconds === null ? "waiting for timer" : "left"}</span>
                    </div>
                  </div>
                </div>

                <div className="cin-window cin-watch-float">
                  <div className="cin-window-bar">
                    <TrafficDots />
                    <span className="cin-window-title">Researcher</span>
                  </div>
                  <div className="cin-window-body">
                    <p className="m-0 text-sm font-semibold text-foreground">
                      {allRetrievedSources.length === 0
                        ? "Checking primary sources"
                        : `${allRetrievedSources.length} source${allRetrievedSources.length === 1 ? "" : "s"} found`}
                    </p>
                    <div className="cin-progress">
                      <i
                        style={{
                          width: `${allRetrievedSources.length ? Math.min(100, 22 + allRetrievedSources.length * 18) : 14}%`,
                        }}
                      />
                    </div>
                  </div>
                </div>
              </section>
            )}

            {state.finalAnswer && <FinalAnswer state={state} />}

            {terminal && (
              <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
                <Link href="/history" className="cin-btn cin-btn-outline">
                  <Search className="size-4" aria-hidden />
                  All past runs
                </Link>
                <Link href="/chat" className="cin-btn cin-btn-primary">
                  Start another investigation
                  <ArrowRight className="size-4" aria-hidden />
                </Link>
              </div>
            )}
          </div>
        </main>

        <ProcessSidebar
          sessionKey={id}
          activeRunId={id}
          runs={[
            {
              runId: id,
              question: state.question || "Investigation",
              state,
            },
          ]}
        />
      </div>
    </div>
  )
}

export default function ExecutionPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-muted-foreground">Loading…</div>}>
      <ExecutionContent />
    </Suspense>
  )
}
