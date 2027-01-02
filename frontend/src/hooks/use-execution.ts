import { useState, useEffect, useRef, useCallback, useMemo, type SetStateAction } from "react"
import {
  acquireExecutionWsTicket,
  isDesktopTauriRuntime,
} from "@/lib/desktop-auth"
import { env } from "@/lib/env"
import { buildValidatedWebSocketUrl } from "@/lib/websocket-url"
import { storage, type HistoryRecord } from "@/lib/storage"
import { liveRun, type LiveRunSnapshot } from "@/lib/live-run"
import {
  citationMetadata,
  normalizeAgentState,
  normalizeClaimAssessments,
  normalizeConfidenceLabel,
  normalizeDisagreement,
  normalizeTeamMembers,
  normalizeVerificationSummary,
  openDisagreement,
  resolveDisagreements,
  type ProgressEvent,
  type DisagreementData,
  type SourceData,
  type ConsensusData,
  type TimerData,
  type ExecutionCompletedData,
  type ExecutionFailedPartialData,
  type AgentStatusData,
  type QuotaWarningData,
  type RoundData,
  type ActivityFeedEntry,
  type ClaimAssessmentData,
  type VerificationSummaryData,
} from "@/lib/events"
import {
  consensusMetricsFromEvent,
  normalizeConsensusMetrics,
  normalizeCritiqueActivityList,
  upsertCritiqueActivity,
  type ConsensusMetrics,
  type CritiqueActivity,
} from "@/lib/run-metrics"
import { normalizeStaleQuota, type StaleQuotaUse } from "@/lib/stale-quota"

export interface AgentInfo {
  id: string
  role: string
  model_family: string
  state: "idle" | "working" | "done" | "failed-replaced"
  activity: string
}

export interface ExecutionState {
  status: string
  connectionState: "connected" | "reconnecting" | "disconnected" | "blocked"
  team: AgentInfo[]
  consensusScore: number | null
  consensusHistory: number[]
  /** Backend consensus values from the latest evaluation; null when not recorded. */
  consensusMetrics?: ConsensusMetrics | null
  /** Critique calls per round; `[]` means none ran, null means not recorded. */
  critiqueActivity?: CritiqueActivity[] | null
  disagreements: DisagreementData[]
  sources: SourceData[]
  retrievedSources?: SourceData[]
  claimAssessments?: ClaimAssessmentData[]
  timerSeconds: number | null
  finalAnswer: string | null
  confidence: "High" | "Moderate" | "Low" | null
  uncertaintyNote: string | null
  question: string | null
  attachments: Array<{ filename: string; media_type: string; size_bytes: number }>
  round: number
  degradedMode: boolean
  missingRoles?: string[]
  warnings?: string[]
  /** Providers this run uses with outdated quota limits, after the user accepted them. */
  staleQuota?: StaleQuotaUse[]
  quotaWarning: string | null
  feed: ActivityFeedEntry[]
  // Frozen post-run summary (from device history for local runs).
  summary: {
    agentCount: number | null
    providers: string[] | null
    debateRounds: number | null
    tokens: number | null
    elapsedSeconds: number | null
    modelFamilies: string[] | null
    familyCount: number | null
    resolvedDisagreementCount: number | null
    verification: VerificationSummaryData | null
  } | null
}

function withElapsedSummary(state: ExecutionState, elapsedSeconds: number): ExecutionState["summary"] {
  return {
    agentCount: state.summary?.agentCount ?? (state.team.length || null),
    providers: state.summary?.providers ?? null,
    debateRounds: state.summary?.debateRounds ?? (state.round || null),
    tokens: state.summary?.tokens ?? null,
    elapsedSeconds,
    modelFamilies: state.summary?.modelFamilies ?? null,
    familyCount: state.summary?.familyCount ?? null,
    resolvedDisagreementCount: state.summary?.resolvedDisagreementCount ?? null,
    verification: state.summary?.verification ?? null,
  }
}

const WS_RECONNECT_MAX_ATTEMPTS = 5
const WS_RECONNECT_DELAY_MS = 2000

export const initialState: ExecutionState = {
  status: "idle",
  connectionState: "connected",
  team: [],
  consensusScore: null,
  consensusHistory: [],
  consensusMetrics: null,
  critiqueActivity: null,
  disagreements: [],
  sources: [],
  retrievedSources: [],
  claimAssessments: [],
  timerSeconds: null,
  finalAnswer: null,
  confidence: null,
  uncertaintyNote: null,
  question: null,
  attachments: [],
  round: 0,
  degradedMode: false,
  missingRoles: [],
  warnings: [],
  quotaWarning: null,
  feed: [],
  summary: null,
}

export function executionStateFromHistory(
  h: HistoryRecord,
  fallbackFeed: ActivityFeedEntry[] = [],
  wasActive = false,
): ExecutionState {
  const feed = Array.isArray(h.feed) && h.feed.length > 0 ? h.feed : fallbackFeed
  return {
    ...initialState,
    status: wasActive ? "interrupted" : h.status,
    feed: wasActive
      ? [{
          id: "reload-unavailable",
          timestamp: new Date().toISOString(),
          message: "This web run was interrupted by a page reload. Stateless streams cannot resume.",
          type: "warning" as const,
        }]
      : feed.filter((entry) => !(entry.type === "success" && entry.message.startsWith("Verified source: "))),
    team: Array.isArray(h.team) ? h.team : [],
    finalAnswer: h.answer || null,
    question: h.question,
    attachments: Array.isArray(h.attachments) ? h.attachments : [],
    consensusScore: h.consensus ?? null,
    consensusMetrics: normalizeConsensusMetrics(h.consensusMetrics),
    critiqueActivity: normalizeCritiqueActivityList(h.critiqueActivity),
    confidence: normalizeConfidenceLabel(h.confidence),
    disagreements: Array.isArray(h.disagreements) ? h.disagreements : [],
    sources: Array.isArray(h.sources) ? h.sources.map(citationMetadata) : [],
    retrievedSources: Array.isArray(h.retrievedSources)
      ? h.retrievedSources.map(citationMetadata)
      : Array.isArray(h.sources)
        ? h.sources.map(citationMetadata)
        : [],
    claimAssessments: normalizeClaimAssessments(h.claimAssessments) ?? [],
    degradedMode: h.degraded === true,
    missingRoles: Array.isArray(h.missingRoles) ? h.missingRoles : [],
    warnings: Array.isArray(h.warnings) ? h.warnings : [],
    staleQuota: normalizeStaleQuota(h.staleQuota),
    summary: {
      agentCount: h.verification?.agents ?? h.agentCount ?? null,
      providers: h.providers ?? null,
      debateRounds: h.verification?.rounds ?? h.debateRounds ?? null,
      tokens: h.tokens ?? null,
      elapsedSeconds: h.elapsedSeconds ?? null,
      modelFamilies: h.modelFamilies ?? null,
      familyCount: h.verification?.families ?? h.modelFamilies?.length ?? null,
      resolvedDisagreementCount:
        h.verification?.disagreements_resolved ??
        (h.disagreements
          ? h.disagreements.filter((disagreement) => disagreement.resolved).length
          : null),
      verification: h.verification ?? null,
    },
  }
}

export function applyProgressEvent(
  prev: ExecutionState,
  event: ProgressEvent,
  startedAt: number | null = null,
): ExecutionState {
  const next = { ...prev }
  if (event.state) next.status = event.state

  let feedSeq = 0
  const pushFeed = (msg: string, type: ActivityFeedEntry["type"] = "info") => {
    const id = feedSeq === 0 ? `${event.seq}` : `${event.seq}-${feedSeq}`
    feedSeq += 1
    next.feed = [{ id, timestamp: event.timestamp, message: msg, type }, ...next.feed].slice(0, 50)
  }

  switch (event.event_type) {
    case "run.started":
      next.status = "running"
      next.staleQuota = normalizeStaleQuota((event as ProgressEvent & { stale_quota?: unknown }).stale_quota)
      pushFeed("Investigation started. Planning the work.", "success")
      break
    case "plan.ready":
      next.status = "planning"
      pushFeed("Investigation plan ready. Assembling the team.", "info")
      break
    case "synthesis.started":
      next.status = "synthesizing"
      pushFeed("Synthesis started. Combining the team's findings.", "info")
      break
    case "round.finished":
      pushFeed("Debate round finished.", "info")
      break
    case "execution.started":
      if (!event.state) next.status = "created"
      break
    case "team.ready":
      next.team = normalizeTeamMembers(event.data).map((a) => ({
        ...a,
        state: "idle" as const,
        activity: "Awaiting instructions",
      }))
      pushFeed(`Team assembled with ${next.team.length} agents.`, "success")
      break
    case "agent.status": {
      const agentData = (event.data ?? {}) as AgentStatusData
      const nextState = normalizeAgentState(agentData.state)
      const nextActivity = typeof agentData.activity === "string" ? agentData.activity : "Working"
      const targetId = typeof agentData.agent_id === "string" ? agentData.agent_id : ""
      const targetRole = typeof agentData.role === "string" ? agentData.role.toLowerCase() : ""
      next.team = prev.team.map((a) => {
        const matches = targetId
          ? a.id === targetId
          : targetRole
            ? a.role.toLowerCase() === targetRole
            : false
        return matches ? { ...a, state: nextState, activity: nextActivity } : a
      })
      if (nextActivity.includes("no external sources")) {
        pushFeed(nextActivity, "warning")
      }
      break
    }
    case "round.started":
      next.round = (event.data as RoundData).round
      pushFeed(`Debate Round ${next.round} started.`, "info")
      break
    case "consensus.updated": {
      const score = (event.data as ConsensusData).score
      if (typeof score === "number" && Number.isFinite(score)) {
        next.consensusScore = score
        next.consensusHistory = [...prev.consensusHistory, score]
        pushFeed(`Consensus score updated to ${score.toFixed(2)}.`, "info")
      }
      next.consensusMetrics = consensusMetricsFromEvent(event.data)
      break
    }
    case "critique.activity":
      next.critiqueActivity = upsertCritiqueActivity(prev.critiqueActivity ?? null, event.data)
      break
    case "disagreement.opened": {
      const item = normalizeDisagreement(event.data)
      if (item) {
        next.disagreements = openDisagreement(prev.disagreements, item)
        pushFeed(`Disagreement logged: ${item.issue}`, "warning")
      }
      break
    }
    case "disagreement.resolved": {
      next.disagreements = resolveDisagreements(prev.disagreements, event.data)
      pushFeed("A disagreement was resolved.", "success")
      break
    }
    case "source.found": {
      const source = citationMetadata(event.data as SourceData)
      const nextEntry = { ...source, id: source.id || `search-${event.seq}` }
      next.sources = [...prev.sources, nextEntry]
      const prevRetrieved = prev.retrievedSources ?? prev.sources
      next.retrievedSources = prevRetrieved.some((item) => item.url === nextEntry.url)
        ? prevRetrieved
        : [...prevRetrieved, nextEntry]
      pushFeed(`Searching: ${source.url}`, "info")
      break
    }
    case "quota.warning": {
      const qw = (event.data ?? {}) as QuotaWarningData
      const message =
        qw.message ||
        qw.detail ||
        (qw.provider ? `${qw.provider} quota remaining: ${qw.remaining ?? "low"}` : "Quota warning")
      next.quotaWarning = message
      if (qw.degraded) {
        next.degradedMode = true
        pushFeed(`Running in degraded mode: ${message}`, "warning")
      } else {
        pushFeed(`Quota warning: ${message}`, "warning")
      }
      break
    }
    case "timer.tick":
      if (!event.state && !["completed", "cancelled", "failed", "failed_partial"].includes(prev.status)) {
        next.status = "running"
      }
      next.timerSeconds = (event.data as TimerData).seconds_remaining
      break
    case "execution.completed": {
      next.status = "completed"
      const compData = event.data as ExecutionCompletedData
      next.finalAnswer = compData.answer ?? compData.final_answer ?? null
      next.consensusScore = compData.consensus_score ?? prev.consensusScore
      next.critiqueActivity =
        normalizeCritiqueActivityList(compData.critique_activity) ?? prev.critiqueActivity ?? null
      if (Array.isArray(compData.sources)) {
        const previousSourcesByUrl = new Map(
          prev.sources.map((source) => [source.url, source]),
        )
        next.sources = compData.sources.map((source, index) => {
          const previous = previousSourcesByUrl.get(source.url)
          return {
            ...citationMetadata(source),
            id: source.id || previous?.id || `source-${index + 1}`,
          }
        })
        const existingRetrieved = prev.retrievedSources ?? prev.sources
        const citedByUrl = new Map(next.sources.map((source) => [source.url, source]))
        const mergedRetrieved = existingRetrieved.map((source) => {
          const cited = citedByUrl.get(source.url)
          return cited
            ? { ...source, ...cited }
            : source
        })
        next.sources.forEach((cited) => {
          if (!mergedRetrieved.some((item) => item.url === cited.url)) {
            mergedRetrieved.push(cited)
          }
        })
        next.retrievedSources = mergedRetrieved
      }
      next.confidence = normalizeConfidenceLabel(compData.confidence_label ?? compData.confidence)
      next.uncertaintyNote = compData.uncertainty_note || null
      next.question = compData.question || null
      if (compData.degraded) {
        next.degradedMode = true
      }
      next.missingRoles = Array.isArray(compData.missing_roles) ? compData.missing_roles : []
      next.warnings = Array.isArray(compData.warnings) ? compData.warnings : []
      const normalizedVerification = normalizeVerificationSummary(compData.verification)
      next.claimAssessments = normalizeClaimAssessments(compData.claim_assessments) ?? []
      next.summary = {
        agentCount: compData.agent_count ?? null,
        providers: compData.providers_used ?? null,
        debateRounds: compData.debate_rounds ?? null,
        tokens: compData.tokens_used ?? null,
        elapsedSeconds: compData.elapsed_seconds ?? null,
        modelFamilies: null,
        familyCount: normalizedVerification?.families ?? null,
        resolvedDisagreementCount:
          compData.resolved_disagreement_count ??
          normalizedVerification?.disagreements_resolved ??
          null,
        verification: normalizedVerification ?? null,
      }
      if (next.degradedMode) {
        const missingLabel =
          next.missingRoles.length > 0
            ? ` (missing role(s): ${next.missingRoles.join(", ")})`
            : ""
        pushFeed(`Execution completed in degraded mode${missingLabel}.`, "warning")
      } else {
        pushFeed("Execution completed. Final answer synthesised.", "success")
      }
      next.warnings.forEach((warning) => {
        if (typeof warning === "string" && warning.trim()) {
          pushFeed(warning.trim(), "warning")
        }
      })
      break
    }
    case "execution.failed_partial": {
      const failureData = event.data as ExecutionFailedPartialData
      const isPartialFailure = failureData.status === "failed_partial"
      next.status = isPartialFailure ? "failed_partial" : "failed"
      next.degradedMode =
        typeof failureData.degraded === "boolean"
          ? failureData.degraded
          : isPartialFailure
      next.missingRoles = Array.isArray(failureData.missing_roles) ? failureData.missing_roles : []
      next.warnings = Array.isArray(failureData.warnings) ? failureData.warnings : []
      if (startedAt !== null && (next.summary?.elapsedSeconds ?? null) === null) {
        const elapsedSeconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000))
        next.summary = withElapsedSummary(next, elapsedSeconds)
      }
      const missingSuffix =
        next.missingRoles.length > 0
          ? ` (unavailable role(s): ${next.missingRoles.join(", ")})`
          : ""
      const reasonText =
        typeof failureData.reason === "string" && failureData.reason.trim()
          ? ` — ${failureData.reason.trim().replace(/\.$/, "")}`
          : ""
      pushFeed(
        isPartialFailure
          ? `Execution ended with partial failures${missingSuffix}${reasonText}.`
          : "Execution failed before producing an answer.",
        "error",
      )
      next.warnings.forEach((warning) => {
        if (typeof warning === "string" && warning.trim()) {
          pushFeed(warning.trim(), "warning")
        }
      })
      break
    }
    case "execution.cancelled":
      next.status = "cancelled"
      if (startedAt !== null && (next.summary?.elapsedSeconds ?? null) === null) {
        const elapsedSeconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000))
        next.summary = withElapsedSummary(next, elapsedSeconds)
      }
      pushFeed("Execution was cancelled.", "error")
      break
  }
  return next
}

export function buildLiveRunExecutionState(current: LiveRunSnapshot): ExecutionState {
  let next: ExecutionState = {
    ...initialState,
    question: current.question,
    attachments: Array.isArray(current.attachments) ? current.attachments : [],
  }
  let cursor = 0
  current.events.forEach((event) => {
    cursor += 1
    if (event.event_type === "run.finished") return
    const timestamp = typeof event.timestamp === "string" ? event.timestamp : new Date().toISOString()
    const progress = {
      ...event,
      execution_id: current.id,
      seq: cursor,
      timestamp,
      state: typeof event.state === "string" ? event.state : null,
      data: event.data && typeof event.data === "object" ? event.data : {},
    } as unknown as ProgressEvent
    next = applyProgressEvent(next, progress, current.startedAt)
  })
  if (current.terminal) {
    next.status = current.status
    if (
      current.elapsedSeconds !== undefined &&
      (current.status !== "completed" || (next.summary?.elapsedSeconds ?? null) === null)
    ) {
      next.summary = withElapsedSummary(next, current.elapsedSeconds)
    }
    if (current.error && !next.feed.some((item) => item.id === "live-run-error")) {
      next.feed = [{
        id: "live-run-error",
        timestamp: new Date().toISOString(),
        message: current.error,
        type: "error" as const,
      }, ...next.feed].slice(0, 50)
    }
  } else if (next.status === "idle") {
    next.status = current.status === "starting" ? "created" : "running"
  }
  return next
}

export function useExecution(executionId: string | null) {
  const [stateRecord, setStateRecord] = useState<{
    executionId: string | null
    state: ExecutionState
  }>({ executionId, state: initialState })
  const state = stateRecord.executionId === executionId ? stateRecord.state : initialState
  const setState = useCallback((nextState: SetStateAction<ExecutionState>) => {
    setStateRecord((current) => {
      const previous = current.executionId === executionId ? current.state : initialState
      return {
        executionId,
        state: typeof nextState === "function" ? nextState(previous) : nextState,
      }
    })
  }, [executionId])

  const wsRef = useRef<WebSocket | null>(null)
  const lastSeqRef = useRef<number>(0)
  const lastExecutionIdRef = useRef<string | null>(executionId)
  const reconnectAttemptsRef = useRef<number>(0)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeConnectionRef = useRef(false)
  const connectionGenRef = useRef(0)
  const startedAtRef = useRef<number | null>(null)

  const processEvent = useCallback((event: ProgressEvent) => {
    if (event.seq <= lastSeqRef.current) return
    lastSeqRef.current = event.seq

    if (startedAtRef.current === null && (event.event_type === "run.started" || event.event_type === "execution.started")) {
      startedAtRef.current = Date.now()
    }
    setState((prev) => applyProgressEvent(prev, event, startedAtRef.current))
  }, [setState])

  const connectWs = useCallback(function connectWebSocket() {
    if (!executionId || executionId.startsWith("local-") || !activeConnectionRef.current) return

    const generation = ++connectionGenRef.current

    const scheduleReconnect = () => {
      if (reconnectAttemptsRef.current < WS_RECONNECT_MAX_ATTEMPTS) {
        reconnectAttemptsRef.current++
        setState((p) => ({ ...p, connectionState: "reconnecting" }))
        reconnectTimerRef.current = setTimeout(() => {
          reconnectTimerRef.current = null
          connectWebSocket()
        }, WS_RECONNECT_DELAY_MS * reconnectAttemptsRef.current)
      } else {
        setState((p) => ({ ...p, connectionState: "disconnected" }))
      }
    }

    const openSocketForApiUrl = (resolvedApiUrl: string, desktopTicket?: string) => {
      if (
        !activeConnectionRef.current ||
        lastExecutionIdRef.current !== executionId ||
        connectionGenRef.current !== generation
      ) {
        return
      }

      const wsTarget = buildValidatedWebSocketUrl({
        apiUrl: resolvedApiUrl,
        executionId,
        afterSeq: lastSeqRef.current,
        appMode: env.NEXT_PUBLIC_APP_MODE,
      })
      if (!wsTarget.valid) {
        if (process.env.NODE_ENV !== "production") {
          console.warn("Blocked WebSocket connection:", wsTarget.reason)
        }
        setState((p) => ({ ...p, connectionState: "blocked" }))
        return
      }

      const desktopRuntime = isDesktopTauriRuntime()
      // Keep desktop connections in "reconnecting" until the backend confirms auth
      // so failed ticket mints or 4001 auth rejections count toward the retry limit.
      setState((p) => ({
        ...p,
        connectionState:
          desktopRuntime || reconnectAttemptsRef.current > 0 ? "reconnecting" : "connected",
      }))

      const ws = new WebSocket(wsTarget.url)
      wsRef.current = ws
      let desktopAuthConfirmed = !desktopRuntime

      const isCurrentSocket = () =>
        activeConnectionRef.current &&
        connectionGenRef.current === generation &&
        wsRef.current === ws &&
        lastExecutionIdRef.current === executionId

      const confirmDesktopAuth = () => {
        if (!desktopAuthConfirmed) {
          desktopAuthConfirmed = true
          reconnectAttemptsRef.current = 0
          setState((p) => ({ ...p, connectionState: "connected" }))
        }
      }

      ws.onmessage = (event) => {
        if (!isCurrentSocket()) return
        if (event.data === "pong") {
          confirmDesktopAuth()
          return
        }
        try {
          const payload = JSON.parse(event.data) as ProgressEvent
          confirmDesktopAuth()
          processEvent(payload)
        } catch (err) {
          if (process.env.NODE_ENV !== "production") console.error("Failed to parse WS message", err)
        }
      }

      ws.onopen = () => {
        if (!isCurrentSocket()) {
          ws.close()
          return
        }
        if (!desktopRuntime) {
          reconnectAttemptsRef.current = 0
          setState((p) => ({ ...p, connectionState: "connected" }))
          return
        }
        if (!desktopTicket) {
          ws.close()
          return
        }
        // Desktop authenticates with a single-use, execution-scoped first-message ticket
        // paired with this socket's launch destination, followed by "ping" to confirm auth.
        ws.send(JSON.stringify({ type: "auth", token: desktopTicket }))
        ws.send("ping")
      }

      ws.onclose = () => {
        if (!isCurrentSocket()) return
        wsRef.current = null
        scheduleReconnect()
      }
    }

    if (isDesktopTauriRuntime()) {
      setState((p) => ({ ...p, connectionState: "reconnecting" }))
      void acquireExecutionWsTicket(executionId)
        .then((grant) => {
          if (
            !activeConnectionRef.current ||
            lastExecutionIdRef.current !== executionId ||
            connectionGenRef.current !== generation
          ) {
            return
          }
          openSocketForApiUrl(grant.apiUrl, grant.ticket)
        })
        .catch(() => {
          if (
            !activeConnectionRef.current ||
            lastExecutionIdRef.current !== executionId ||
            connectionGenRef.current !== generation
          ) {
            return
          }
          scheduleReconnect()
        })
      return
    }

    openSocketForApiUrl(env.apiUrl)
  }, [executionId, processEvent, setState])

  useEffect(() => {
    activeConnectionRef.current = true
    if (lastExecutionIdRef.current !== executionId) {
      lastExecutionIdRef.current = executionId
      lastSeqRef.current = 0
      startedAtRef.current = null
    }
    reconnectAttemptsRef.current = 0
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }

    if (!executionId) return
    // Stateless web runs are owned by the browser while active. The execution
    // route subscribes to that exact stream; it never starts a second request.
    if (executionId.startsWith("local-")) {
      const live = liveRun.get(executionId)
      if (live) {
        let cursor = 0
        const consume = () => {
          const current = liveRun.get(executionId)
          if (!current) return
          const unseen = current.events.slice(cursor)
          unseen.forEach((event) => {
            cursor += 1
            if (event.event_type === "run.finished") return
            const timestamp = typeof event.timestamp === "string" ? event.timestamp : new Date().toISOString()
            const progress = {
              ...event,
              execution_id: executionId,
              seq: cursor,
              timestamp,
              state: typeof event.state === "string" ? event.state : null,
              data: event.data && typeof event.data === "object" ? event.data : {},
            } as unknown as ProgressEvent
            processEvent(progress)
          })
          setState((previous) => {
            const next = {
              ...previous,
              question: current.question,
              attachments: Array.isArray(current.attachments) ? current.attachments : [],
            }
            if (current.terminal) {
              next.status = current.status
              if (
                current.elapsedSeconds !== undefined &&
                (current.status !== "completed" || (next.summary?.elapsedSeconds ?? null) === null)
              ) {
                next.summary = withElapsedSummary(next, current.elapsedSeconds)
              }
              if (current.error && !next.feed.some((item) => item.id === "live-run-error")) {
                next.feed = [{
                  id: "live-run-error",
                  timestamp: new Date().toISOString(),
                  message: current.error,
                  type: "error" as const,
                }, ...next.feed].slice(0, 50)
              }
            } else if (next.status === "idle") {
              next.status = current.status === "starting" ? "created" : "running"
            }
            return next
          })
        }
        consume()
        const unsubscribe = liveRun.subscribe(executionId, consume)
        return unsubscribe
      }

      // A stateless SSE stream cannot be resumed after reload. Show a saved
      // result when present; otherwise expose an explicit interrupted state.
      let active = true
      storage.getHistory(executionId).then((h) => {
        if (!active) return
        if (h) {
          const wasActive = ["starting", "created", "running", "planning", "synthesizing", "debating", "researching"].includes(h.status)
          if (wasActive) {
            // The stateless web transport cannot resume after a reload. Turn
            // the last durable marker into an explicit terminal history state.
            void storage.saveHistory({ ...h, status: "interrupted" }).catch(() => {})
          }
          setState((p) => executionStateFromHistory(h, p.feed, wasActive))
        } else {
          setState((p) => ({
            ...p,
            status: "unknown",
            feed: [{
              id: "reload-unavailable",
              timestamp: new Date().toISOString(),
              message: "This web run was interrupted by a page reload or navigation away. Stateless runs cannot resume.",
              type: "warning" as const,
            }],
          }))
        }
      }).catch(() => {
        if (active) setState((p) => ({ ...p, status: "unknown" }))
      })
      return () => { active = false }
    }
    connectWs()

    return () => {
      activeConnectionRef.current = false
      connectionGenRef.current += 1
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      const socket = wsRef.current
      wsRef.current = null
      // Detach handlers before closing so cleanup cannot trigger retries.
      if (socket) {
        socket.onclose = null
        socket.onmessage = null
        socket.onopen = null
        socket.close()
      }
    }
  }, [executionId, connectWs, processEvent, setState])

  const retryConnection = useCallback(() => {
    if (!executionId || executionId.startsWith("local-")) return
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    const socket = wsRef.current
    wsRef.current = null
    if (socket) {
      socket.onclose = null
      socket.onmessage = null
      socket.onopen = null
      socket.close()
    }
    activeConnectionRef.current = true
    reconnectAttemptsRef.current = 0
    setState((p) => ({ ...p, connectionState: "reconnecting" }))
    connectWs()
  }, [executionId, connectWs, setState])

  return useMemo(() => ({ ...state, retryConnection }), [state, retryConnection])
}
