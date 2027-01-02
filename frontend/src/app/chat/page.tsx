"use client"

import React, { Suspense, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { globalVault, KeyChangeBlockedError, VaultLockedError, watchSavedKeys, type VaultStatus } from "@/lib/key-vault"
import { ApiClient, type Catalog, type CatalogProvider, type UsageEntry, type RunStreamEvent } from "@/lib/api-client"
import { getDesktopBackendDisplayUrl, isDesktopMode, isDesktopTauriRuntime } from "@/lib/desktop-auth"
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
  type ActivityFeedEntry,
  type AgentStatusData,
  type ClaimAssessmentData,
  type SourceData,
  type VerificationSummaryData,
} from "@/lib/events"
import {
  consensusMetricsFromEvent,
  normalizeCritiqueActivityList,
  upsertCritiqueActivity,
  type ConsensusMetrics,
  type CritiqueActivity,
} from "@/lib/run-metrics"
import { requiresCapacityConfirmation } from "@/lib/capacity-confirmation"
import { persistUsageWithRetry, storage, type HistoryRecord, type HistoryTeamMember } from "@/lib/storage"
import { liveRun } from "@/lib/live-run"
import { env } from "@/lib/env"
import { ServerStatusBanner } from "@/components/server-status-banner"
import { gateChipText, gateForCatalog, type AcceptedQuota, type DiversityGate } from "@/lib/diversity-gate"
import { acceptQuota, acceptedUses, describeStaleQuota, normalizeStaleQuota, staleQuotaOffer, type StaleQuotaUse } from "@/lib/stale-quota"
import { failureMessage, isPresentableRun, withSaveResult } from "@/lib/run-outcome"
import { makeChatStatus, type ChatStatus } from "@/lib/chat-status"
import {
  InvalidAttachmentEncodingError,
  readStrictUtf8FileText,
} from "@/lib/attachments"
import { VaultUnlock } from "@/components/key-protection"
import { ModelPicker, type ModelSelection } from "@/components/model-picker"
import { StaleQuotaDialog } from "@/components/stale-quota-dialog"
import { startProviderVerificationScheduler } from "@/lib/provider-verification-scheduler"
import { Button } from "@/components/ui/button"
import { ChatStatusMessage } from "@/components/chat-status-message"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  Send,
  Clock,
  SlidersHorizontal,
  X,
  FileText,
  Plus,
  Paperclip,
  Globe,
  Sparkles,
  Check,
  Square,
  AlertTriangle,
} from "lucide-react"
import { ChatIntroScene } from "@/components/chat-intro-scene"
import {
  buildLiveRunExecutionState,
  executionStateFromHistory,
  initialState as initialExecutionState,
  type ExecutionState,
} from "@/hooks/use-execution"
import { FinalAnswer } from "@/components/final-answer"
import { ProcessSidebar, type CitationScrollRequest, type ProcessRunEntry } from "@/components/process-sidebar"
import { buildFollowUpQuestion } from "@/lib/follow-up-context"

const NOTHING_ACCEPTED: AcceptedQuota = {}
const TIME_BUDGETS = [3, 5, 10, 15]
const MAX_ATTACHMENTS = 5
const MAX_FILE_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 384 * 1024
const SUPPORTED_EXTENSIONS = new Set([
  "txt", "md", "csv", "json", "log", "py", "js", "jsx", "ts", "tsx",
  "html", "css", "yml", "yaml", "toml", "ini", "cfg", "conf", "xml",
  "sql", "sh", "ps1", "bat", "env.example",
])
const STAGES = ["Plan", "Solve", "Compare", "Synthesize"]
const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed",
  "failed_partial",
  "interrupted",
  "unknown",
])
const ACTIVE_HISTORY_STATUSES = new Set([
  "starting",
  "created",
  "running",
  "planning",
  "synthesizing",
  "debating",
  "researching",
])

type DraftAttachment = {
  id: string
  filename: string
  media_type: string
  content: string
  size: number
}

interface SessionTurnRecord {
  runId: string
  question: string
  minutes: number
  createdAt: string
  attachments: Array<{ filename: string; media_type: string; size_bytes: number }>
  persistedState: ExecutionState
}

function makeSessionId(): string {
  return `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function formatTurnClock(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—:—"
  const safe = Math.max(0, Math.round(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${m}:${s.toString().padStart(2, "0")}`
}

let chatIntroHasPlayedInCurrentSession = false

function ChatGreetingHeadline({ isRevealed }: { isRevealed: boolean }) {
  const [phase, setPhase] = useState<"welcome" | "dissolving" | "assembled">("welcome")

  useEffect(() => {
    if (!isRevealed) return
    const t1 = setTimeout(() => {
      setPhase("dissolving")
    }, 900)
    const t2 = setTimeout(() => {
      setPhase("assembled")
    }, 1500)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
    }
  }, [isRevealed])

  return (
    <div className="assembly-chat-greeting-stage">
      <h1
        className={`assembly-greeting-welcome ${
          phase === "welcome"
            ? "is-visible"
            : phase === "dissolving"
              ? "is-dissolving"
              : "is-hidden"
        }`}
        aria-hidden={phase === "assembled"}
      >
        Welcome.
      </h1>

      <h1
        className={`assembly-greeting-assemble ${
          phase === "assembled" || phase === "dissolving"
            ? "is-visible"
            : "is-hidden"
        }`}
      >
        <span className="assembly-greeting-subtext mr-1.5">
          Assemble
        </span>{" "}
        your thoughts...
      </h1>
    </div>
  )
}

const noopSubscribe = () => () => {}

function ChatWorkspaceContent() {
  const searchParams = useSearchParams()
  const urlRunId = searchParams?.get("id") || null
  const desktopMode = React.useSyncExternalStore(
    noopSubscribe,
    isDesktopMode,
    () => env.NEXT_PUBLIC_APP_MODE === "desktop",
  )

  const [isIntroComplete, setIsIntroComplete] = useState(() => chatIntroHasPlayedInCurrentSession || Boolean(urlRunId))
  const [sessionId, setSessionId] = useState<string>(() => makeSessionId())
  const [sessionTurns, setSessionTurns] = useState<SessionTurnRecord[]>([])
  const [liveStates, setLiveStates] = useState<Record<string, ExecutionState>>({})
  const [delayedRunWarnings, setDelayedRunWarnings] = useState<Record<string, ActivityFeedEntry[]>>({})
  const [selectedRunId, setSelectedRunId] = useState<string | null>(urlRunId)
  const sessionTurnsRef = useRef<SessionTurnRecord[]>(sessionTurns)
  useEffect(() => {
    sessionTurnsRef.current = sessionTurns
  }, [sessionTurns])
  const liveStatesRef = useRef<Record<string, ExecutionState>>(liveStates)
  useEffect(() => {
    liveStatesRef.current = liveStates
  }, [liveStates])
  const launchGenerationRef = useRef(0)
  const activeRunIdRef = useRef<string | null>(null)
  const citationNonceRef = useRef(0)
  const [citationRequest, setCitationRequest] = useState<CitationScrollRequest | null>(null)

  const [question, setQuestion] = useState("")
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [minutes, setMinutes] = useState(5)
  const [pendingTierConfirmation, setPendingTierConfirmation] = useState<{
    tier: number
    requested: number
    explanation: string
    /** The outdated limits this launch was started with. */
    acceptedQuota: AcceptedQuota
  } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const threadEndRef = useRef<HTMLDivElement>(null)
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<ChatStatus | null>(null)
  const [selection, setSelection] = useState<ModelSelection>({ selected: [], pins: {} })
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [catalogFailureDesktop, setCatalogFailureDesktop] = useState(false)
  const [desktopBackendUrl, setDesktopBackendUrl] = useState<string | null>(null)
  const [catalogTick, setCatalogTick] = useState(0)
  const [showModelSettings, setShowModelSettings] = useState(false)
  const [enabledIds, setEnabledIds] = useState<string[]>([])
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>("loading")
  const [vaultError, setVaultError] = useState<string | null>(null)
  const [vaultWarning, setVaultWarning] = useState<string | null>(null)
  const [preflightGate, setPreflightGate] = useState<{ signature: string; gate: DiversityGate } | null>(null)
  // Outdated quota limits the user accepted for the next run. Kept here only, never saved.
  const [acceptedQuota, setAcceptedQuota] = useState<AcceptedQuota>(NOTHING_ACCEPTED)
  // The question keeps its list while the dialog closes.
  const [staleQuotaQuestion, setStaleQuotaQuestion] = useState<{ open: boolean; providers: CatalogProvider[] }>({ open: false, providers: [] })
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [showContextPopover, setShowContextPopover] = useState(false)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const [showBudgetDropdown, setShowBudgetDropdown] = useState(false)
  const budgetMenuRef = useRef<HTMLDivElement>(null)
  const [webSourcesActive, setWebSourcesActive] = useState(false)

  /** The user accepted the outdated limits for this chat, so another one has to ask again. */
  const dropAcceptedQuota = React.useCallback(() => {
    setAcceptedQuota(NOTHING_ACCEPTED)
    setStaleQuotaQuestion((question) => ({ ...question, open: false }))
  }, [])

  // Reset completely on "+ New chat" — clears center thread and removes any right sidebar.
  useEffect(() => {
    const handleNewChat = () => {
      launchGenerationRef.current += 1
      activeRunIdRef.current = null
      setSessionId(makeSessionId())
      setSessionTurns([])
      setLiveStates({})
      setDelayedRunWarnings({})
      setSelectedRunId(null)
      setCitationRequest(null)
      setQuestion("")
      setAttachments([])
      setStatus(null)
      setPreflightGate(null)
      setPendingTierConfirmation(null)
      dropAcceptedQuota()
      setLoading(false)
    }
    window.addEventListener("assembly:new-chat", handleNewChat)
    return () => window.removeEventListener("assembly:new-chat", handleNewChat)
  }, [dropAcceptedQuota])

  // Remove deleted runs from the active chat thread without wiping sibling turns.
  useEffect(() => {
    const handleHistoryDeleted = (event: Event) => {
      const deletedId = (event as CustomEvent<{ id?: string }>).detail?.id
      if (!deletedId) return
      const remaining = sessionTurnsRef.current.filter((turn) => turn.runId !== deletedId)
      if (remaining.length === sessionTurnsRef.current.length) return
      sessionTurnsRef.current = remaining
      setSessionTurns(remaining)
      setLiveStates((prev) => {
        if (!(deletedId in prev)) return prev
        const next = { ...prev }
        delete next[deletedId]
        return next
      })
      setDelayedRunWarnings((prev) => {
        if (!(deletedId in prev)) return prev
        const next = { ...prev }
        delete next[deletedId]
        return next
      })
      if (remaining.length === 0) {
        launchGenerationRef.current += 1
        setSessionId(makeSessionId())
        setSelectedRunId(null)
        setCitationRequest(null)
        setStatus(null)
        setPendingTierConfirmation(null)
        dropAcceptedQuota()
      } else {
        setSelectedRunId((currentSelected) =>
          currentSelected === deletedId ? remaining[remaining.length - 1].runId : currentSelected,
        )
      }
    }
    window.addEventListener("assembly:history-deleted", handleHistoryDeleted)
    return () => window.removeEventListener("assembly:history-deleted", handleHistoryDeleted)
  }, [dropAcceptedQuota])

  // Load saved or live session when navigating to `/chat?id=<runId>` (e.g. clicking History).
  useEffect(() => {
    if (!urlRunId) return
    let cancelled = false

    if (sessionTurnsRef.current.some((turn) => turn.runId === urlRunId)) {
      queueMicrotask(() => {
        if (!cancelled) setSelectedRunId(urlRunId)
      })
      return () => {
        cancelled = true
      }
    }

    const liveSnap = liveRun.get(urlRunId)
    const applyLiveOnlyFallback = () => {
      if (!liveSnap || cancelled) return
      const liveState = buildLiveRunExecutionState(liveSnap)
      setSessionId(urlRunId)
      setSessionTurns([{
        runId: urlRunId,
        question: liveSnap.question,
        minutes: liveSnap.minutes,
        createdAt: new Date(liveSnap.startedAt).toISOString(),
        attachments: liveSnap.attachments,
        persistedState: liveState,
      }])
      setLiveStates({ [urlRunId]: liveState })
      setSelectedRunId(urlRunId)
      dropAcceptedQuota()
      setStatus(null)
      setIsIntroComplete(true)
    }

    storage.listHistory().then((allHistory) => {
      if (cancelled) return
      const target = allHistory.find((entry) => entry.id === urlRunId)
      if (!target) {
        applyLiveOnlyFallback()
        return
      }
      const effectiveSessionId = target.sessionId ?? target.id
      const related = allHistory
        .filter((entry) => (entry.sessionId ?? entry.id) === effectiveSessionId)
        .sort((a, b) => a.created_at.localeCompare(b.created_at))

      const nextLiveStates: Record<string, ExecutionState> = {}
      const recordsToRepair: HistoryRecord[] = []
      const hydratedTurns: SessionTurnRecord[] = related.map((record) => {
        const siblingLive = liveRun.get(record.id)
        if (siblingLive) {
          const liveState = buildLiveRunExecutionState(siblingLive)
          nextLiveStates[record.id] = liveState
          return {
            runId: record.id,
            question: siblingLive.question,
            minutes: siblingLive.minutes,
            createdAt: record.created_at,
            attachments: Array.isArray(siblingLive.attachments) ? siblingLive.attachments : [],
            persistedState: liveState,
          }
        }
        const wasActive = ACTIVE_HISTORY_STATUSES.has(record.status)
        if (wasActive) {
          recordsToRepair.push(record)
        }
        return {
          runId: record.id,
          question: record.question,
          minutes: record.minutes,
          createdAt: record.created_at,
          attachments: Array.isArray(record.attachments) ? record.attachments : [],
          persistedState: executionStateFromHistory(record, [], wasActive),
        }
      })

      if (recordsToRepair.length > 0) {
        void (async () => {
          for (const record of recordsToRepair) {
            try {
              await storage.saveHistory({ ...record, status: "interrupted" })
            } catch {
              // Storage repair errors must not prevent displaying the restored thread.
            }
          }
        })()
      }

      setSessionId(effectiveSessionId)
      setSessionTurns(hydratedTurns)
      setLiveStates(nextLiveStates)
      setSelectedRunId(target.id)
      dropAcceptedQuota()
      setStatus(null)
      setIsIntroComplete(true)
    }).catch(() => {
      applyLiveOnlyFallback()
    })

    return () => {
      cancelled = true
    }
  }, [urlRunId, dropAcceptedQuota])

  // Subscribe to any active `liveRun` entries in the current session.
  const activeRunIdsKey = sessionTurns.map((t) => t.runId).join("|")
  useEffect(() => {
    const unsubscribers: Array<() => void> = []
    sessionTurnsRef.current.forEach((turn) => {
      const syncFromLive = () => {
        const snap = liveRun.get(turn.runId)
        if (!snap) return
        const nextState = buildLiveRunExecutionState(snap)
        setLiveStates((prev) => ({ ...prev, [turn.runId]: nextState }))
      }
      if (liveRun.get(turn.runId)) {
        syncFromLive()
        unsubscribers.push(liveRun.subscribe(turn.runId, syncFromLive))
      }
    })
    return () => {
      unsubscribers.forEach((unsub) => unsub())
    }
  }, [activeRunIdsKey])

  useEffect(() => {
    if (!showContextPopover && !showBudgetDropdown) return
    const handleClickOutside = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setShowContextPopover(false)
      }
      if (budgetMenuRef.current && !budgetMenuRef.current.contains(e.target as Node)) {
        setShowBudgetDropdown(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowContextPopover(false)
        setShowBudgetDropdown(false)
      }
    }
    document.addEventListener("mousedown", handleClickOutside)
    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("mousedown", handleClickOutside)
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [showContextPopover, showBudgetDropdown])

  const { gate, staleQuota, nextStaleQuota } = React.useMemo(() => {
    const providers = catalog?.providers ?? []
    return {
      gate: gateForCatalog(providers, enabledIds, selection.selected, acceptedQuota),
      // What the user can accept, and what the next run uses because they did.
      staleQuota: staleQuotaOffer(providers, enabledIds, selection, acceptedQuota),
      nextStaleQuota: acceptedUses(providers, enabledIds, selection.selected, acceptedQuota),
    }
  }, [catalog, enabledIds, selection, acceptedQuota])

  const gateSignature = (providerIds: string[]) => JSON.stringify({
    enabledIds: [...providerIds].sort(),
    selected: [...selection.selected].sort(),
    pins: selection.pins,
    staleQuota: nextStaleQuota,
  })
  const preflightGateIsCurrent = preflightGate?.signature === gateSignature(enabledIds)
  const canRetryCachedPreflight =
    preflightGateIsCurrent &&
    preflightGate?.gate.level === "BLOCKED" &&
    gate.level !== "BLOCKED"
  const shownGate = preflightGateIsCurrent ? preflightGate.gate : gate

  /**
   * Reads the saved keys and shows their state. Throws if that fails. In the desktop app they
   * stay in the OS keyring, and this page only learns which providers have one. Returns the ids
   * of the providers with a saved key, Tavily included.
   */
  const readKeys = React.useCallback(async (options?: { move: boolean }) => {
    try {
      if (isDesktopMode()) {
        const savedIds = await ApiClient.desktopKeyIds()
        setEnabledIds(savedIds.filter((id) => id !== "tavily"))
        if (!savedIds.includes("tavily")) setWebSourcesActive(false)
        setVaultStatus("passwordless")
        setVaultError(null)
        return savedIds
      }
      const { keys, status, warning } = await globalVault.initialize(options)
      const modelProviderIds = Object.keys(keys).filter((id) => id !== "tavily")
      setEnabledIds(modelProviderIds)
      if (!keys.tavily?.trim()) {
        setWebSourcesActive(false)
      }
      setVaultStatus(status)
      setVaultError(null)
      setVaultWarning(warning ?? null)
      if (modelProviderIds.length > 0) startProviderVerificationScheduler()
      return Object.keys(keys)
    } catch (error) {
      setVaultError(error instanceof Error ? error.message : "Your saved keys could not be read.")
      if (isDesktopMode()) {
        setEnabledIds([])
        // If the backend stopped, the catalog fails too, and its banner can start the backend again.
        setCatalogTick((tick) => tick + 1)
      } else if (!globalVault.isUnlocked()) {
        setEnabledIds([])
        setVaultStatus(globalVault.getStatus())
      }
      throw error
    }
  }, [])
  const refreshKeys = React.useCallback(
    (options?: { move: boolean }) => readKeys(options).catch(() => undefined),
    [readKeys],
  )

  useEffect(() => {
    const refresh = () => void refreshKeys()
    refresh()
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    const stopWatching = watchSavedKeys(() => void refreshKeys({ move: false }))
    return () => {
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
      stopWatching()
    }
  }, [refreshKeys])

  useEffect(() => {
    let cancelled = false
    ApiClient.catalog()
      .then((c) => {
        if (cancelled) return
        setCatalog(c)
        setCatalogFailed(false)
        setCatalogFailureDesktop(false)
      })
      .catch(() => {
        if (cancelled) return
        setCatalog(null)
        setCatalogFailed(true)
        const desktop = isDesktopTauriRuntime()
        setCatalogFailureDesktop(desktop)
        if (desktop) {
          setDesktopBackendUrl(null)
          void getDesktopBackendDisplayUrl().then((endpoint) => {
            if (!cancelled) setDesktopBackendUrl(endpoint)
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [catalogTick])

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto"
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`
    }
  }, [question])

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files?.length) return
    const picked = Array.from(files)
    if (attachments.length + picked.length > MAX_ATTACHMENTS) {
      setStatus(makeChatStatus(`Attach up to ${MAX_ATTACHMENTS} files per investigation.`, "info"))
      if (fileInputRef.current) fileInputRef.current.value = ""
      return
    }
    let total = attachments.reduce((sum, item) => sum + item.size, 0)
    const accepted: DraftAttachment[] = []
    let lastWarning: string | null = null
    for (const file of picked) {
      const lower = file.name.toLowerCase()
      const extension = lower.endsWith(".env.example")
        ? "env.example"
        : lower.includes(".") ? lower.split(".").pop() ?? "" : ""
      if (!SUPPORTED_EXTENSIONS.has(extension)) {
        setStatus(
          makeChatStatus(
            `${file.name}: unsupported type. Choose a text, Markdown, CSV, JSON, log, or source/configuration file.`,
            "warning",
          ),
        )
        continue
      }
      if (file.size <= 0) {
        setStatus(makeChatStatus(`${file.name}: file is empty.`, "warning"))
        continue
      }
      if (file.size > MAX_FILE_BYTES) {
        setStatus(
          makeChatStatus(`${file.name}: file exceeds the 256 KiB per-file limit.`, "warning"),
        )
        continue
      }
      total += file.size
      if (total > MAX_TOTAL_BYTES) {
        total -= file.size
        setStatus(makeChatStatus("Attachments exceed the 384 KiB combined limit.", "warning"))
        continue
      }
      try {
        const content = await readStrictUtf8FileText(file)
        const hasUnsupportedControls = Array.from(content).some((character) => {
          const code = character.charCodeAt(0)
          return (code < 32 && ![9, 10, 12, 13].includes(code)) || code === 127
        })
        if (hasUnsupportedControls) {
          total -= file.size
          setStatus(
            makeChatStatus(
              `${file.name}: binary or unsupported control characters aren't supported.`,
              "warning",
            ),
          )
          continue
        }
        if (extension === "json") {
          try { JSON.parse(content) } catch {
            total -= file.size
            setStatus(makeChatStatus(`${file.name}: invalid JSON.`, "warning"))
            continue
          }
        }
        if (!content.trim()) {
          total -= file.size
          setStatus(makeChatStatus(`${file.name}: file is empty.`, "warning"))
          continue
        }
        accepted.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}-${accepted.length}`,
          filename: file.name,
          media_type: file.type || "text/plain",
          content,
          size: file.size,
        })
      } catch (err) {
        total -= file.size
        const message =
          err instanceof InvalidAttachmentEncodingError
            ? err.message
            : `${file.name}: couldn't read this file.`
        lastWarning = message
        setStatus(makeChatStatus(message, "warning"))
      }
    }
    if (accepted.length) {
      setAttachments((current) => [...current, ...accepted])
      if (lastWarning) {
        setStatus(
          makeChatStatus(
            `${accepted.length} file${accepted.length === 1 ? "" : "s"} ready. ${lastWarning}`,
            "warning",
          ),
        )
      } else {
        setStatus(
          makeChatStatus(
            `${accepted.length} file${accepted.length === 1 ? "" : "s"} ready. File contents remain in memory for this investigation.`,
            "info",
          ),
        )
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = ""
  }

  const handleLaunch = async (confirmedTier?: number) => {
    if ((!question.trim() && attachments.length === 0) || loading) return
    if (pendingTierConfirmation && confirmedTier === undefined) return
    if (shownGate.level === "BLOCKED") {
      setStatus(makeChatStatus(shownGate.reasons[0] ?? "At least two usable model families are required.", "info"))
      return
    }
    setLoading(true)
    setStatus(makeChatStatus("Checking capacity…", "progress"))

    let finalAnswer = ""
    let consensus: number | null = null
    let consensusMetrics: ConsensusMetrics | null = null
    let critiqueActivity: CritiqueActivity[] | null = null
    let confidence: "High" | "Moderate" | "Low" | null = null
    let agentCount: number | null = null
    let providers: string[] = []
    let debateRounds: number | null = null
    let tokens: number | null = null
    let elapsedSeconds: number | null = null
    let verification: VerificationSummaryData | null = null
    let claimAssessments: ClaimAssessmentData[] = []
    let disagreements: Array<{ id: string; agent_id: string; issue: string; resolved?: boolean }> = []
    let sources: SourceData[] = []
    let retrievedSources: SourceData[] = []
    let team: HistoryTeamMember[] = []
    let feed: ActivityFeedEntry[] = []
    let degradedMode = false
    let missingRoles: string[] = []
    let warnings: string[] = []
    const acceptedStaleQuota = nextStaleQuota.map((use) => use.provider_id)
    // What the run really uses. Only the server knows, so this stays empty until the run starts.
    let runStaleQuota: StaleQuotaUse[] = []
    let runningRecord: HistoryRecord | null = null
    let feedSeq = 0
    const pushStreamFeed = (message: string, type: ActivityFeedEntry["type"] = "info", ts?: unknown) => {
      feedSeq += 1
      feed = [{
        id: `${feedSeq}`,
        timestamp: typeof ts === "string" ? ts : new Date().toISOString(),
        message,
        type,
      }, ...feed].slice(0, 50)
    }
    const appendDelayedRunWarning = (message: string, ts?: unknown) => {
      feedSeq += 1
      const entry: ActivityFeedEntry = {
        id: `delayed-warning-${feedSeq}`,
        timestamp: typeof ts === "string" ? ts : new Date().toISOString(),
        message,
        type: "warning",
      }
      feed = [entry, ...feed].slice(0, 50)
      // Store separately by run ID so warnings survive liveStates rebuilds and renderedRuns merges.
      setDelayedRunWarnings((prev) => ({
        ...prev,
        [runId]: [entry, ...(prev[runId] ?? [])].slice(0, 50),
      }))
      void storage.appendHistoryFeedEntry?.(runId, entry).catch(() => {
        // Best-effort history timeline update; do not leave an unhandled rejection.
      })
    }
    let streamStarted = false
    let actualTier = minutes
    let runStartedAt = Date.now()
    const launchGeneration = launchGenerationRef.current
    const isCurrentLaunch = () => launchGenerationRef.current === launchGeneration
    /** One launch uses up the accepted limits, whatever comes of it. A later one has to ask again. */
    const forgetAcceptedQuota = () => {
      // By now, the user may have accepted them for another chat or for the next run.
      setAcceptedQuota((current) => (current === acceptedQuota ? NOTHING_ACCEPTED : current))
    }
    const runId = `local-${Date.now()}`
    activeRunIdRef.current = runId
    const activeSessionId = sessionId
    const questionForRun =
      question.trim() ||
      "Analyze the attached files and summarize their key contents, important claims, and uncertainties."
    const priorTurnsContext = sessionTurnsRef.current.map((turn) => ({
      question: turn.question,
      answer: (liveStatesRef.current[turn.runId] ?? turn.persistedState).finalAnswer,
    }))
    const requestQuestion = buildFollowUpQuestion(questionForRun, priorTurnsContext)
    const draftAttachments = attachments

    /**
     * Starts a request while the keys in it can't change. `send` calls `beforeSend` right before
     * the request, so a change doesn't have to wait for the answer. If one of the keys isn't
     * saved any more, nothing is sent. Then this shows why and returns null. The desktop backend
     * reads the keys itself when it gets the request, so nothing has to be held here.
     */
    const sendWithKeys = async <T,>(
      sentKeys: Record<string, string>,
      send: (beforeSend: () => void) => Promise<T>,
    ) => {
      const sent: { answer?: Promise<T> } = {}
      const start = async () => {
        if (!isCurrentLaunch()) return
        await new Promise<void>((resolve) => {
          sent.answer = send(() => {
            // The desktop app waits for a ticket first. Until then, the user can start a new chat
            // or lock the keys.
            if (!isCurrentLaunch() || (!desktopMode && !globalVault.isUnlocked())) throw new VaultLockedError()
            resolve()
          })
          // It can fail before it is sent. The caller awaits the answer and shows why.
          sent.answer.then(() => resolve(), () => resolve())
        })
      }
      const saved = desktopMode ? await start() : await globalVault.whileSaved(sentKeys, start).catch(() => null)
      if (sent.answer) return { answer: sent.answer }
      forgetAcceptedQuota()
      if (isCurrentLaunch()) {
        void refreshKeys({ move: false })
        setStatus(makeChatStatus(
          saved === null
            ? "Your saved keys couldn't be read, so the run didn't start."
            : "Your saved keys changed before the run started. Start it again.",
          "info",
        ))
        setLoading(false)
      }
      return null
    }

    try {
      // Another tab may have changed the keys. If they can't be read, nothing is sent.
      const savedIds = await readKeys({ move: false })
      const keys: Record<string, string> = desktopMode ? {} : await globalVault.allKeys()
      const { tavily, ...providerKeys } = keys
      const searchKeys = (webSourcesActive && tavily) ? { tavily } : undefined
      const usage: UsageEntry[] = await storage.getUsage()
      const requestedTier = minutes
      const check = await sendWithKeys(providerKeys, async (beforeSend) => {
        beforeSend()
        return ApiClient.preflight(
          requestQuestion,
          requestedTier,
          usage,
          providerKeys,
          { selected: selection.selected, pins: selection.pins },
          acceptedStaleQuota,
        )
      })
      if (!check) return
      const preflight = await check.answer
      if (!isCurrentLaunch()) return
      if (preflight.diversity) {
        setPreflightGate({ signature: gateSignature(savedIds.filter((id) => id !== "tavily")), gate: preflight.diversity })
      }
      if (!preflight.feasible) {
        forgetAcceptedQuota()
        // The limits may have expired while this page was open.
        if (preflight.diversity?.level === "BLOCKED") setCatalogTick((tick) => tick + 1)
        setStatus(makeChatStatus(`Not feasible: ${preflight.explanation ?? "quota exhausted"}`, "error"))
        setLoading(false)
        return
      }
      const feasibleTier = preflight.feasible_tier ?? requestedTier
      if (requiresCapacityConfirmation(requestedTier, feasibleTier, confirmedTier)) {
        const acceptedProposalIsStale = confirmedTier !== undefined && confirmedTier !== feasibleTier
        setPendingTierConfirmation({
          tier: feasibleTier,
          requested: requestedTier,
          explanation: preflight.explanation ?? "Your available provider capacity supports a different plan.",
          acceptedQuota,
        })
        setStatus(makeChatStatus(
          acceptedProposalIsStale
            ? "Capacity changed while you reviewed the plan. Review the updated proposal before starting."
            : "A smaller plan is available. Review it before starting.",
          "info",
        ))
        setLoading(false)
        return
      }

      const effectiveTier = feasibleTier
      const historyAttachments = draftAttachments.map(({ filename, media_type, size }) => ({
        filename,
        media_type: media_type && media_type.length <= 100 ? media_type : "text/plain",
        size_bytes: size,
      }))

      const startRun = (signal: AbortSignal, beforeSend: () => void) => ApiClient.startRunStream(
        {
          question: requestQuestion,
          minutes: requestedTier,
          confirmedTier: effectiveTier,
          providerKeys,
          searchKeys,
          useSavedSearchKey: desktopMode && webSourcesActive && savedIds.includes("tavily"),
          attachments: draftAttachments.map(({ filename, media_type, content }) => ({
            filename,
            media_type,
            content,
          })),
          selection: { selected: selection.selected, pins: selection.pins },
          usage,
          acceptedStaleQuota,
          signal,
          beforeSend,
        },
        (event: RunStreamEvent) => {
          const eventData = event.data as {
            status?: string
            answer?: string
            consensus_score?: number
            confidence_label?: "High" | "Moderate" | "Low"
            agent_count?: number
            providers_used?: string[]
            debate_rounds?: number
            tokens_used?: number
            elapsed_seconds?: number
            sources?: SourceData[]
            degraded?: boolean
            missing_roles?: string[]
            warnings?: string[]
            verification?: VerificationSummaryData
            claim_assessments?: ClaimAssessmentData[]
          } | undefined
          const eventRecord = event.data && typeof event.data === "object"
            ? event.data as Record<string, unknown>
            : null
          if (event.event_type === "run.started") {
            streamStarted = true
            runStaleQuota = normalizeStaleQuota(event.stale_quota)
            if (runningRecord && runStaleQuota.length > 0) {
              void storage.saveHistory({ ...runningRecord, staleQuota: runStaleQuota }).catch(() => {})
            }
            pushStreamFeed("Investigation started. Planning the work.", "success", event.timestamp)
          }
          if (event.event_type === "plan.ready") {
            pushStreamFeed("Investigation plan ready. Assembling the team.", "info", event.timestamp)
          }
          if (event.event_type === "team.ready") {
            team = normalizeTeamMembers(event.data).map((member) => ({
              ...member,
              state: "idle" as const,
              activity: "Awaiting instructions",
            }))
            pushStreamFeed(`Team assembled with ${team.length} agents.`, "success", event.timestamp)
          }
          if (event.event_type === "agent.status" && eventRecord) {
            const agentData = eventRecord as unknown as AgentStatusData
            const nextState = normalizeAgentState(agentData.state)
            const nextActivity = typeof agentData.activity === "string" ? agentData.activity : "Working"
            const targetId = typeof agentData.agent_id === "string" ? agentData.agent_id : ""
            const targetRole = typeof agentData.role === "string" ? agentData.role.toLowerCase() : ""
            team = team.map((member) => {
              const matches = targetId
                ? member.id === targetId
                : targetRole
                  ? member.role.toLowerCase() === targetRole
                  : false
              return matches ? { ...member, state: nextState, activity: nextActivity } : member
            })
            if (nextActivity.includes("no external sources")) {
              pushStreamFeed(nextActivity, "warning", event.timestamp)
            }
          }
          if (event.event_type === "synthesis.started") {
            pushStreamFeed("Synthesis started. Combining the team's findings.", "info", event.timestamp)
          }
          liveRun.append(runId, event)
          if (event.event_type === "source.found" && eventRecord && typeof eventRecord.url === "string") {
            const nextSource: SourceData = {
              ...(typeof eventRecord.id === "string" ? { id: eventRecord.id } : {}),
              url: eventRecord.url,
              ...(typeof eventRecord.title === "string" ? { title: eventRecord.title } : {}),
              ...(typeof eventRecord.snippet === "string" ? { snippet: eventRecord.snippet } : {}),
            }
            sources = [...sources, nextSource].slice(-100)
            if (!retrievedSources.some((item) => item.url === nextSource.url)) {
              retrievedSources = [...retrievedSources, nextSource].slice(-100)
            }
            pushStreamFeed(`Searching: ${eventRecord.url}`, "info", event.timestamp)
          }
          if (event.event_type === "consensus.updated") {
            consensusMetrics = consensusMetricsFromEvent(eventRecord)
          }
          if (event.event_type === "critique.activity") {
            critiqueActivity = upsertCritiqueActivity(critiqueActivity, eventRecord)
          }
          if (event.event_type === "disagreement.opened" && eventRecord) {
            const item = normalizeDisagreement(eventRecord)
            if (item) {
              disagreements = openDisagreement(disagreements, item)
              pushStreamFeed(`Disagreement logged: ${item.issue}`, "warning", event.timestamp)
            }
          }
          if (event.event_type === "disagreement.resolved" && eventRecord) {
            disagreements = resolveDisagreements(disagreements, eventRecord)
            pushStreamFeed("A disagreement was resolved.", "success", event.timestamp)
          }
          if (event.event_type === "execution.completed") {
            finalAnswer = eventData?.answer ?? ""
            consensus = eventData?.consensus_score ?? null
            critiqueActivity =
              normalizeCritiqueActivityList(eventRecord?.critique_activity) ?? critiqueActivity
            confidence = normalizeConfidenceLabel(eventData?.confidence_label)
            agentCount = eventData?.agent_count ?? null
            providers = eventData?.providers_used ?? []
            verification = normalizeVerificationSummary(eventData?.verification) ?? null
            claimAssessments =
              normalizeClaimAssessments(eventRecord?.claim_assessments, Number.POSITIVE_INFINITY) ?? []
            debateRounds = eventData?.debate_rounds ?? verification?.rounds ?? null
            tokens = eventData?.tokens_used ?? null
            elapsedSeconds = eventData?.elapsed_seconds ?? null
            degradedMode = Boolean(eventData?.degraded)
            missingRoles = Array.isArray(eventData?.missing_roles) ? eventData.missing_roles : []
            warnings = Array.isArray(eventData?.warnings) ? eventData.warnings : []
            team = team.map((member) =>
              member.state === "idle" || member.state === "working"
                ? { ...member, state: "done", activity: "Completed" }
                : member,
            )
            if (degradedMode) {
              const missingLabel =
                missingRoles.length > 0
                  ? ` (missing role(s): ${missingRoles.join(", ")})`
                  : ""
              pushStreamFeed(
                `Execution completed in degraded mode${missingLabel}.`,
                "warning",
                event.timestamp,
              )
            } else {
              pushStreamFeed("Execution completed. Final answer synthesised.", "success", event.timestamp)
            }
            warnings.forEach((warning) => {
              if (typeof warning === "string" && warning.trim()) {
                pushStreamFeed(warning.trim(), "warning", event.timestamp)
              }
            })
            if (Array.isArray(eventData?.sources)) {
              const previousSourcesByUrl = new Map(sources.map((source) => [source.url, source]))
              sources = eventData.sources.map((source, index) => {
                const previous = previousSourcesByUrl.get(source.url)
                return {
                  ...citationMetadata(source),
                  id: source.id || previous?.id || `source-${index + 1}`,
                }
              })
              const citedByUrl = new Map(sources.map((source) => [source.url, source]))
              retrievedSources = retrievedSources.map((source) => {
                const cited = citedByUrl.get(source.url)
                return cited ? { ...source, ...cited } : source
              })
              sources.forEach((cited) => {
                if (!retrievedSources.some((item) => item.url === cited.url)) {
                  retrievedSources = [...retrievedSources, cited].slice(-100)
                }
              })
            }
          }
          if (event.event_type === "execution.failed_partial") {
            const isPartialFailure = eventData?.status === "failed_partial"
            degradedMode =
              typeof eventData?.degraded === "boolean"
                ? eventData.degraded
                : isPartialFailure
            missingRoles = Array.isArray(eventData?.missing_roles) ? eventData.missing_roles : []
            warnings = Array.isArray(eventData?.warnings) ? eventData.warnings : []
            warnings.forEach((warning) => {
              if (typeof warning === "string" && warning.trim()) {
                pushStreamFeed(warning.trim(), "warning", event.timestamp)
              }
            })
          }
          if (event.event_type === "run.finished" && Array.isArray(event.usage)) {
            const returnedUsage = event.usage as UsageEntry[]
            const runDelta = returnedUsage.slice(usage.length)
            void persistUsageWithRetry(storage, runDelta, {
              onFailure: () => {
                const usageWarning = "Usage totals couldn't be saved on this device."
                appendDelayedRunWarning(usageWarning, event.timestamp)
                if (isCurrentLaunch() && activeRunIdRef.current === runId) {
                  setStatus((current) =>
                    current?.type === "error" ? current : makeChatStatus(usageWarning, "warning"),
                  )
                }
              },
            })
          }
        },
      )

      /**
       * Shows the run and saves its history entry, right before the request. A run that isn't
       * sent leaves the question in its field, and it leaves the history alone, because a new
       * entry can push out the oldest run.
       */
      const showRun = () => {
        forgetAcceptedQuota()
        actualTier = effectiveTier
        setMinutes(effectiveTier)
        setPendingTierConfirmation(null)
        setQuestion("")
        setAttachments([])
        setStatus(null)

        runStartedAt = Date.now()
        runningRecord = {
          id: runId,
          sessionId: activeSessionId,
          question: questionForRun,
          answer: "",
          status: "running",
          created_at: new Date(runStartedAt).toISOString(),
          minutes: effectiveTier,
          attachments: historyAttachments,
          sources: [],
        }
        void storage.saveHistory(runningRecord).catch(() => {
          // The live run proceeds without reload recovery if storage is unavailable.
        })

        // Append this turn inline to the chat session and show the right-hand process timeline.
        setSessionTurns((prev) => [
          ...prev,
          {
            runId,
            question: questionForRun,
            minutes: effectiveTier,
            createdAt: new Date(runStartedAt).toISOString(),
            attachments: historyAttachments,
            persistedState: {
              ...initialExecutionState,
              question: questionForRun,
              status: "starting",
              attachments: historyAttachments,
            },
          },
        ])
        setSelectedRunId(runId)
        if (typeof window !== "undefined") {
          window.history.replaceState(null, "", `/chat?id=${runId}`)
        }
        window.setTimeout(() => {
          threadEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" })
        }, 60)
      }

      // The plan was made for these keys. It doesn't fit once one of them was replaced or removed.
      const run = await sendWithKeys({ ...providerKeys, ...searchKeys }, async (beforeSend) => {
        const signal = liveRun.begin(runId, questionForRun, effectiveTier, historyAttachments)
        return startRun(signal, () => {
          beforeSend()
          showRun()
        })
      })
      if (!run) return
      const result = await run.answer

      // Returns why the run could not be saved, or null once it is saved.
      const persistFinalRecord = async (record: HistoryRecord): Promise<string | null> => {
        const finalSnapshot = executionStateFromHistory(record)
        setSessionTurns((prev) =>
          prev.map((turn) =>
            turn.runId === runId ? { ...turn, persistedState: finalSnapshot } : turn,
          ),
        )
        try {
          await storage.saveHistory(record)
          return null
        } catch (error) {
          // The run itself ended as recorded: keep showing it, and say it was not saved.
          return error instanceof Error ? error.message : "The run could not be saved on this device."
        }
      }

      if (!isPresentableRun({ status: result.status, finalAnswer })) {
        const failedStatus = result.status === "completed" ? "failed" : result.status
        const outcomeMessage = failureMessage({
          status: failedStatus,
          stage: result.stage,
          errorCode: result.errorCode,
        })
        const resolvedElapsed =
          elapsedSeconds ?? Math.max(0, Math.round((Date.now() - runStartedAt) / 1000))
        if (failedStatus === "failed") liveRun.failOutcome(runId, outcomeMessage)
        pushStreamFeed(outcomeMessage, "error")
        const saveError = await persistFinalRecord({
          id: runId,
          sessionId: activeSessionId,
          question: questionForRun,
          answer: finalAnswer,
          status: failedStatus,
          created_at: new Date().toISOString(),
          minutes: effectiveTier,
          consensus,
          consensusMetrics: consensusMetrics ?? undefined,
          critiqueActivity: critiqueActivity ?? undefined,
          confidence,
          agentCount,
          providers,
          debateRounds,
          tokens,
          elapsedSeconds: resolvedElapsed,
          verification: verification ?? undefined,
          claimAssessments: claimAssessments.length > 0 ? claimAssessments : undefined,
          disagreements,
          sources,
          retrievedSources,
          team,
          feed,
          attachments: historyAttachments,
          degraded: degradedMode,
          missingRoles,
          warnings,
          staleQuota: runStaleQuota,
        })
        liveRun.clear(runId)
        if (isCurrentLaunch()) {
          setStatus(makeChatStatus(withSaveResult(outcomeMessage, failedStatus, saveError), "error"))
          setLoading(false)
        }
        return
      }

      const saveError = await persistFinalRecord({
        id: runId,
        sessionId: activeSessionId,
        question: questionForRun,
        answer: finalAnswer,
        status: result.status,
        created_at: new Date().toISOString(),
        minutes: effectiveTier,
        consensus,
        consensusMetrics: consensusMetrics ?? undefined,
        critiqueActivity: critiqueActivity ?? undefined,
        confidence,
        agentCount,
        providers,
        debateRounds,
        tokens,
        elapsedSeconds,
        verification: verification ?? undefined,
        claimAssessments: claimAssessments.length > 0 ? claimAssessments : undefined,
        disagreements,
        sources,
        retrievedSources,
        team,
        feed,
        attachments: historyAttachments,
        degraded: degradedMode,
        missingRoles,
        warnings,
        staleQuota: runStaleQuota,
      })
      liveRun.clear(runId)
      if (isCurrentLaunch()) {
        if (saveError) setStatus(makeChatStatus(saveError, "error"))
        setLoading(false)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Run failed"
      const aborted =
        (err instanceof DOMException && err.name === "AbortError") ||
        /abort/i.test(message)
      liveRun.fail(runId, message)
      if (streamStarted) {
        const resolvedElapsed =
          elapsedSeconds ?? Math.max(0, Math.round((Date.now() - runStartedAt) / 1000))
        const failedStatus = aborted ? "cancelled" : "failed"
        try {
          const failedRecord: HistoryRecord = {
            id: runId,
            sessionId: activeSessionId,
            question: questionForRun,
            answer: finalAnswer,
            status: failedStatus,
            created_at: new Date().toISOString(),
            minutes: actualTier,
            consensus,
            consensusMetrics: consensusMetrics ?? undefined,
            critiqueActivity: critiqueActivity ?? undefined,
            confidence,
            agentCount,
            providers,
            debateRounds,
            tokens,
            elapsedSeconds: resolvedElapsed,
            verification: verification ?? undefined,
            claimAssessments: claimAssessments.length > 0 ? claimAssessments : undefined,
            disagreements,
            sources,
            retrievedSources,
            team,
            feed,
            attachments: draftAttachments.map(({ filename, media_type, size }) => ({
              filename,
              media_type: media_type && media_type.length <= 100 ? media_type : "text/plain",
              size_bytes: size,
            })),
            degraded: degradedMode,
            missingRoles,
            warnings,
            staleQuota: runStaleQuota,
          }
          const finalSnapshot = executionStateFromHistory(failedRecord)
          setSessionTurns((prev) =>
            prev.map((turn) =>
              turn.runId === runId ? { ...turn, persistedState: finalSnapshot } : turn,
            ),
          )
          await storage.saveHistory(failedRecord)
        } catch {
          // Storage failure must not hide the original error.
        }
      }
      liveRun.clear(runId)
      forgetAcceptedQuota()
      if (isCurrentLaunch()) {
        // The server may have refused a provider that could still run when this page was opened.
        const chosen = selection.selected.length + Object.keys(selection.pins).length
        if (acceptedStaleQuota.length > 0 || chosen > 0) setCatalogTick((tick) => tick + 1)
        setPendingTierConfirmation(null)
        setStatus(makeChatStatus(message, "error"))
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    if (!loading) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [loading])

  const cancelTierConfirmation = () => {
    setPendingTierConfirmation(null)
    // The question can come up over another chat, where the user has accepted them again.
    setAcceptedQuota((current) => (current === pendingTierConfirmation?.acceptedQuota ? NOTHING_ACCEPTED : current))
  }

  const vaultLocked = vaultStatus === "locked" || vaultStatus === "legacy"
  const hasSession = sessionTurns.length > 0
  const renderedRuns: ProcessRunEntry[] = sessionTurns.map((turn) => {
    const baseState = liveStates[turn.runId] ?? turn.persistedState
    const extraWarnings = delayedRunWarnings[turn.runId]
    if (!extraWarnings?.length) {
      return {
        runId: turn.runId,
        question: turn.question,
        createdAt: turn.createdAt,
        state: baseState,
      }
    }
    const existingFeed = baseState.feed ?? []
    const missing = extraWarnings.filter(
      (entry) => !existingFeed.some((item) => item.id === entry.id && item.message === entry.message),
    )
    return {
      runId: turn.runId,
      question: turn.question,
      createdAt: turn.createdAt,
      state: missing.length > 0
        ? { ...baseState, feed: [...missing, ...existingFeed].slice(0, 50) }
        : baseState,
    }
  })

  const composerSection = (
    <div className={`assembly-chat-form-stack space-y-3 ${hasSession ? "ag-composer-docked" : ""}`}>
      {attachments.length > 0 && (
        <div className="assembly-attachment-list flex flex-wrap gap-2" aria-label="Selected attachments">
          {attachments.map((attachment) => (
            <div key={attachment.id} className="flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs">
              <FileText className="size-4 shrink-0 text-brand" aria-hidden />
              <span className="max-w-48 truncate font-medium" title={attachment.filename}>{attachment.filename}</span>
              <span className="shrink-0 text-muted-foreground">{attachment.filename.toLowerCase().endsWith(".env.example") ? "ENV.EXAMPLE" : (attachment.filename.split(".").pop() || "TEXT").toUpperCase()}</span>
              <span className="shrink-0 text-muted-foreground">{Math.max(1, Math.ceil(attachment.size / 1024))} KB</span>
              <button
                type="button"
                aria-label={`Remove ${attachment.filename}`}
                disabled={loading}
                onClick={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}
                className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="assembly-chat-composer-pill-bar">
        <div className="relative shrink-0" ref={contextMenuRef}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            aria-label="Choose investigation attachments"
            accept={[...SUPPORTED_EXTENSIONS].map((ext) => `.${ext}`).join(",")}
            className="sr-only"
            disabled={loading}
            onChange={(event) => void handleFilesSelected(event.currentTarget.files)}
          />
          <button
            type="button"
            className={`assembly-composer-plus-btn shrink-0 ${showContextPopover ? "is-open" : ""}`}
            disabled={loading}
            onClick={() => setShowContextPopover((prev) => !prev)}
            aria-label={showContextPopover ? "Close context menu" : "Add context"}
            aria-expanded={showContextPopover}
            title="Add context"
          >
            <Plus className={`size-5 transition-transform duration-200 ${showContextPopover ? "rotate-45" : ""}`} />
            {attachments.length > 0 && !showContextPopover && (
              <span className="assembly-composer-attach-badge">{attachments.length}</span>
            )}
          </button>

          {showContextPopover && (
            <div className="assembly-context-popover" role="menu" aria-label="Add context options">
              <div className="assembly-context-popover-header">Add Context</div>

              <button
                type="button"
                role="menuitem"
                className="assembly-context-popover-item"
                onClick={() => {
                  setShowContextPopover(false)
                  fileInputRef.current?.click()
                }}
              >
                <Paperclip className="size-4" />
                <span>Files</span>
                {attachments.length > 0 && (
                  <span className="assembly-context-popover-item-badge">{attachments.length}</span>
                )}
              </button>

              <button
                type="button"
                role="menuitem"
                className="assembly-context-popover-item"
                onClick={() => {
                  setShowContextPopover(false)
                  setMinutes(15)
                  setStatus(makeChatStatus("Deep research mode enabled (15m budget with adversarial debate).", "info"))
                }}
              >
                <Sparkles className="size-4" />
                <span>Deep Research</span>
                <span className="assembly-context-popover-item-badge">15m</span>
              </button>

              <button
                type="button"
                role="menuitem"
                className="assembly-context-popover-item"
                onClick={async () => {
                  setShowContextPopover(false)
                  try {
                    const hasTavily = desktopMode
                      ? (await ApiClient.desktopKeyIds()).includes("tavily")
                      : Boolean((await globalVault.allKeys()).tavily?.trim())
                    if (!hasTavily) {
                      setWebSourcesActive(false)
                      setStatus(makeChatStatus(
                        "Add a Tavily key in Settings to activate web sources.",
                        "error",
                      ))
                    } else {
                      const nextState = !webSourcesActive
                      setWebSourcesActive(nextState)
                      if (nextState) {
                        setStatus(makeChatStatus("Web sources active: Assembly will query live web evidence during debate rounds.", "info"))
                      } else {
                        setStatus(makeChatStatus("Web sources deactivated.", "info"))
                      }
                    }
                  } catch (error) {
                    setWebSourcesActive(false)
                    setStatus(makeChatStatus(
                      error instanceof KeyChangeBlockedError || (desktopMode && error instanceof Error)
                        ? error.message
                        : vaultLocked
                          ? "Unlock your saved keys to activate web sources."
                          : "Add a Tavily key in Settings to activate web sources.",
                      "error",
                    ))
                  }
                }}
              >
                <Globe className="size-4" />
                <span>Web Sources</span>
                <span className="assembly-context-popover-item-badge">
                  {webSourcesActive ? "Active" : "Live"}
                </span>
              </button>
            </div>
          )}
        </div>

        <label htmlFor="research-question" className="sr-only">Research question</label>
        <textarea
          id="research-question"
          ref={textareaRef}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              if (!loading && (question.trim() || attachments.length > 0) && shownGate.level !== "BLOCKED") {
                void handleLaunch()
              }
            }
          }}
          placeholder={hasSession ? "Ask a follow-up question..." : "Ask anything..."}
          aria-describedby="question-status"
          className="assembly-composer-input resize-none"
          rows={1}
          maxLength={2000}
          required
        />

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowModelSettings(true)}
            className="assembly-composer-budget-btn"
            aria-label="Open model and role settings"
            aria-haspopup="dialog"
            title="Open model and role settings"
          >
            <SlidersHorizontal className="size-5 transition-colors" />
          </button>

          <div className="relative" ref={budgetMenuRef}>
            <button
              type="button"
              onClick={() => setShowBudgetDropdown((prev) => !prev)}
              className={`assembly-composer-budget-btn ${showBudgetDropdown ? "is-open" : ""}`}
              aria-label="Select investigation time budget"
              aria-expanded={showBudgetDropdown}
              title={`Time budget: ${minutes} mins`}
            >
              <Clock className="size-5 transition-colors" />
            </button>

            {showBudgetDropdown && (
              <div className="assembly-budget-dropdown" role="menu" aria-label="Choose time budget">
                <div className="assembly-budget-dropdown-header">Time Budget</div>
                {TIME_BUDGETS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="menuitem"
                    className={`assembly-budget-dropdown-item ${minutes === m ? "is-active" : ""}`}
                    onClick={() => {
                      setMinutes(m)
                      setShowBudgetDropdown(false)
                    }}
                  >
                    <Clock className="size-3.5 text-muted-foreground" />
                    <span>{m} mins</span>
                    {minutes === m && <Check className="size-3.5 ml-auto text-amber-400" />}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void handleLaunch()}
            disabled={loading || (!question.trim() && attachments.length === 0) || shownGate.level === "BLOCKED"}
            className="assembly-composer-run-pill shrink-0"
            aria-label={loading ? "Running" : "Start run"}
          >
            {loading ? (
              <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
            ) : (
              <span className="flex items-center gap-1.5">
                <Send className="size-3.5" />
                <span className="font-semibold text-xs tracking-wide uppercase">Run</span>
              </span>
            )}
          </button>
        </div>
      </div>

      <div className="assembly-chat-banners-stack space-y-3">
        {(vaultError || vaultWarning) && (
          <p role="alert" className="assembly-chat-warning-banner rounded-xl border px-3.5 py-2.5 text-xs font-medium text-warning leading-relaxed">
            {vaultError || vaultWarning}
          </p>
        )}

        {vaultLocked && (
          // The composer is docked while a session is open, so a tall prompt scrolls inside it.
          <div className={hasSession ? "max-h-[55dvh] overflow-y-auto" : undefined}>
            <VaultUnlock
              status={vaultStatus}
              onChange={async () => {
                await refreshKeys()
                if (!globalVault.isUnlocked()) return
                setStatus(null)
                textareaRef.current?.focus()
              }}
            />
          </div>
        )}

        {!vaultLocked && !vaultError && (shownGate.level === "BLOCKED" || staleQuota.length > 0) && (
          <div className="assembly-chat-warning-banner rounded-xl border px-3.5 py-2.5">
            {canRetryCachedPreflight ? (
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs font-medium text-warning leading-relaxed">
                  Current provider capacity is below the two-family minimum. Quota cooldowns may recover, so you can check availability again.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="retry-preflight"
                  onClick={() => {
                    setPreflightGate(null)
                    setStatus(makeChatStatus(
                      "The previous capacity verdict was cleared. Start the run again to check current availability.",
                      "info",
                    ))
                  }}
                >
                  Recheck availability
                </Button>
              </div>
            ) : staleQuota.length > 0 ? (
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs font-medium text-warning leading-relaxed">
                  The next investigation can&apos;t use {staleQuota.map((provider) => provider.id).join(", ")}, because
                  the recorded quota limits are out of date.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="use-stale-quota"
                  onClick={() => setStaleQuotaQuestion({ open: true, providers: staleQuota })}
                >
                  Use last-known quota metadata
                </Button>
              </div>
            ) : (
              <p className="text-xs font-medium text-warning leading-relaxed">
                Set up your provider keys in{" "}
                <Link href="/settings" className="underline underline-offset-2 font-semibold hover:opacity-80">
                  Settings
                </Link>{" "}
                to start an investigation. At least two distinct usable families with solver and critic coverage are required; three are recommended.
              </p>
            )}
          </div>
        )}

        {!vaultLocked && nextStaleQuota.length > 0 && (
          <div
            role="status"
            data-testid="stale-quota-accepted"
            className="assembly-chat-warning-banner flex flex-col gap-2 rounded-xl border px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="text-xs font-medium text-warning leading-relaxed">
              The next investigation uses outdated quota limits: {describeStaleQuota(nextStaleQuota)}.
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => {
                setAcceptedQuota(NOTHING_ACCEPTED)
                textareaRef.current?.focus()
              }}
            >
              Don&apos;t use them
            </Button>
          </div>
        )}

        {!vaultLocked && (!hasSession || shownGate.level !== "OK") && (
          <div
            data-testid="diversity-chip"
            className={`assembly-readiness-chip flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
              shownGate.level === "BLOCKED" ? "border-danger/30 bg-danger/10" : shownGate.level === "WARN" || nextStaleQuota.length > 0 ? "border-warning/30 bg-warning-subtle" : "border-success/30 bg-success-subtle/40"
            }`}
          >
            <span className="font-medium">
              {gateChipText(shownGate)}{nextStaleQuota.length > 0 && " (outdated limits)"}
            </span>
            {shownGate.level !== "OK" && <span className="text-muted-foreground">{shownGate.reasons[0]}</span>}
          </div>
        )}

        {catalogFailed && (
          <div>
            <ServerStatusBanner
              desktop={catalogFailureDesktop}
              url={catalogFailureDesktop ? desktopBackendUrl : env.apiUrl}
              onRetry={() => {
                setCatalogTick((t) => t + 1)
                if (desktopMode) void refreshKeys()
              }}
            />
          </div>
        )}
      </div>

      {status && <ChatStatusMessage status={status} />}
    </div>
  )

  return (
    <div className={`assembly-chat-page flex min-h-full flex-col bg-background ${hasSession ? "ag-chat-active" : ""}`}>
      {!isIntroComplete && !hasSession && (
        <div
          className="assembly-chat-loading-overlay is-active"
          onClick={() => {
            chatIntroHasPlayedInCurrentSession = true
            setIsIntroComplete(true)
          }}
        >
          <ChatIntroScene
            onAssembled={() => {
              chatIntroHasPlayedInCurrentSession = true
              setIsIntroComplete(true)
            }}
          />
        </div>
      )}

      {!hasSession ? (
        <main id="main-content" tabIndex={-1} className="assembly-chat-main flex w-full flex-1 flex-col justify-center">
          <div className={`assembly-chat-box-revealer ${isIntroComplete ? "is-revealed" : "is-hidden"}`}>
            <ChatGreetingHeadline isRevealed={isIntroComplete} />
            {composerSection}
          </div>
        </main>
      ) : (
        <div className="ag-workspace">
          <main id="main-content" tabIndex={-1} className="ag-chat-main">
            <div className="ag-chat-thread-scroll">
              <div className="ag-chat-thread-inner">
                <div className="ag-thread-session-bar">
                  <span>Investigation session · {renderedRuns.length} {renderedRuns.length === 1 ? "turn" : "turns"}</span>
                  <Link href="/history" className="ag-thread-history-link">
                    All runs
                  </Link>
                </div>

                {renderedRuns.map((entry, idx) => {
                  const turn = sessionTurns[idx]
                  const turnState = entry.state
                  const isTerminal = TERMINAL_RUN_STATUSES.has(turnState.status)
                  const isFailed = ["failed", "failed_partial", "interrupted", "unknown", "cancelled"].includes(turnState.status)
                  const stageIndex =
                    turnState.finalAnswer ||
                    turnState.status === "synthesizing" ||
                    turnState.status === "completing"
                      ? 3
                      : turnState.round > 0 || turnState.disagreements.length > 0
                        ? 2
                        : turnState.team.length > 0
                          ? 1
                          : 0
                  const activeStage = STAGES[Math.min(stageIndex, STAGES.length - 1)]
                  const isSelected = selectedRunId === entry.runId

                  return (
                    <section
                      key={entry.runId}
                      className={`ag-turn ${isSelected ? "is-selected" : ""}`}
                      onClick={() => setSelectedRunId(entry.runId)}
                      aria-label={`Turn ${idx + 1}: ${entry.question}`}
                    >
                      {/* User Question */}
                      <div className="ag-user-turn">
                        <div className="ag-user-bubble">
                          <p className="whitespace-pre-wrap break-words">{entry.question}</p>
                          <div className="ag-user-meta">
                            <span className="inline-flex items-center gap-1" title={`${turn.minutes}m time budget`}>
                              {turn.minutes}m
                              <Clock className="size-3 shrink-0" aria-hidden />
                            </span>
                            {turn.attachments.length > 0 && (
                              <span>· {turn.attachments.length} {turn.attachments.length === 1 ? "file" : "files"}</span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Assistant / Assembly Turn */}
                      <div className="ag-assistant-turn">
                        {!isTerminal && !turnState.finalAnswer && (
                          <div className="ag-live-card" data-testid="chat-live-progress">
                            <div className="ag-live-card-head">
                              <span className="inline-flex items-center gap-2 text-xs font-medium text-foreground">
                                <span className="ag-pulse-dot" aria-hidden />
                                {turnState.team.length > 0
                                  ? `Assembling with ${turnState.team.length} agents · ${activeStage}`
                                  : `Preparing team · ${activeStage}`}
                              </span>
                              <div className="flex items-center gap-2">
                                {turnState.timerSeconds !== null && (
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    {formatTurnClock(turnState.timerSeconds)} left
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setStoppingRunId(entry.runId)
                                    liveRun.stop(entry.runId, (runId) => ApiClient.cancelRun(runId))
                                  }}
                                  className="ag-stop-btn"
                                >
                                  <Square className="size-3" aria-hidden />
                                  {stoppingRunId === entry.runId ? "Stopping…" : "Stop"}
                                </button>
                              </div>
                            </div>
                            <div className="ag-live-stages" aria-label="Pipeline stage progress">
                              {STAGES.map((stage, sIdx) => (
                                <span
                                  key={stage}
                                  className="ag-live-stage"
                                  data-state={sIdx < stageIndex ? "done" : sIdx === stageIndex ? "active" : "todo"}
                                >
                                  {sIdx < stageIndex ? "✓ " : ""}{stage}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {isFailed && !turnState.finalAnswer && (
                          <div className="ag-turn-error" role="alert">
                            <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden />
                            <span>
                              {turnState.status === "cancelled"
                                ? "This run was stopped before synthesis completed."
                                : turnState.status === "failed_partial"
                                  ? `No usable solver completed before synthesis${
                                      (turnState.missingRoles?.length ?? 0) > 0
                                        ? ` (unavailable role(s): ${turnState.missingRoles?.join(", ")})`
                                        : ""
                                    }. Check keys or process trace on the right.`
                                  : "This run stopped before producing a final answer. Check keys or process trace on the right."}
                            </span>
                          </div>
                        )}

                        {turnState.finalAnswer && (
                          <FinalAnswer
                            state={turnState}
                            runId={entry.runId}
                            onCitationClick={(sourceNumber) => {
                              setSelectedRunId(entry.runId)
                              citationNonceRef.current += 1
                              setCitationRequest({
                                runId: entry.runId,
                                sourceNumber,
                                nonce: citationNonceRef.current,
                              })
                            }}
                          />
                        )}
                      </div>
                    </section>
                  )
                })}
                <div ref={threadEndRef} />
              </div>
            </div>

            <div className="ag-composer-footer-wrap">
              <div className="ag-composer-footer-inner">
                {composerSection}
              </div>
            </div>
          </main>

          <ProcessSidebar
            sessionKey={sessionId}
            activeRunId={selectedRunId}
            runs={renderedRuns}
            citationRequest={citationRequest}
          />
        </div>
      )}

      <StaleQuotaDialog
        {...staleQuotaQuestion}
        questionRef={textareaRef}
        onCancel={() => setStaleQuotaQuestion((question) => ({ ...question, open: false }))}
        onAccept={() => {
          setAcceptedQuota(acceptQuota(staleQuotaQuestion.providers))
          setStaleQuotaQuestion((question) => ({ ...question, open: false }))
        }}
      />

      <Dialog open={Boolean(pendingTierConfirmation)} onOpenChange={(open) => { if (!open) cancelTierConfirmation() }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{pendingTierConfirmation?.tier === pendingTierConfirmation?.requested ? "Confirm the updated investigation plan?" : "Use a smaller investigation plan?"}</DialogTitle>
            <DialogDescription>
              {pendingTierConfirmation?.explanation}
            </DialogDescription>
          </DialogHeader>
          {pendingTierConfirmation && (
            <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
              Your requested budget is <strong>{pendingTierConfirmation.requested} minutes</strong>.
              Available capacity supports <strong>{pendingTierConfirmation.tier} minutes</strong>.
              No investigation has started yet.
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={cancelTierConfirmation}>Cancel</Button>
            <Button
              disabled={!pendingTierConfirmation || loading}
              onClick={() => {
                const tier = pendingTierConfirmation?.tier
                setPendingTierConfirmation(null)
                if (tier) {
                  void handleLaunch(tier)
                }
              }}
            >
              Accept {pendingTierConfirmation?.tier ?? ""}-minute plan
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showModelSettings} onOpenChange={setShowModelSettings}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Models and roles</DialogTitle>
            <DialogDescription>
              Auto selection by default. Optional model overrides and role pins.
            </DialogDescription>
          </DialogHeader>
          <ModelPicker value={selection} onChange={setSelection} keyedProviderIds={enabledIds} keysLocked={vaultLocked} acceptedQuota={acceptedQuota} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowModelSettings(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default function Home() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-muted-foreground">Loading…</div>}>
      <ChatWorkspaceContent />
    </Suspense>
  )
}
