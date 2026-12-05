"use client"

import React, { useState, useEffect, useRef } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { globalVault } from "@/lib/key-vault"
import { ApiClient, type Catalog, type UsageEntry, type RunStreamEvent } from "@/lib/api-client"
import { normalizeConfidenceLabel, normalizeDisagreement, resolveDisagreements, type SourceData } from "@/lib/events"
import { requiresCapacityConfirmation } from "@/lib/capacity-confirmation"
import { storage } from "@/lib/storage"
import { liveRun } from "@/lib/live-run"
import { env } from "@/lib/env"
import { ServerStatusBanner } from "@/components/server-status-banner"
import { evaluateGate, gateChipText, type DiversityGate } from "@/lib/diversity-gate"
import { failureMessage, isPresentableRun } from "@/lib/run-outcome"
import { makeChatStatus, type ChatStatus } from "@/lib/chat-status"
import { ModelPicker, type ModelSelection } from "@/components/model-picker"
import { Button } from "@/components/ui/button"
import { ChatStatusMessage } from "@/components/chat-status-message"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Send, Clock, SlidersHorizontal, X, FileText, Plus, Paperclip, Globe, Sparkles, Check } from "lucide-react"
import { ChatIntroScene } from "@/components/chat-intro-scene"

const TIME_BUDGETS = [3, 5, 10, 15]
const MAX_ATTACHMENTS = 5
const MAX_FILE_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 384 * 1024
const KEY_VERIFICATION_REFRESH_DEBOUNCE_MS = 250
const KEY_VERIFICATION_REFRESH_MIN_INTERVAL_MS = 60_000
const SUPPORTED_EXTENSIONS = new Set([
  "txt", "md", "csv", "json", "log", "py", "js", "jsx", "ts", "tsx",
  "html", "css", "yml", "yaml", "toml", "ini", "cfg", "conf", "xml",
  "sql", "sh", "ps1", "bat", "env.example",
])

type DraftAttachment = {
  id: string
  filename: string
  media_type: string
  content: string
  size: number
}

type VerifiedProviderModels = {
  keyFingerprint: string
  modelIds: string[]
}

async function fingerprintProviderKey(key: string): Promise<string> {
  const digest = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

let chatIntroHasPlayedInCurrentSession = false

function ChatGreetingHeadline({ isRevealed }: { isRevealed: boolean }) {
  const [phase, setPhase] = useState<"welcome" | "dissolving" | "assembled">("welcome")

  useEffect(() => {
    if (!isRevealed) return
    const dissolveTimer = setTimeout(() => {
      setPhase("dissolving")
    }, 2200)

    const assembledTimer = setTimeout(() => {
      setPhase("assembled")
    }, 3000)

    return () => {
      clearTimeout(dissolveTimer)
      clearTimeout(assembledTimer)
    }
  }, [isRevealed])

  return (
    <div className="assembly-chat-greeting-stage select-none" aria-live="polite">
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

export default function Home() {
  const router = useRouter()

  const [isIntroComplete, setIsIntroComplete] = useState(() => chatIntroHasPlayedInCurrentSession)
  const [question, setQuestion] = useState("")
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [minutes, setMinutes] = useState(5)
  const [pendingTierConfirmation, setPendingTierConfirmation] = useState<{ tier: number; requested: number; explanation: string } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<ChatStatus | null>(null)
  const [selection, setSelection] = useState<ModelSelection>({ selected: [], pins: {} })
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [catalogTick, setCatalogTick] = useState(0)
  const [showModelSettings, setShowModelSettings] = useState(false)
  const [enabledIds, setEnabledIds] = useState<string[]>([])
  const [runnableModelIds, setRunnableModelIds] = useState<string[]>([])
  const keyVerificationGeneration = useRef(0)
  const verifiedProviderModelsRef = useRef<Record<string, VerifiedProviderModels>>({})
  const lastKeyVerificationRefreshAtRef = useRef(0)
  const refreshKeysRef = useRef<(() => Promise<void>) | null>(null)
  const [preflightGate, setPreflightGate] = useState<{ signature: string; gate: DiversityGate } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [showContextPopover, setShowContextPopover] = useState(false)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const [showBudgetDropdown, setShowBudgetDropdown] = useState(false)
  const budgetMenuRef = useRef<HTMLDivElement>(null)
  const [webSourcesActive, setWebSourcesActive] = useState(false)

  useEffect(() => {
    const handleNewChat = () => {
      setQuestion("")
      setAttachments([])
      setStatus(null)
      setPreflightGate(null)
      setPendingTierConfirmation(null)
    }
    window.addEventListener("assembly:new-chat", handleNewChat)
    return () => window.removeEventListener("assembly:new-chat", handleNewChat)
  }, [])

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

  const gate = React.useMemo(() => {
    const enabled = new Set(enabledIds)
    const runnable = new Set(runnableModelIds)
    const unavailableSelectedModels = selection.selected.filter((modelId) => !runnable.has(modelId))
    const unavailablePinnedModels = Object.entries(selection.pins).filter(([role, modelId]) => {
      const compatible = catalog?.providers.some((provider) =>
        provider.models.some((model) => model.id === modelId && model.roles.includes(role)),
      ) ?? false
      return !runnable.has(modelId) || !compatible
        || (selection.selected.length > 0 && !selection.selected.includes(modelId))
    })
    const fams: string[] = []
    const rolesReady = new Set<string>()
    if (catalog) {
      for (const provider of catalog.providers) {
        if (!provider.enabled || !provider.limits_ready || !enabled.has(provider.id)) continue
        for (const model of provider.models) {
          if (!runnable.has(model.id)) continue
          if (selection.selected.length > 0 && !selection.selected.includes(model.id)) continue
          const coreRoles = ["solver", "critic"].filter((role) => model.roles.includes(role))
          if (coreRoles.length > 0 && !fams.includes(model.family)) fams.push(model.family)
          coreRoles.forEach((role) => rolesReady.add(role))
        }
      }
    }
    const runnableProviderCount = catalog?.providers.filter(
      (provider) => provider.enabled && provider.limits_ready
        && provider.models.some((model) => runnable.has(model.id)),
    ).length ?? 0
    const evaluatedGate = evaluateGate(fams, runnableProviderCount, [...rolesReady])
    const blockedReasons = [
      ...unavailablePinnedModels.map(([role, modelId]) =>
        `Pinned model "${modelId}" for role "${role}" is not verified as available for the saved provider key. Remove or replace this pin before starting an investigation.`,
      ),
      ...unavailableSelectedModels.map((modelId) =>
        `Selected model "${modelId}" is not verified as available for the saved provider key. Remove it from model selection before starting an investigation.`,
      ),
    ]
    if (blockedReasons.length > 0) {
      return { ...evaluatedGate, level: "BLOCKED" as const, reasons: blockedReasons }
    }
    return evaluatedGate
  }, [catalog, enabledIds, runnableModelIds, selection.selected, selection.pins])

  const gateSignature = JSON.stringify({
    enabledIds: [...enabledIds].sort(),
    runnableModelIds: [...runnableModelIds].sort(),
    selected: [...selection.selected].sort(),
    pins: selection.pins,
  })
  const preflightGateIsCurrent = preflightGate?.signature === gateSignature
  // The backend gate also includes live provider cooldowns, which the
  // browser-side catalog mirror cannot observe. Let the user clear a cached
  // backend BLOCKED verdict when the local key/model configuration is runnable.
  const canRetryCachedPreflight =
    preflightGateIsCurrent &&
    preflightGate?.gate.level === "BLOCKED" &&
    gate.level !== "BLOCKED"
  const pinnedModelsVerified = Object.entries(selection.pins).every(([role, modelId]) => {
    const compatible = catalog?.providers.some((provider) =>
      provider.models.some((model) => model.id === modelId && model.roles.includes(role)),
    ) ?? false
    return runnableModelIds.includes(modelId) && compatible
      && (selection.selected.length === 0 || selection.selected.includes(modelId))
  })
  const selectedModelsVerified = selection.selected.every((modelId) => runnableModelIds.includes(modelId))
    && pinnedModelsVerified
  const shownGate = !selectedModelsVerified
    ? gate
    : preflightGateIsCurrent ? preflightGate.gate : gate

  useEffect(() => {
    let refreshTimer: number | null = null

    const refreshKeys = async () => {
      lastKeyVerificationRefreshAtRef.current = Date.now()
      const generation = ++keyVerificationGeneration.current
      let keys: Record<string, string>
      try {
        keys = await globalVault.allKeys()
      } catch {
        if (generation === keyVerificationGeneration.current) {
          verifiedProviderModelsRef.current = {}
          setEnabledIds([])
          setRunnableModelIds([])
        }
        return
      }
      if (generation !== keyVerificationGeneration.current) return

      // Evict cached eligibility for changed/missing credentials before
      // making any provider checks. Only the same exact key may reuse a result.
      const keyFingerprints: Record<string, string> = {}
      await Promise.all(Object.entries(keys).map(async ([providerId, key]) => {
        if (providerId === "tavily" || !key?.trim()) return
        try {
          keyFingerprints[providerId] = await fingerprintProviderKey(key)
        } catch {
          // Fingerprint failure is fail-closed.
        }
      }))
      if (generation !== keyVerificationGeneration.current) return

      const matchingKeyCache = { ...verifiedProviderModelsRef.current }
      for (const [providerId, verified] of Object.entries(matchingKeyCache)) {
        if (keyFingerprints[providerId] !== verified.keyFingerprint) delete matchingKeyCache[providerId]
      }
      verifiedProviderModelsRef.current = matchingKeyCache
      setEnabledIds(Object.keys(matchingKeyCache))
      setRunnableModelIds(Object.values(matchingKeyCache).flatMap((item) => item.modelIds))

      let currentCatalog: Catalog
      try {
        currentCatalog = await ApiClient.catalog()
      } catch {
        if (generation === keyVerificationGeneration.current) {
          verifiedProviderModelsRef.current = {}
          setCatalog(null)
          setCatalogFailed(true)
          setEnabledIds([])
          setRunnableModelIds([])
        }
        return
      }
      if (generation !== keyVerificationGeneration.current) return
      setCatalog(currentCatalog)
      setCatalogFailed(false)

      // Catalogue changes can disable or remove a previously verified provider.
      const catalogByProvider = new Map(currentCatalog.providers.map((provider) => [provider.id, provider]))
      const catalogEligibleCache = { ...verifiedProviderModelsRef.current }
      for (const providerId of Object.keys(catalogEligibleCache)) {
        const provider = catalogByProvider.get(providerId)
        if (!provider?.enabled || !provider.limits_ready) delete catalogEligibleCache[providerId]
      }
      verifiedProviderModelsRef.current = catalogEligibleCache
      setEnabledIds(Object.keys(catalogEligibleCache))
      setRunnableModelIds(Object.values(catalogEligibleCache).flatMap((item) => item.modelIds))

      try {
        const checks = await Promise.all(currentCatalog.providers.map(async (provider) => {
          const key = keys[provider.id]
          const keyFingerprint = keyFingerprints[provider.id]
          if (!provider.enabled || !provider.limits_ready || !key?.trim() || !keyFingerprint) {
            return { providerId: provider.id, outcome: "unavailable" as const }
          }
          try {
            const result = await ApiClient.testKey(provider.id, key)
            if (result.status === "rate_limited" || result.status === "unreachable") {
              return { providerId: provider.id, keyFingerprint, outcome: "transient" as const }
            }
            const verification = result.verification
            if (
              !(result.status === "valid" || result.status === "model_unavailable")
              || !verification?.provider_enabled
              || !verification.quota_metadata_ready
            ) {
              return { providerId: provider.id, outcome: "unavailable" as const }
            }
            const available = new Set(
              verification.models.filter((model) => model.available === true).map((model) => model.id),
            )
            return {
              providerId: provider.id,
              keyFingerprint,
              outcome: "verified" as const,
              modelIds: provider.models.filter((model) => available.has(model.id)).map((model) => model.id),
            }
          } catch {
            return { providerId: provider.id, keyFingerprint, outcome: "transient" as const }
          }
        }))
        if (generation !== keyVerificationGeneration.current) return

        const nextVerified = { ...verifiedProviderModelsRef.current }
        for (const check of checks) {
          if (check.outcome === "verified") {
            if (check.modelIds.length > 0) {
              nextVerified[check.providerId] = {
                keyFingerprint: check.keyFingerprint,
                modelIds: check.modelIds,
              }
            } else {
              delete nextVerified[check.providerId]
            }
          } else if (check.outcome === "transient") {
            if (nextVerified[check.providerId]?.keyFingerprint !== check.keyFingerprint) {
              delete nextVerified[check.providerId]
            }
          } else {
            delete nextVerified[check.providerId]
          }
        }
        verifiedProviderModelsRef.current = nextVerified
        const ready = currentCatalog.providers.flatMap((provider) => {
          if (!provider.enabled || !provider.limits_ready) return []
          const verified = nextVerified[provider.id]
          if (!verified) return []
          const catalogIds = new Set(provider.models.map((model) => model.id))
          const modelIds = verified.modelIds.filter((modelId) => catalogIds.has(modelId))
          return modelIds.length > 0 ? [{ providerId: provider.id, modelIds }] : []
        })
        setEnabledIds(ready.map((item) => item.providerId))
        setRunnableModelIds(ready.flatMap((item) => item.modelIds))
        if (!keys.tavily?.trim()) setWebSourcesActive(false)
      } catch {
        if (generation === keyVerificationGeneration.current) {
          verifiedProviderModelsRef.current = {}
          setEnabledIds([])
          setRunnableModelIds([])
        }
      }
    }

    const runScheduledRefresh = () => {
      refreshTimer = null
      if (document.visibilityState !== "visible") return
      const remaining = KEY_VERIFICATION_REFRESH_MIN_INTERVAL_MS
        - (Date.now() - lastKeyVerificationRefreshAtRef.current)
      if (remaining > 0) {
        refreshTimer = window.setTimeout(runScheduledRefresh, remaining)
        return
      }
      void refreshKeys()
    }

    const scheduleRefresh = () => {
      if (document.visibilityState !== "visible") {
        if (refreshTimer !== null) window.clearTimeout(refreshTimer)
        refreshTimer = null
        return
      }
      if (refreshTimer !== null) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(runScheduledRefresh, KEY_VERIFICATION_REFRESH_DEBOUNCE_MS)
    }

    refreshKeysRef.current = refreshKeys
    void refreshKeys()
    // Coalesce focus + visibility events, ignore hidden tabs, and avoid
    // repeatedly probing every saved provider on quick tab switches.
    window.addEventListener("focus", scheduleRefresh)
    document.addEventListener("visibilitychange", scheduleRefresh)
    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer)
      keyVerificationGeneration.current += 1
      refreshKeysRef.current = null
      window.removeEventListener("focus", scheduleRefresh)
      document.removeEventListener("visibilitychange", scheduleRefresh)
    }
  }, [])

  // A catalog retry must also restore the saved-key/model verification state;
  // refreshing only the catalogue would leave both readiness lists empty.
  useEffect(() => {
    void refreshKeysRef.current?.()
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
        const content = await file.text()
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
      } catch {
        total -= file.size
        setStatus(makeChatStatus(`${file.name}: couldn't read this file.`, "warning"))
      }
    }
    if (accepted.length) {
      setAttachments((current) => [...current, ...accepted])
      setStatus(
        makeChatStatus(
          `${accepted.length} file${accepted.length === 1 ? "" : "s"} ready. File contents remain in memory for this investigation.`,
          "info",
        ),
      )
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
    // Run state hoisted above try: the catch block persists a cancelled
    // record on mid-stream failure, so it must see these bindings.
    let finalAnswer = ""
    let consensus: number | null = null
    let confidence: "High" | "Moderate" | "Low" | null = null
    let agentCount: number | null = null
    let providers: string[] = []
    let debateRounds: number | null = null
    let tokens: number | null = null
    let elapsedSeconds: number | null = null
    let verification: {
      agents?: number
      families?: number
      rounds?: number
      disagreements_resolved?: number
      sources_verified?: number
    } | null = null
    let disagreements: Array<{ id: string; agent_id: string; issue: string; resolved?: boolean }> = []
    let sources: SourceData[] = []
    let streamStarted = false
    let actualTier = minutes
    const runId = `local-${Date.now()}`
    const questionForRun = question.trim() || "Analyze the attached files and summarize their key contents, important claims, and uncertainties."
    try {
      const keys = await globalVault.allKeys()
      // The Tavily search key travels separately; it is never a model key.
      const { tavily, ...providerKeys } = keys
      const searchKeys = (webSourcesActive && tavily) ? { tavily } : undefined
      const usage: UsageEntry[] = await storage.getUsage()
      const requestedTier = minutes
      const preflight = await ApiClient.preflight(
        questionForRun,
        requestedTier,
        usage,
        providerKeys,
        { selected: selection.selected, pins: selection.pins },
      )
      if (preflight.diversity) {
        setPreflightGate({ signature: gateSignature, gate: preflight.diversity })
      }
      if (!preflight.feasible) {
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
      actualTier = effectiveTier
      setMinutes(effectiveTier)
      setPendingTierConfirmation(null)
      setStatus(makeChatStatus("Running team… (streaming)", "progress"))
      const historyAttachments = attachments.map(({ filename, media_type, size }) => ({
        filename,
        media_type: media_type && media_type.length <= 100 ? media_type : "text/plain",
        size_bytes: size,
      }))
      // History is best-effort: blocked or full browser storage must not
      // prevent the in-memory investigation and its SSE stream from starting.
      try {
        await storage.saveHistory({
          id: runId,
          question: questionForRun,
          answer: "",
          status: "running",
          created_at: new Date().toISOString(),
          minutes: effectiveTier,
          attachments: historyAttachments,
          sources: [],
        })
      } catch {
        // The live run can still proceed without a reload-recovery marker.
      }
      const signal = liveRun.begin(runId, questionForRun, effectiveTier, historyAttachments)
      const runPromise = ApiClient.startRunStream(
        {
          question: questionForRun,
          minutes: requestedTier,
          confirmedTier: effectiveTier,
          providerKeys,
          searchKeys,
          attachments: attachments.map(({ filename, media_type, content }) => ({ filename, media_type, content })),
          selection: { selected: selection.selected, pins: selection.pins },
          usage,
          signal,
        },
        (event: RunStreamEvent) => {
          const eventData = event.data as {
            answer?: string
            consensus_score?: number
            confidence_label?: "High" | "Moderate" | "Low"
            agent_count?: number
            providers_used?: string[]
            debate_rounds?: number
            tokens_used?: number
            elapsed_seconds?: number
            sources?: SourceData[]
            verification?: {
              agents?: number
              families?: number
              rounds?: number
              disagreements_total?: number
              disagreements_resolved?: number
              sources_verified?: number
            }
          } | undefined
          // The backend emits run.started only after accepting and registering
          // the request; validation/capacity rejections never reach this point.
          if (event.event_type === "run.started") streamStarted = true
          liveRun.append(runId, event)
          const eventRecord = event.data && typeof event.data === "object"
            ? event.data as Record<string, unknown>
            : null
          if (event.event_type === "source.found" && eventRecord &&
              typeof eventRecord.url === "string") {
            sources = [...sources, {
              ...(typeof eventRecord.id === "string" ? { id: eventRecord.id } : {}),
              url: eventRecord.url,
              ...(typeof eventRecord.title === "string" ? { title: eventRecord.title } : {}),
              ...(typeof eventRecord.snippet === "string" ? { snippet: eventRecord.snippet } : {}),
            }].slice(-100)
          }
          if (event.event_type === "source.verified" && eventRecord &&
              typeof eventRecord.url === "string") {
            sources = sources.map((source) =>
              source.url === eventRecord.url ||
              (typeof eventRecord.id === "string" && source.id === eventRecord.id)
                ? { ...source, verified: true }
                : source,
            )
          }
          if (event.event_type === "disagreement.opened" && eventRecord) {
            const item = normalizeDisagreement(eventRecord)
            if (item) disagreements = [...disagreements, item]
          }
          if (event.event_type === "disagreement.resolved" && eventRecord) {
            disagreements = resolveDisagreements(disagreements, eventRecord)
          }
          if (event.event_type === "execution.completed") {
            finalAnswer = eventData?.answer ?? ""
            consensus = eventData?.consensus_score ?? null
            confidence = normalizeConfidenceLabel(eventData?.confidence_label)
            agentCount = eventData?.agent_count ?? null
            providers = eventData?.providers_used ?? []
            verification = eventData?.verification ?? null
            debateRounds = eventData?.debate_rounds ?? eventData?.verification?.rounds ?? null
            tokens = eventData?.tokens_used ?? null
            elapsedSeconds = eventData?.elapsed_seconds ?? null
            if (Array.isArray(eventData?.sources)) {
              const previousSourcesByUrl = new Map(sources.map((source) => [source.url, source]))
              sources = eventData.sources.map((source, index) => {
                const previous = previousSourcesByUrl.get(source.url)
                return {
                  ...source,
                  id: source.id || previous?.id || `source-${index + 1}`,
                  ...(source.verified === undefined && previous?.verified !== undefined
                    ? { verified: previous.verified }
                    : {}),
                }
              })
            }
          }
          if (event.event_type === "run.finished" && Array.isArray(event.usage)) {
            void storage.setUsage(event.usage as UsageEntry[])
          }
        },
      )
      // The request now owns the live SSE stream. Navigate without waiting for
      // completion; the execution view subscribes to this same browser-owned run.
      router.push(`/executions?id=${runId}`)
      const result = await runPromise
      // Explicit terminal handling: only a completed run with a non-empty
      // final answer is presentable. Failed/incomplete runs keep their
      // failure history but never navigate to the active-run screen.
      if (!isPresentableRun({ status: result.status, finalAnswer })) {
        const failedStatus = result.status === "completed" ? "failed" : result.status
        const outcomeMessage = failureMessage({
          status: failedStatus,
          stage: result.stage,
          errorCode: result.errorCode,
        })
        if (failedStatus === "failed") liveRun.failOutcome(runId, outcomeMessage)
        await storage.saveHistory({
          id: runId,
          question: questionForRun,
          answer: finalAnswer,
          status: failedStatus,
          created_at: new Date().toISOString(),
          minutes: effectiveTier,
          consensus,
          confidence,
          agentCount,
          providers,
          debateRounds,
          tokens,
          elapsedSeconds,
          disagreements,
          sources,
          attachments: attachments.map(({ filename, media_type, size }) => ({
            filename,
            media_type: media_type && media_type.length <= 100 ? media_type : "text/plain",
            size_bytes: size,
          })),
        })
        liveRun.clear(runId)
        setStatus(makeChatStatus(outcomeMessage, "error"))
        setLoading(false)
        return
      }
      await storage.saveHistory({
        id: runId,
        question: questionForRun,
        answer: finalAnswer,
        status: result.status,
        created_at: new Date().toISOString(),
        minutes: effectiveTier,
        consensus,
        confidence,
        agentCount,
        providers,
        debateRounds,
        tokens,
        elapsedSeconds,
        verification: verification ?? undefined,
        disagreements,
        sources,
        attachments: attachments.map(({ filename, media_type, size }) => ({
          filename,
          media_type: media_type && media_type.length <= 100 ? media_type : "text/plain",
          size_bytes: size,
        })),
      })
      liveRun.clear(runId)
    } catch (err) {
      // Mid-stream failures (abort vs. broken stream) keep distinct states:
      // a user abort is cancelled; a stream that dies without run.finished
      // is a failure, never a silent empty run. Pre-stream rejections (no
      // run started) only show the error.
      const message = err instanceof Error ? err.message : "Run failed"
      const aborted =
        (err instanceof DOMException && err.name === "AbortError") ||
        /abort/i.test(message)
      liveRun.fail(runId, message)
      if (streamStarted) {
        try {
          await storage.saveHistory({
            id: runId,
            question: questionForRun,
            answer: finalAnswer,
            status: aborted ? "cancelled" : "failed",
            created_at: new Date().toISOString(),
            minutes: actualTier,
            consensus,
            confidence,
            agentCount,
            providers,
            debateRounds,
            tokens,
            elapsedSeconds,
            disagreements,
            sources,
            attachments: attachments.map(({ filename, media_type, size }) => ({
              filename,
              media_type: media_type && media_type.length <= 100 ? media_type : "text/plain",
              size_bytes: size,
            })),
          })
        } catch {
          // Storage failure must not hide the original error.
        }
      }
      liveRun.clear(runId)
      setPendingTierConfirmation(null)
      setStatus(makeChatStatus(message, "error"))
      setLoading(false)
    }
  }

  // Warn before a refresh/tab-close kills a running team (the server
  // cancels the run on disconnect; there is no resume for web runs).
  useEffect(() => {
    if (!loading) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [loading])

  return (
    <div className="assembly-chat-page flex min-h-screen flex-col bg-background">
      <main id="main-content" tabIndex={-1} className="assembly-chat-main flex w-full flex-1 flex-col justify-center">
        {/* Phase 1: Dedicated Loading Screen with ThreeUI Intro Pop Animation */}
        {!isIntroComplete && (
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

        <div className={`assembly-chat-box-revealer ${isIntroComplete ? "is-revealed" : "is-hidden"}`}>
          <ChatGreetingHeadline isRevealed={isIntroComplete} />

          <div className="assembly-chat-form-stack space-y-3">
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
            {/* Left: Plus context button with Cursor-style "Add Context" menu */}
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
                        const keys = await globalVault.allKeys()
                        const hasTavily = Boolean(keys.tavily?.trim())
                        if (!hasTavily) {
                          setWebSourcesActive(false)
                          setStatus(makeChatStatus("Add a Tavily key in Settings to activate web sources.", "error"))
                        } else {
                          const nextState = !webSourcesActive
                          setWebSourcesActive(nextState)
                          if (nextState) {
                            setStatus(makeChatStatus("Web sources active: Assembly will query live web evidence during debate rounds.", "info"))
                          } else {
                            setStatus(makeChatStatus("Web sources deactivated.", "info"))
                          }
                        }
                      } catch {
                        setWebSourcesActive(false)
                        setStatus(makeChatStatus("Add a Tavily key in Settings to activate web sources.", "error"))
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

            {/* Middle: Seamless input field matching Image 2 */}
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
                    handleLaunch()
                  }
                }
              }}
              placeholder="Ask anything..."
              aria-describedby="question-status"
              className="assembly-composer-input resize-none"
              rows={1}
              maxLength={2000}
              required
            />

            {/* Right: Actions group (Model settings + Time Budget Dropdown button + Run pill button) */}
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
                onClick={() => handleLaunch()}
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
            {shownGate.level === "BLOCKED" && (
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

            <div
              data-testid="diversity-chip"
              className={`assembly-readiness-chip flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                shownGate.level === "OK" ? "border-success/30 bg-success-subtle/40" : shownGate.level === "WARN" ? "border-warning/30 bg-warning-subtle" : "border-danger/30 bg-danger/10"
              }`}
            >
              <span className="font-medium">{gateChipText(shownGate)}</span>
              {shownGate.level !== "OK" && <span className="text-muted-foreground">{shownGate.reasons[0]}</span>}
            </div>

            {catalogFailed && (
              <div>
                <ServerStatusBanner url={env.apiUrl} onRetry={() => setCatalogTick((t) => t + 1)} />
              </div>
            )}
          </div>

          {status && (
            <ChatStatusMessage status={status} />
          )}
        </div>
      </div>
      </main>

      <Dialog open={Boolean(pendingTierConfirmation)} onOpenChange={(open) => { if (!open) setPendingTierConfirmation(null) }}>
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
            <Button variant="outline" onClick={() => setPendingTierConfirmation(null)}>Cancel</Button>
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
          <ModelPicker value={selection} onChange={setSelection} keyedProviderIds={enabledIds} runnableModelIds={runnableModelIds} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowModelSettings(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  )
}
