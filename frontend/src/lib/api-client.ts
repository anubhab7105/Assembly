import {
  acquireRunStreamTicket,
  desktopBackendRequest,
  isDesktopTauriRuntime,
  resolveDesktopApiUrl,
  sanitizeDesktopError,
} from "./desktop-auth"
import { env } from "./env"

/** Model catalog shapes (GET /api/catalog). */
export interface CatalogModel {
  id: string
  family: string
  roles: string[]
  scope: string
}

export interface CatalogProvider {
  id: string
  enabled: boolean
  limits_ready: boolean
  limits_issue?: string | null
  quota_source?: string | null
  quota_last_verified?: string | null
  quota_stale_after_days?: number
  /** Days since the last quota check, by the server's calendar. */
  quota_age_days?: number | null
  /** The old date is the only problem, so the user may accept these limits for one run. */
  stale_quota_overridable?: boolean
  key_url: string
  privacy_note?: string | null
  key_steps?: string[] | null
  key_notes?: string[] | null
  sensitive_signup?: string | null
  models: CatalogModel[]
}

export interface Catalog {
  providers: CatalogProvider[]
  families: string[]
  recommended_order?: string[]
  minimum_families?: number
  recommended_families?: number
  sensitive_signup_fallback?: string
}

/** Quota-metadata freshness shapes (GET /api/providers/freshness). */
export interface ProviderVerificationCapabilities {
  key_validation: boolean
  model_discovery: boolean
  quota_evidence: string
  observable_quota_fields: string[]
  manual_confirmation?: string | null
}

export interface FreshnessProvider {
  provider_id: string
  enabled: boolean
  state: string
  routable: boolean
  quota_source?: string | null
  quota_last_verified?: string | null
  stale_after_days: number
  expires_on?: string | null
  issue?: string | null
  capabilities: ProviderVerificationCapabilities
}

export interface FreshnessSchedulerStatus {
  running: boolean
  refresh_interval_hours: number
  refresh_jitter: number
  sweep_count: number
  last_sweep_at?: string | null
}

export interface FreshnessReport {
  checked_at: string
  /** Server calendar date the states were classified with (ISO date) —
   * the authoritative comparison date for expiry re-checks, never the
   * browser's local clock. Optional so older cached snapshots keep
   * rendering when it is absent. */
  classified_on?: string | null
  /** Absolute UTC instant (ISO 8601) of the server's first midnight
   * after the snapshot's classification date — the boundary at which
   * the backend's classification day flips past the classified day.
   * Derived from classified_on (not the request clock) and resolved
   * with the server's own timezone rules at the target instant
   * (DST-safe), so the panel compares a server-anchored clock against
   * this instant instead of re-deriving the boundary from a UTC
   * offset that can go stale across a DST transition. A response that
   * crossed the server's midnight mid-flight carries an
   * already-passed boundary, meaning "re-check now". Optional so older
   * cached snapshots keep rendering when it is absent (the component
   * falls back to an elapsed estimate). */
  next_midnight_utc?: string | null
  stale_providers: string[]
  providers: FreshnessProvider[]
  scheduler: FreshnessSchedulerStatus
}

export interface KeyMetadataVerification {
  checked_at: string
  provider_enabled: boolean
  model_catalog_checked: boolean
  models: Array<{
    id: string
    available: boolean | null
    context_tokens?: number | null
    output_tokens?: number | null
  }>
  observed_quotas: Array<{
    field: string
    value: number
    unit: string
    scope: string
    source: string
  }>
  unverified_fields: string[]
  quota_metadata_ready: boolean
  quota_metadata_issue?: string | null
  note: string
}

export interface KeyTestResult {
  status: "valid" | "rate_limited" | "invalid" | "model_unavailable" | "unreachable"
  message?: string
  availableModels?: string[]
  verification?: KeyMetadataVerification
}

interface KeyTestPayload {
  valid: boolean
  rate_limited: boolean
  error_code?: string | null
  message?: string | null
  available_models?: string[] | null
  verification?: KeyMetadataVerification | null
}

function toKeyTestResult(data: KeyTestPayload): KeyTestResult {
  const message = data.message ?? undefined
  const availableModels = data.available_models ?? undefined
  const verification = data.verification ?? undefined
  // Order matters: quota and model states ride on valid keys, so they
  // must win over the valid flag. Only an auth failure is "invalid".
  if (data.rate_limited)
    return { status: "rate_limited", message, availableModels, verification }
  if (data.error_code === "model_not_found")
    return { status: "model_unavailable", message, availableModels, verification }
  if (data.error_code === "unreachable")
    return { status: "unreachable", message, availableModels, verification }
  if (data.valid) return { status: "valid", message, availableModels, verification }
  return { status: "invalid", message, availableModels, verification }
}

export interface PreflightResult {
  feasible: boolean
  explanation?: string
  feasible_tier?: number
  requested_tier?: number
  downgraded?: boolean
  diversity?: import("./diversity-gate").DiversityGate
}

export interface UsageEntry {
  provider: string
  model: string
  count: number
  tokens: number
}

export interface ModelSelection {
  selected: string[]
  pins: Record<string, string>
}

export interface RunStreamEvent {
  event_type: string
  [key: string]: unknown
}

/** Left out of a normal request, so only a run whose user accepted old limits can ask for them. */
function staleQuotaField(providerIds: string[] = []) {
  return providerIds.length > 0 ? { stale_quota_override_provider_ids: providerIds } : {}
}

function createAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal)
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal)
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(createAbortError(signal))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        if (signal.aborted) {
          reject(createAbortError(signal))
          return
        }
        resolve(value)
      },
      (err) => {
        cleanup()
        reject(err)
      }
    )
  })
}

export class ApiClient {
  private static headers(extra: Record<string, string> = {}): Record<string, string> {
    return { "Content-Type": "application/json", ...extra }
  }

  private static async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const url = `${env.apiUrl}${endpoint}`
    const response = await fetch(url, {
      ...options,
      headers: { ...this.headers(), ...options.headers },
    })
    if (!response.ok) {
      throw new Error(`API Error: ${response.status} ${response.statusText}`)
    }
    return response.json() as Promise<T>
  }

  static catalog(): Promise<Catalog> {
    if (isDesktopTauriRuntime()) {
      return desktopBackendRequest<Catalog>({ op: "catalog" })
    }
    return this.request<Catalog>("/api/catalog")
  }

  /**
   * GET /api/providers/freshness — quota-metadata freshness + capabilities.
   * The optional signal cancels the underlying browser fetch. In the desktop
   * runtime the Tauri IPC request cannot be cancelled mid-flight (Rust owns
   * the HTTP call), so it is raced with the signal instead: the caller's
   * promise settles on abort while the late IPC completion is discarded by
   * the component's request-generation guard.
   */
  static async freshness(signal?: AbortSignal): Promise<FreshnessReport> {
    if (isDesktopTauriRuntime()) {
      // Check before initiating the IPC op: Rust owns the HTTP call and
      // cannot cancel it once started, so an already-aborted signal must
      // reject without ever calling desktopBackendRequest.
      throwIfAborted(signal)
      return raceWithAbort(
        desktopBackendRequest<FreshnessReport>({ op: "providers_freshness" }),
        signal,
      )
    }
    return this.request<FreshnessReport>("/api/providers/freshness", { signal })
  }

  static preflight(
    question: string,
    minutes: number,
    usage: UsageEntry[] = [],
    providerKeys: Record<string, string> = {},
    selection: ModelSelection = { selected: [], pins: {} },
    acceptedStaleQuota: string[] = [],
  ): Promise<PreflightResult> {
    const body = {
      question,
      time_budget_minutes: minutes,
      provider_keys: providerKeys,
      model_selection: selection,
      usage_snapshot: usage,
      ...staleQuotaField(acceptedStaleQuota),
    }
    if (isDesktopTauriRuntime()) {
      return desktopBackendRequest<PreflightResult>({ op: "preflight", body })
    }
    return this.request<PreflightResult>("/api/preflight", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  /** POST /api/run and stream SSE events to onEvent. Resolves on run.finished. */
  static async startRunStream(
    args: {
      question: string
      minutes: number
      confirmedTier: number
      providerKeys: Record<string, string>
      searchKeys?: Record<string, string>
      /** Desktop only: the backend adds the Tavily key from the OS keyring. */
      useSavedSearchKey?: boolean
      attachments?: Array<{ filename: string; media_type: string; content: string }>
      selection: ModelSelection
      usage: UsageEntry[]
      /** Providers whose outdated quota limits the user accepted for this run. */
      acceptedStaleQuota?: string[]
      signal?: AbortSignal
      /** Called right before the request, once the desktop app has its ticket. If it throws, nothing is sent. */
      beforeSend?: () => void
    },
    onEvent: (event: RunStreamEvent) => void
  ): Promise<{
    status: string
    usage: UsageEntry[]
    stage?: string
    errorCode?: string
    errorClass?: string
    message?: string
  }> {
    throwIfAborted(args.signal)
    let streamUrl = `${env.apiUrl}/api/run`
    const extraHeaders: Record<string, string> = {}
    let runTicket = ""
    if (isDesktopTauriRuntime()) {
      const grant = await raceWithAbort(acquireRunStreamTicket(), args.signal)
      throwIfAborted(args.signal)
      runTicket = grant.ticket
      streamUrl = `${grant.apiUrl}/api/run`
      extraHeaders["X-Assembly-Token"] = runTicket
    }
    args.beforeSend?.()
    const response = await fetch(streamUrl, {
      method: "POST",
      headers: this.headers(extraHeaders),
      body: JSON.stringify({
        question: args.question,
        time_budget_minutes: args.minutes,
        confirmed_tier: args.confirmedTier,
        provider_keys: args.providerKeys,
        // Omitted when no search key exists: the server then uses its own
        // key where allowed, else keyless sources.
        ...(args.searchKeys && Object.keys(args.searchKeys).length > 0
          ? { search_keys: args.searchKeys }
          : {}),
        ...(args.useSavedSearchKey ? { use_saved_search_key: true } : {}),
        ...(args.attachments?.length ? { attachments: args.attachments } : {}),
        model_selection: args.selection,
        usage_snapshot: args.usage,
        ...staleQuotaField(args.acceptedStaleQuota),
      }),
      signal: args.signal,
    })
    if (!response.ok || !response.body) {
      // Surface machine-readable server errors (e.g. blocked_no_usable_keys).
      let detail = `Run failed: ${response.status}`
      try {
        const data = (await response.json()) as { detail?: unknown; code?: unknown }
        if (typeof data.detail === "string" && data.detail) {
          detail = sanitizeDesktopError(data.detail, runTicket ? [runTicket] : [])
        }
      } catch {
        // Non-JSON error body: keep the status text.
      }
      throw new Error(sanitizeDesktopError(detail, runTicket ? [runTicket] : []))
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let status = "unknown"
    let usage: UsageEntry[] = []
    let finished = false
    let stage: string | undefined
    let errorCode: string | undefined
    let errorClass: string | undefined
    let message: string | undefined
    for (;;) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        // The run has ended: closing a stream that hangs here loses nothing.
        if (finished) return { done: true, value: undefined }
        throw error
      })
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split("\n\n")
      buffer = parts.pop() ?? ""
      for (const part of parts) {
        const lines = part.split("\n").filter((l) => l.startsWith("data: "))
        for (const line of lines) {
          const event = JSON.parse(line.slice(6))
          onEvent(event)
          if (event.event_type === "run.finished") {
            finished = true
            status = event.status ?? "unknown"
            usage = event.usage ?? []
            if (typeof event.stage === "string") stage = event.stage
            if (typeof event.error_code === "string") errorCode = event.error_code
            if (typeof event.error_class === "string") errorClass = event.error_class
            if (typeof event.message === "string") message = event.message
          }
        }
      }
    }
    if (!finished) {
      throw new Error(
        "Run stream closed without completion (no run.finished). Check your connection and try again."
      )
    }
    return { status, usage, stage, errorCode, errorClass, message }
  }

  /** Cancel a streamed run without closing its stream, so its last events still arrive. */
  static async cancelRun(runId: string): Promise<void> {
    if (isDesktopTauriRuntime()) {
      await desktopBackendRequest({ op: "run_cancel", run_id: runId })
      return
    }
    const response = await fetch(`${env.apiUrl}/api/run/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      headers: this.headers(),
    })
    if (!response.ok) throw new Error(`Cancel failed: ${response.status}`)
  }

  static async cancelExecution(id: string): Promise<{ status: string }> {
    if (isDesktopTauriRuntime()) {
      return desktopBackendRequest<{ status: string }>({
        op: "execution_cancel",
        execution_id: id,
      })
    }
    const data = await this.request<{ status: string }>(`/api/executions/${id}/cancel`, {
      method: "POST",
    })
    return data
  }

  static async testKey(provider: string, key: string): Promise<KeyTestResult> {
    try {
      const data = isDesktopTauriRuntime()
        ? await desktopBackendRequest<KeyTestPayload>({
            op: "keys_test",
            body: { provider, key },
          })
        : await this.request<KeyTestPayload>("/api/keys/test", {
            method: "POST",
            body: JSON.stringify({ provider, key }),
          })
      return toKeyTestResult(data)
    } catch (e: unknown) {
      // The endpoint's own per-IP limiter answers HTTP 429: provider quota,
      // never an invalid key. Anything else means we never got an answer.
      if (String((e as Error)?.message ?? e).includes("429"))
        return {
          status: "rate_limited",
          message: "Too many test attempts; wait a minute and try again.",
        }
      return { status: "unreachable", message: "Couldn't reach the server; try again." }
    }
  }

  /** Desktop only: the providers with a key in the OS keyring. The keys themselves never come back. */
  static async desktopKeyIds(): Promise<string[]> {
    const saved = await desktopBackendRequest<{ provider: string }[]>({ op: "keys_list" })
    return saved.map(({ provider }) => provider)
  }

  /** Desktop only: saves a key in the OS keyring. Null means that it was saved without a check. */
  static async saveDesktopKey(provider: string, key: string): Promise<KeyTestResult | null> {
    const { verification } = await desktopBackendRequest<{ verification?: KeyTestPayload | null }>({
      op: "keys_save",
      provider,
      key,
    })
    return verification ? toKeyTestResult(verification) : null
  }

  /** Desktop only: removes one key from the OS keyring. */
  static async deleteDesktopKey(provider: string): Promise<void> {
    await desktopBackendRequest({ op: "keys_delete", provider })
  }

  static async clearAllKeys(): Promise<void> {
    if (isDesktopTauriRuntime()) {
      await desktopBackendRequest<void>({ op: "keys_clear" })
      return
    }
    await this.request("/api/keys", { method: "DELETE" })
  }

  static async wakeup(): Promise<void> {
    try {
      const apiUrl = isDesktopTauriRuntime() ? await resolveDesktopApiUrl() : env.apiUrl
      const baseUrl = apiUrl.endsWith("/api") ? apiUrl.replace("/api", "") : apiUrl
      await fetch(`${baseUrl}/health`).catch(() => {})
    } catch {
      // Ignore
    }
  }
}
