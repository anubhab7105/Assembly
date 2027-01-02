import {
  boundClaimAssessments,
  hasPhase3Verification,
  normalizeClaimAssessments,
  normalizeVerificationSummary,
  type ActivityFeedEntry,
  type ClaimAssessmentData,
  type SourceData,
  type VerificationSummaryData,
} from "./events"
import {
  normalizeConsensusMetrics,
  normalizeCritiqueActivityList,
  type ConsensusMetrics,
  type CritiqueActivity,
} from "./run-metrics"
import {
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
} from "./attachments"
import {
  calculateBackupSerializedBytes,
  isAssemblyBackupEnvelope,
  MAX_ANSWER_CHARS,
  MAX_BACKUP_EXPORT_BYTES,
  MAX_BACKUP_IMPORT_BYTES,
  MAX_BACKUP_IMPORT_MIB,
  MAX_HISTORY,
  MAX_HISTORY_FILE_SIZE,
  MAX_QUESTION_CHARS,
  MAX_USAGE,
  serializeAssemblyBackup,
} from "./history-file-limits"
import { normalizeStaleQuota, type StaleQuotaUse } from "./stale-quota"

function notifyHistoryChange() {
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function"
  ) {
    window.dispatchEvent(new Event("assembly:history-change"))
  }
}

/**
 * StorageService: client-owned history, settings and daily usage.
 *
 * Web mode stores nothing server-side, so the browser owns history.
 * - BrowserStorage: IndexedDB with localStorage fallback.
 * - DesktopStorage: same browser-side store for UI settings/history; the
 *   local backend separately persists executions in SQLite and keys in the
 *   OS keyring. Do not treat SQLite as this service's source of truth.
 */

export interface HistoryTeamMember {
  id: string
  role: string
  model_family: string
  state: "idle" | "working" | "done" | "failed-replaced"
  activity: string
}

export interface HistoryRecord {
  id: string
  sessionId?: string
  question: string
  answer: string
  status: string
  created_at: string
  minutes: number
  consensus?: number | null
  confidence?: "High" | "Moderate" | "Low" | null
  agentCount?: number | null
  providers?: string[]
  debateRounds?: number | null
  tokens?: number | null
  elapsedSeconds?: number | null
  /** Distinct model families used by the completed team, when known. */
  modelFamilies?: string[]
  /** Verification summary captured by the orchestrator when the run completed. */
  verification?: VerificationSummaryData
  /** Bounded claim-source assessments captured when the run completed; omitted for legacy histories. */
  claimAssessments?: ClaimAssessmentData[]
  /** Backend consensus values from the final evaluation; omitted when not recorded. */
  consensusMetrics?: ConsensusMetrics
  /** Critique calls per round. `[]` means none ran; omitted when not recorded. */
  critiqueActivity?: CritiqueActivity[]
  /** Disagreements captured during the live run; omitted for legacy histories. */
  disagreements?: Array<{ id: string; agent_id: string; issue: string; resolved?: boolean }>
  /** Final cited sources, retained for reopening a completed investigation. */
  sources?: SourceData[]
  /** All search sources retrieved during research (including uncited ones). */
  retrievedSources?: SourceData[]
  /** Team snapshot captured for this run's details inspector. */
  team?: HistoryTeamMember[]
  /** Event log entries captured during this run (capped at 50). */
  feed?: ActivityFeedEntry[]
  /** Display-only metadata; file content is deliberately never persisted. */
  attachments?: Array<{ filename: string; media_type: string; size_bytes: number }>
  /** True when at least one solver succeeded but another planned role failed. */
  degraded?: boolean
  /** Planned roles that failed or did not contribute to the final answer. */
  missingRoles?: string[]
  /** Sanitized degradation warnings emitted for the run. */
  warnings?: string[]
  /** Providers this run used with outdated quota limits, after the user accepted them. */
  staleQuota?: StaleQuotaUse[]
}

export interface UsageRecord {
  provider: string
  model: string
  count: number
  tokens: number
}

/** What an import does to the saved history, counted in runs of the imported file. */
export interface ImportSummary {
  /** Runs that are not saved yet. */
  added: number
  /** Saved runs that the file's copy replaces. */
  replaced: number
  /** Saved runs that stay, because the file only has an unfinished copy. */
  kept: number
  /** New runs beyond the ``MAX_HISTORY`` limit. */
  leftOut: number
  /** New and saved runs that lose their metrics because there is no room for them. */
  metricsRemoved: number
  /** Usage totals of the file beyond the ``MAX_USAGE`` limit. */
  usageLeftOut: number
}

export type ConfirmImport = (summary: ImportSummary) => Promise<boolean>

export interface StorageService {
  listHistory(): Promise<HistoryRecord[]>
  getHistory(id: string): Promise<HistoryRecord | null>
  saveHistory(record: HistoryRecord): Promise<void>
  deleteHistory(id: string): Promise<void>
  clearHistory(): Promise<void>
  getSetting(key: string): Promise<string | null>
  setSetting(key: string, value: string): Promise<void>
  getUsage(): Promise<UsageRecord[]>
  setUsage(entries: UsageRecord[]): Promise<void>
  /**
   * Persist usage only if stored usage still matches expectedBaseline.
   * Returns true when written and false when concurrent changes superseded it.
   */
  setUsageIfUnchanged?(entries: UsageRecord[], expectedBaseline: UsageRecord[]): Promise<boolean>
  /**
   * Atomically prepend a feed entry to an existing history record if it still exists.
   * Returns true when persisted and false when the record is missing or already has the entry.
   */
  appendHistoryFeedEntry?(id: string, entry: ActivityFeedEntry): Promise<boolean>
  exportJSON(): Promise<string>
  /**
   * Validate a history export and merge it. ``confirm`` is asked before anything
   * is written. Resolves to what was merged, or null when it was declined.
   */
  importJSON(text: string, confirm?: ConfirmImport): Promise<ImportSummary | null>
}

const DB_NAME = "assembly"
const STORE = "kv"
const HISTORY_LOCK_NAME = "assembly:history-lock"
const HISTORY_LOCK_TTL_MS = 10_000
const HISTORY_LOCK_MAX_WAIT_MS = 5_000
const HISTORY_LOCK_TOKEN_LENGTH = 36
const HISTORY_LOCK_EXPIRY_LENGTH = 16

function serializeLease(token: string, expiresAt: number): string {
  const fixedToken = token.slice(0, HISTORY_LOCK_TOKEN_LENGTH).padEnd(HISTORY_LOCK_TOKEN_LENGTH, "_")
  const fixedExpiry = String(Math.max(0, Math.floor(expiresAt)))
    .slice(-HISTORY_LOCK_EXPIRY_LENGTH)
    .padStart(HISTORY_LOCK_EXPIRY_LENGTH, "0")
  return JSON.stringify({ token: fixedToken, expiresAt: fixedExpiry })
}

const HISTORY_LOCK_RELEASED_VALUE = serializeLease("", 0)

function isQuotaExceededError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "QuotaExceededError" || error.name === "NS_ERROR_DOM_QUOTA_REACHED")
  )
}

// Shared across all storage instances in this JS realm so listHistory() waits
// for in-flight saves and concurrent callers serialize even without Web Locks.
let sharedHistoryLock: Promise<void> = Promise.resolve()

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createLockToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function getLocalStorageSafely(): Storage | null {
  try {
    if (typeof window === "undefined") return null
    return window.localStorage ?? null
  } catch {
    return null
  }
}

function isLeaseExpired(raw: string | null, now: number): boolean {
  if (!raw) return true
  try {
    const parsed = JSON.parse(raw) as { expiresAt?: unknown }
    const expiry =
      typeof parsed.expiresAt === "number"
        ? parsed.expiresAt
        : typeof parsed.expiresAt === "string" && /^\d+$/.test(parsed.expiresAt)
          ? Number(parsed.expiresAt)
          : NaN
    return !Number.isFinite(expiry) || expiry <= now
  } catch {
    return true
  }
}

type CrossTabLockState = {
  acquired: boolean
  error?: Error
}

/**
 * Best-effort cooperative lease stored in localStorage when Web Locks is
 * unavailable. Uses a fixed-width reusable slot overwritten on release so a
 * quota-full store can still coordinate deletes and smaller saves. Limitation:
 * if a tab pauses or stalls past HISTORY_LOCK_TTL_MS, another tab can treat
 * the lease as expired and take over. Callers must only use non-transactional
 * localStorage mutations when `lockState.acquired` is true.
 */
async function withLocalStorageHistoryLock<T>(
  operation: (lockState: CrossTabLockState) => Promise<T>,
): Promise<T> {
  const local = getLocalStorageSafely()
  if (!local) return operation({ acquired: true })

  const token = createLockToken()
  const fixedToken = token.slice(0, HISTORY_LOCK_TOKEN_LENGTH).padEnd(HISTORY_LOCK_TOKEN_LENGTH, "_")
  const deadline = Date.now() + HISTORY_LOCK_MAX_WAIT_MS
  let acquired = false
  let lockError: Error | undefined

  while (Date.now() < deadline) {
    try {
      const current = local.getItem(HISTORY_LOCK_NAME)
      if (isLeaseExpired(current, Date.now())) {
        const lease = serializeLease(fixedToken, Date.now() + HISTORY_LOCK_TTL_MS)
        local.setItem(HISTORY_LOCK_NAME, lease)
        // Brief re-check reduces simultaneous-write collisions across tabs.
        await delay(10 + Math.floor(Math.random() * 15))
        const confirmed = local.getItem(HISTORY_LOCK_NAME)
        if (confirmed === lease) {
          acquired = true
          break
        }
        continue
      }
    } catch (error) {
      // Blocked or full localStorage must not prevent IndexedDB transactions,
      // but non-transactional localStorage fallback mutations must not proceed unlocked.
      lockError = error instanceof Error ? error : new Error("localStorage history lock is unavailable.")
      break
    }
    await delay(15 + Math.floor(Math.random() * 20))
  }

  if (!acquired && !lockError) {
    lockError = new Error("Timed out waiting for another tab to release the history lock.")
  }

  try {
    return await operation({ acquired, error: lockError })
  } finally {
    if (acquired) {
      try {
        const raw = local.getItem(HISTORY_LOCK_NAME)
        if (raw) {
          const parsed = JSON.parse(raw) as { token?: unknown }
          if (parsed.token === fixedToken) {
            // Overwrite with a same-width expired slot rather than removing the key
            // so capacity remains reserved for later deletes or smaller saves.
            local.setItem(HISTORY_LOCK_NAME, HISTORY_LOCK_RELEASED_VALUE)
          }
        }
      } catch {
        // Best-effort lease release; expiresAt clears stale locks.
      }
    }
  }
}

async function withCrossTabHistoryLock<T>(
  operation: (lockState: CrossTabLockState) => Promise<T>,
): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined
  if (locks && typeof locks.request === "function") {
    return (await locks.request(
      HISTORY_LOCK_NAME,
      { mode: "exclusive" },
      async () => operation({ acquired: true }),
    )) as T
  }
  return withLocalStorageHistoryLock(operation)
}

function assertLocalStorageLock(operation: string, lockState: CrossTabLockState): void {
  if (!lockState.acquired) {
    const message = isQuotaExceededError(lockState.error)
      ? "Browser storage is full, so the history lock couldn't be saved. Free some browser storage and try again."
      : undefined
    throw storageError(
      operation,
      lockState.error ?? new Error("Timed out waiting for another tab to release the history lock."),
      message,
    )
  }
}

/**
 * Run a read-modify-write against IndexedDB in a single readwrite transaction
 * so tabs are serialized by IndexedDB itself even when Web Locks is absent.
 * Avoids `await` inside the open transaction so it cannot auto-commit early.
 */
async function idbReadWriteKeys<T>(
  keys: readonly string[],
  apply: (
    values: Record<string, unknown>,
    store: IDBObjectStore,
  ) => { write?: Array<[string, unknown]>; result: T },
): Promise<T> {
  const db = await idb()
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      let tx: IDBTransaction
      let result!: T
      const fail = (error: unknown) => {
        if (!settled) {
          settled = true
          reject(error)
        }
      }
      try {
        tx = db.transaction(STORE, "readwrite")
        const store = tx.objectStore(STORE)
        const values: Record<string, unknown> = {}
        let remaining = keys.length
        const finishReads = () => {
          let outcome: { write?: Array<[string, unknown]>; result: T }
          try {
            outcome = apply(values, store)
          } catch (error) {
            try {
              tx.abort?.()
            } catch {
              // Ignore abort errors on mock transactions.
            }
            fail(error)
            return
          }
          result = outcome.result
          const writes = outcome.write ?? []
          if (writes.length === 0) {
            if (!settled) {
              settled = true
              resolve(result)
            }
            return
          }
          for (const [key, value] of writes) {
            store.put(value, key)
          }
        }
        tx.oncomplete = () => {
          if (!settled) {
            settled = true
            resolve(result)
          }
        }
        tx.onerror = () => fail(tx.error ?? new Error("IndexedDB transaction failed"))
        tx.onabort = () => fail(tx.error ?? new Error("IndexedDB transaction aborted"))
        if (remaining === 0) {
          finishReads()
          return
        }
        for (const key of keys) {
          const rq = store.get(key)
          rq.onsuccess = () => {
            values[key] = rq.result ?? null
            remaining -= 1
            if (remaining === 0) finishReads()
          }
          rq.onerror = () => fail(rq.error ?? new Error("IndexedDB read failed"))
        }
      } catch (error) {
        fail(error)
      }
    })
  } finally {
    db.close?.()
  }
}

export class StorageError extends Error {
  constructor(operation: string, message?: string) {
    super(
      message ??
        `Couldn't ${operation} on this device: browser storage is unavailable or full. Your existing saved data was not intentionally replaced.`,
    )
    this.name = "StorageError"
  }
}

/** An import failed halfway, and the saved data could not be put back. */
class RollbackError extends StorageError {
  constructor() {
    super("import history")
    this.message = "Import failed and storage rollback could not be confirmed. Do not clear site data; retry after freeing browser storage."
  }
}

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"))
      return
    }
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"))
  })
}

function storageError(operation: string, cause: unknown, message?: string): StorageError {
  const error = new StorageError(operation, message)
  if (cause instanceof Error) error.cause = cause
  return error
}

async function idbRead<T>(key: string): Promise<T | null> {
  const db = await idb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly")
    const rq = tx.objectStore(STORE).get(key)
    rq.onsuccess = () => resolve((rq.result as T) ?? null)
    rq.onerror = () => reject(rq.error ?? new Error("IndexedDB read failed"))
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB read aborted"))
  })
}

/**
 * Whether IndexedDB can still be read. Reads prefer it, so a change made only
 * in localStorage would then stay hidden behind the older value.
 */
function idbReadable(key: string): Promise<boolean> {
  return idbRead(key).then(() => true, () => false)
}

async function idbGet<T>(key: string, requireFallback = false): Promise<T | null> {
  let idbError: unknown
  try {
    return await idbRead<T>(key)
  } catch (error) {
    idbError = error
  }

  try {
    if (typeof window === "undefined") throw new Error("Browser storage is unavailable")
    const raw = window.localStorage.getItem(`assembly:${key}`)
    if (raw === null) {
      if (requireFallback) throw new Error(`No localStorage fallback exists for ${key}`)
      return null
    }
    return JSON.parse(raw) as T
  } catch (fallbackError) {
    // Both stores failed or no fallback exists. Don't turn an unreadable
    // history store into a successful empty read that could hide saved data.
    const error = storageError("read saved data", fallbackError)
    error.cause = idbError
    throw error
  }
}

async function idbSet(
  key: string,
  value: unknown,
  beforeLocalFallback?: () => void,
): Promise<void> {
  try {
    const db = await idb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite")
      tx.objectStore(STORE).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"))
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"))
    })
    return
  } catch (idbError) {
    if (await idbReadable(key)) throw storageError("save data", idbError)
    beforeLocalFallback?.()
    try {
      if (typeof window === "undefined") throw new Error("Browser storage is unavailable")
      window.localStorage.setItem(`assembly:${key}`, JSON.stringify(value))
      return
    } catch (fallbackError) {
      const error = storageError("save data", fallbackError)
      if (!isQuotaExceededError(fallbackError)) {
        error.cause = idbError
      }
      throw error
    }
  }
}

/**
 * Persist imported history and usage together. IndexedDB commits both keys
 * in one transaction; the localStorage fallback puts the old history back
 * if the usage cannot be written after it.
 */
async function idbSetImportState(history: HistoryRecord[], usage: UsageRecord[]): Promise<void> {
  let db: IDBDatabase
  try {
    db = await idb()
  } catch {
    try {
      if (typeof window === "undefined") throw new Error("Browser storage is unavailable")
      const local = window.localStorage
      const historyKey = "assembly:history"
      const usageKey = "assembly:usage"
      const previousHistory = local.getItem(historyKey)

      // A write that fails leaves its old value, so only the first one can need a rollback.
      local.setItem(historyKey, JSON.stringify(history))
      try {
        local.setItem(usageKey, JSON.stringify(usage))
      } catch (writeError) {
        try {
          if (previousHistory === null) local.removeItem(historyKey)
          else local.setItem(historyKey, previousHistory)
        } catch {
          throw new RollbackError()
        }
        throw writeError
      }
      return
    } catch (fallbackError) {
      throw fallbackError instanceof RollbackError ? fallbackError : storageError("import history", fallbackError)
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      let tx: IDBTransaction
      try {
        tx = db.transaction(STORE, "readwrite")
        const store = tx.objectStore(STORE)
        store.put(history, "history")
        store.put(usage, "usage")
      } catch (error) {
        reject(error)
        return
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error("Import transaction failed"))
      tx.onabort = () => reject(tx.error ?? new Error("Import transaction was aborted"))
    })
  } catch (error) {
    // A failed IndexedDB transaction aborts both puts, preserving old values.
    // Do not write a competing localStorage copy here.
    throw storageError("import history", error)
  } finally {
    db.close()
  }
}

async function idbDel(
  key: string,
  fallbackValue?: unknown,
  beforeLocalFallback?: () => void,
): Promise<void> {
  let idbError: unknown
  try {
    const db = await idb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite")
      tx.objectStore(STORE).delete(key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"))
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB delete aborted"))
    })
    return
  } catch (error) {
    idbError = error
  }
  if (await idbReadable(key)) throw storageError("delete data", idbError)
  beforeLocalFallback?.()

  try {
    if (typeof window === "undefined") throw new Error("Browser storage is unavailable")
    if (fallbackValue === undefined) {
      window.localStorage.removeItem(`assembly:${key}`)
    } else {
      // Preserve an explicit empty fallback after an intentional history clear.
      // A later IndexedDB read failure can then distinguish cleared history
      // from history that was never successfully readable.
      window.localStorage.setItem(`assembly:${key}`, JSON.stringify(fallbackValue))
    }
  } catch (fallbackError) {
    const error = storageError("delete data", fallbackError)
    error.cause = idbError
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

interface NormalizeHistoryOptions {
  /**
   * When true, enforces strict incoming creation size limits on question and answer.
   * When false (default), preserves valid legacy records already stored in history
   * so they remain visible and restorable rather than being silently dropped.
   */
  isIncoming?: boolean
}

const PUBLIC_SUFFIX_2 = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "co.jp",
  "co.in",
  "com.br",
])

/** Heuristic eTLD+1 mirroring backend `registrable_domain()` in `src/research/citation_manager.py`. */
function registrableDomain(host: string): string {
  const cleaned = host.trim().replace(/^\.+|\.+$/g, "").toLowerCase()
  if (!cleaned) return ""
  if (cleaned.startsWith("[") || cleaned.includes(":") || /^\d+(?:\.\d+){3}$/.test(cleaned)) {
    return cleaned
  }
  const labels = cleaned.split(".").filter(Boolean)
  if (labels.length <= 2) return labels.join(".")
  if (PUBLIC_SUFFIX_2.has(labels.slice(-2).join("."))) {
    return labels.slice(-3).join(".")
  }
  return labels.slice(-2).join(".")
}

function normalizeSourcesWithIndexMap(
  raw: unknown,
): { sources: SourceData[]; citationMap: Map<number, number> } {
  const sources: SourceData[] = []
  const citationMap = new Map<number, number>()
  if (!Array.isArray(raw)) return { sources, citationMap }
  raw.forEach((item, index) => {
    if (!isRecord(item) || !isNonEmptyString(item.url) || item.url.length > 2048) return

    let parsedUrl: URL
    try {
      parsedUrl = new URL(item.url)
    } catch {
      return
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return

    const source: SourceData = { url: item.url }
    if (typeof item.id === "string" && item.id.length > 0) source.id = item.id.slice(0, 120)
    if (typeof item.title === "string") source.title = item.title.slice(0, 1000)
    if (typeof item.snippet === "string") source.snippet = item.snippet.slice(0, 2000)
    if (typeof item.verified === "boolean") source.verified = item.verified
    sources.push(source)
    citationMap.set(index + 1, sources.length)
  })
  return { sources, citationMap }
}

function normalizeSourcesList(raw: unknown): SourceData[] {
  return normalizeSourcesWithIndexMap(raw).sources
}

function normalizeTeamList(raw: unknown): HistoryTeamMember[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item): HistoryTeamMember[] => {
    if (!isRecord(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.role)) return []
    const validStates = ["idle", "working", "done", "failed-replaced"] as const
    const rawState = typeof item.state === "string" ? item.state : "done"
    const state = (validStates as readonly string[]).includes(rawState)
      ? (rawState as HistoryTeamMember["state"])
      : "done"
    return [{
      id: item.id.slice(0, 120),
      role: item.role.slice(0, 80),
      model_family: typeof item.model_family === "string" ? item.model_family.slice(0, 80) : "",
      state,
      activity: typeof item.activity === "string" ? item.activity.slice(0, 200) : "Completed",
    }]
  })
}

/** An entry without a time gets the run's, so that reading a run twice gives the same result. */
function normalizeFeedList(raw: unknown, runTime: string): ActivityFeedEntry[] {
  if (!Array.isArray(raw)) return []
  const validTypes = ["info", "success", "warning", "error"] as const
  return raw.slice(0, 50).flatMap((item): ActivityFeedEntry[] => {
    if (!isRecord(item) || !isNonEmptyString(item.id) || typeof item.message !== "string") return []
    const rawType = typeof item.type === "string" ? item.type : "info"
    const type = (validTypes as readonly string[]).includes(rawType)
      ? (rawType as ActivityFeedEntry["type"])
      : "info"
    return [{
      id: item.id.slice(0, 80),
      timestamp: (typeof item.timestamp === "string" ? item.timestamp : runTime).slice(0, 64),
      message: item.message.slice(0, 500),
      type,
    }]
  })
}

function normalizeHistory(
  value: unknown,
  options?: NormalizeHistoryOptions,
): HistoryRecord | null {
  if (!isRecord(value)) return null
  if (
    !isNonEmptyString(value.id) ||
    typeof value.question !== "string" ||
    typeof value.answer !== "string" ||
    !isNonEmptyString(value.status) ||
    !isNonEmptyString(value.created_at) ||
    typeof value.minutes !== "number" ||
    !Number.isFinite(value.minutes) ||
    ![3, 5, 10, 15].includes(value.minutes)
  ) return null

  const isIncoming =
    typeof options === "object" && options !== null && Boolean(options.isIncoming)
  if (isIncoming) {
    if (
      value.question.length > MAX_QUESTION_CHARS ||
      value.answer.length > MAX_ANSWER_CHARS
    ) {
      return null
    }
  }

  const record: HistoryRecord = {
    id: value.id,
    question: value.question,
    answer: value.answer,
    status: value.status,
    created_at: value.created_at,
    minutes: value.minutes,
  }
  if (isNonEmptyString(value.sessionId)) record.sessionId = value.sessionId.slice(0, 120)
  if (typeof value.consensus === "number" && Number.isFinite(value.consensus)) record.consensus = value.consensus
  else if (value.consensus === null) record.consensus = null
  if (value.confidence === "High" || value.confidence === "Moderate" || value.confidence === "Low") record.confidence = value.confidence
  else if (value.confidence === null) record.confidence = null
  if (typeof value.agentCount === "number" && Number.isFinite(value.agentCount)) record.agentCount = value.agentCount
  else if (value.agentCount === null) record.agentCount = null
  if (Array.isArray(value.providers) && value.providers.every((item) => typeof item === "string")) record.providers = value.providers
  if (typeof value.debateRounds === "number" && Number.isFinite(value.debateRounds)) record.debateRounds = value.debateRounds
  else if (value.debateRounds === null) record.debateRounds = null
  if (typeof value.tokens === "number" && Number.isFinite(value.tokens)) record.tokens = value.tokens
  else if (value.tokens === null) record.tokens = null
  if (typeof value.elapsedSeconds === "number" && Number.isFinite(value.elapsedSeconds)) record.elapsedSeconds = value.elapsedSeconds
  else if (value.elapsedSeconds === null) record.elapsedSeconds = null
  if (Array.isArray(value.modelFamilies) && value.modelFamilies.every((item) => typeof item === "string")) {
    record.modelFamilies = [...new Set(value.modelFamilies)]
  }
  const normalizedVerification = normalizeVerificationSummary(value.verification)
  if (normalizedVerification) {
    record.verification = normalizedVerification
  }
  const { sources: normalizedSources, citationMap } = normalizeSourcesWithIndexMap(value.sources)
  const sourcesWereFiltered =
    Array.isArray(value.sources) && normalizedSources.length < value.sources.length
  // Parse all valid assessments first, remap/filter against surviving sources,
  // and apply the 100-row bound only after removed sources are filtered out.
  const rawAssessments = normalizeClaimAssessments(value.claimAssessments, Number.POSITIVE_INFINITY)
  let alignedAssessments: ClaimAssessmentData[] | null = null
  if (rawAssessments && rawAssessments.length > 0) {
    alignedAssessments = Array.isArray(value.sources)
      ? rawAssessments.flatMap((assessment): ClaimAssessmentData[] => {
          if (assessment.citation_number === null || assessment.citation_number === undefined) {
            return [assessment]
          }
          const remapped = citationMap.get(assessment.citation_number)
          if (remapped === undefined) return []
          return [{ ...assessment, citation_number: remapped }]
        })
      : rawAssessments
    if (sourcesWereFiltered) {
      // Revalidate corroboration against surviving sources using registrable
      // domains (matching backend `registrable_domain()`): a claim remains
      // corroborated only if at least 2 distinct surviving registrable domains
      // support it and no surviving assessment contradicts it.
      const supportedDomainsByClaim = new Map<string, Set<string>>()
      const contradictedClaims = new Set<string>()
      for (const item of alignedAssessments) {
        if (item.status === "contradicted") {
          contradictedClaims.add(item.claim_id)
        } else if (
          item.status === "supported" &&
          item.corroborated &&
          typeof item.citation_number === "number"
        ) {
          const source = normalizedSources[item.citation_number - 1]
          if (source) {
            try {
              const domain = registrableDomain(new URL(source.url).hostname)
              if (domain) {
                const domains = supportedDomainsByClaim.get(item.claim_id) ?? new Set<string>()
                domains.add(domain)
                supportedDomainsByClaim.set(item.claim_id, domains)
              }
            } catch {
              // Ignore unparseable hostnames
            }
          }
        }
      }
      alignedAssessments = alignedAssessments.map((item) => {
        if (!item.corroborated) return item
        const stillCorroborated =
          !contradictedClaims.has(item.claim_id) &&
          (supportedDomainsByClaim.get(item.claim_id)?.size ?? 0) >= 2
        return stillCorroborated ? item : { ...item, corroborated: false }
      })
    }
    const boundedAssessments = boundClaimAssessments(alignedAssessments, 100)
    if (boundedAssessments.length > 0) {
      record.claimAssessments = boundedAssessments
    }
  }
  if (sourcesWereFiltered && record.verification) {
    if (alignedAssessments !== null) {
      record.verification = {
        ...record.verification,
        sources_cited: normalizedSources.length,
        external_sources_used: normalizedSources.length > 0,
        sources_verified: new Set(
          alignedAssessments.filter((a) => a.status === "supported").map((a) => a.source_id),
        ).size,
        sources_contradicted: new Set(
          alignedAssessments.filter((a) => a.status === "contradicted").map((a) => a.source_id),
        ).size,
        claims_supported: alignedAssessments.filter((a) => a.status === "supported").length,
        claims_contradicted: alignedAssessments.filter((a) => a.status === "contradicted").length,
        claims_insufficient: alignedAssessments.filter(
          (a) => a.status === "insufficient_evidence",
        ).length,
        claims_not_assessed: alignedAssessments.filter((a) => a.status === "not_assessed").length,
        claims_corroborated: new Set(
          alignedAssessments.filter((a) => a.corroborated).map((a) => a.claim_id),
        ).size,
      }
    } else {
      const reconciled = { ...record.verification }
      delete reconciled.sources_verified
      delete reconciled.sources_contradicted
      delete reconciled.claims_supported
      delete reconciled.claims_contradicted
      delete reconciled.claims_insufficient
      delete reconciled.claims_not_assessed
      delete reconciled.claims_corroborated
      reconciled.sources_cited = normalizedSources.length
      reconciled.external_sources_used = normalizedSources.length > 0
      record.verification = reconciled
    }
  }
  const consensusMetrics = normalizeConsensusMetrics(value.consensusMetrics)
  if (consensusMetrics) record.consensusMetrics = consensusMetrics
  const critiqueActivity = normalizeCritiqueActivityList(value.critiqueActivity)
  if (critiqueActivity) record.critiqueActivity = critiqueActivity
  if (
    Array.isArray(value.disagreements) &&
    value.disagreements.every((item) =>
      isRecord(item) &&
      isNonEmptyString(item.id) &&
      typeof item.agent_id === "string" &&
      typeof item.issue === "string" &&
      (item.resolved === undefined || typeof item.resolved === "boolean")
    )
  ) {
    record.disagreements = value.disagreements.map((item) => ({
      id: item.id as string,
      agent_id: item.agent_id as string,
      issue: item.issue as string,
      ...(typeof item.resolved === "boolean" ? { resolved: item.resolved } : {}),
    }))
  }
  if (normalizedSources.length > 0) record.sources = normalizedSources
  if (Array.isArray(value.retrievedSources)) {
    const normalizedRetrieved = normalizeSourcesList(value.retrievedSources)
    if (normalizedRetrieved.length > 0 || value.retrievedSources.length === 0) {
      record.retrievedSources = normalizedRetrieved
    }
  }
  const normalizedTeam = normalizeTeamList(value.team)
  if (normalizedTeam.length > 0) record.team = normalizedTeam
  const normalizedFeed = normalizeFeedList(value.feed, value.created_at)
  if (normalizedFeed.length > 0) record.feed = normalizedFeed
  if (Array.isArray(value.attachments)) {
    let totalAttachmentBytes = 0
    const normalizedAttachments: NonNullable<HistoryRecord["attachments"]> = []
    let validAttachments = true
    for (const item of value.attachments) {
      if (
        !isRecord(item) ||
        typeof item.filename !== "string" ||
        item.filename.length > 120 ||
        item.filename.includes("/") ||
        item.filename.includes("\\") ||
        Array.from(item.filename).some((character) => {
          const code = character.charCodeAt(0)
          return code < 32 || code === 127
        }) ||
        item.filename === "." ||
        item.filename === ".." ||
        item.filename.trim().length === 0 ||
        typeof item.media_type !== "string" ||
        item.media_type.length > 100 ||
        !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(item.media_type) ||
        typeof item.size_bytes !== "number" ||
        !Number.isFinite(item.size_bytes) ||
        item.size_bytes < 0 ||
        item.size_bytes > MAX_ATTACHMENT_FILE_BYTES
      ) {
        validAttachments = false
        break
      }
      totalAttachmentBytes += item.size_bytes
      if (totalAttachmentBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        validAttachments = false
        break
      }
      normalizedAttachments.push({
        filename: item.filename,
        media_type: item.media_type,
        size_bytes: item.size_bytes,
      })
    }
    if (validAttachments) {
      record.attachments = normalizedAttachments
    }
  }
  if (typeof value.degraded === "boolean") {
    record.degraded = value.degraded
  }
  if (
    Array.isArray(value.missingRoles) &&
    value.missingRoles.every((item) => typeof item === "string")
  ) {
    record.missingRoles = [...new Set(value.missingRoles)]
  }
  if (
    Array.isArray(value.warnings) &&
    value.warnings.every((item) => typeof item === "string")
  ) {
    record.warnings = [...new Set(value.warnings)]
  }
  const staleQuota = normalizeStaleQuota(value.staleQuota)
  if (staleQuota.length > 0) record.staleQuota = staleQuota
  return record
}

function normalizeUsageList(entries: unknown): UsageRecord[] {
  if (!Array.isArray(entries)) return []
  return entries
    .map(normalizeUsage)
    .filter((item): item is UsageRecord => item !== null)
    .slice(0, MAX_USAGE)
}

function usageSignature(entries: UsageRecord[]): string {
  return JSON.stringify(
    [...entries].sort(
      (a, b) =>
        `${a.provider}\u0000${a.model}`.localeCompare(`${b.provider}\u0000${b.model}`) ||
        a.count - b.count ||
        a.tokens - b.tokens,
    ),
  )
}

function normalizeUsage(value: unknown): UsageRecord | null {
  if (!isRecord(value)) return null
  if (!isNonEmptyString(value.provider) || typeof value.model !== "string") return null
  if (
    typeof value.count !== "number" || !Number.isFinite(value.count) || value.count < 0 ||
    typeof value.tokens !== "number" || !Number.isFinite(value.tokens) || value.tokens < 0
  ) return null
  return {
    provider: value.provider,
    model: value.model,
    count: value.count,
    tokens: value.tokens,
  }
}

function validateImportPayload(raw: unknown): { history: HistoryRecord[]; usage: UsageRecord[] } {
  if (!isRecord(raw) || raw.version !== 1) {
    throw new Error("Unsupported history export. Choose an Assembly JSON export (version 1). No saved data was changed.")
  }
  if (!Array.isArray(raw.history) || !Array.isArray(raw.usage)) {
    throw new Error("Import must include history and usage arrays. No saved data was changed.")
  }

  const historyById = new Map<string, HistoryRecord>()
  // Reject malformed records as a whole. Silently skipping rows makes a
  // partial import look successful and can cause users to miss lost history.
  // Valid duplicate ids remain deterministic: the first instance wins.
  raw.history.forEach((candidate, index) => {
    const record = normalizeHistory(candidate)
    if (!record) {
      throw new Error(`Import contains an invalid history record at row ${index + 1}. No saved data was changed.`)
    }
    if (!historyById.has(record.id)) historyById.set(record.id, record)
  })
  const usageByKey = new Map<string, UsageRecord>()
  raw.usage.forEach((candidate, index) => {
    const entry = normalizeUsage(candidate)
    if (!entry) {
      throw new Error(`Import contains an invalid usage record at row ${index + 1}. No saved data was changed.`)
    }
    const key = `${entry.provider}\u0000${entry.model}`
    const previous = usageByKey.get(key)
    if (!previous) usageByKey.set(key, entry)
    else usageByKey.set(key, {
      ...entry,
      count: Math.max(previous.count, entry.count),
      tokens: Math.max(previous.tokens, entry.tokens),
    })
  })
  return {
    // Not limited here: the import counts what does not fit.
    history: [...historyById.values()],
    usage: [...usageByKey.values()],
  }
}

function parseImport(text: string): { history: HistoryRecord[]; usage: UsageRecord[] } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error("This file is damaged or isn't valid JSON. Choose the file you exported from Assembly. No saved data was changed.")
  }
  return validateImportPayload(raw)
}

class BaseStorage implements StorageService {
  private withHistoryLock<T>(
    operation: (lockState: CrossTabLockState) => Promise<T>,
  ): Promise<T> {
    const run = sharedHistoryLock.then(
      () => withCrossTabHistoryLock(operation),
      () => withCrossTabHistoryLock(operation),
    )
    sharedHistoryLock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async listHistory(): Promise<HistoryRecord[]> {
    // The entry of a run that has just started may still be on its way into storage.
    await sharedHistoryLock
    const items = (await idbGet<unknown>("history", true)) ?? []
    if (!Array.isArray(items)) return []
    return items.map((item) => normalizeHistory(item)).filter((item): item is HistoryRecord => item !== null)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
  }

  async getHistory(id: string): Promise<HistoryRecord | null> {
    const items = await this.listHistory()
    return items.find((h) => h.id === id) ?? null
  }

  async saveHistory(record: HistoryRecord): Promise<void> {
    if (typeof record.question === "string" && record.question.length > MAX_QUESTION_CHARS) {
      throw new Error(`Question exceeds maximum allowed length of ${MAX_QUESTION_CHARS.toLocaleString()} characters. Nothing was saved.`)
    }
    if (typeof record.answer === "string" && record.answer.length > MAX_ANSWER_CHARS) {
      throw new Error(`Answer exceeds maximum allowed length of ${MAX_ANSWER_CHARS.toLocaleString()} characters. Nothing was saved.`)
    }
    const normalized = normalizeHistory(record, { isIncoming: true })
    if (!normalized) throw new Error("Invalid history record. Nothing was saved.")
    await this.withHistoryLock(async (lockState) => {
      const computeNext = (items: unknown, usageItems: unknown): HistoryRecord[] => {
        const existing = Array.isArray(items)
          ? items.map((item) => normalizeHistory(item)).filter((item): item is HistoryRecord => item !== null)
          : []
        const usage = Array.isArray(usageItems)
          ? usageItems.map(normalizeUsage).filter((item): item is UsageRecord => item !== null)
          : []
        const others = existing.filter((h) => h.id !== normalized.id)
        const next = fitToSizeLimit(
          [normalized, ...others].slice(0, MAX_HISTORY),
          usage,
          new Set([normalized.id]),
        )
        if (!next) {
          throw new Error(
            `History exceeds maximum backup storage limit of ${MAX_BACKUP_IMPORT_MIB} MiB. Nothing was saved.`
          )
        }
        return next
      }

      if (typeof indexedDB !== "undefined") {
        let stripMetrics = false
        let lastNext: HistoryRecord[] = []
        for (;;) {
          try {
            await idbReadWriteKeys(["history", "usage"], (values) => {
              const next = computeNext(values.history, values.usage)
              lastNext = next
              const candidate = stripMetrics ? next.map(withoutRunMetrics) : next
              return { write: [["history", candidate]], result: undefined }
            })
            return
          } catch (error) {
            if (error instanceof Error && error.message.includes("maximum backup storage limit")) {
              throw error
            }
            if (!stripMetrics && lastNext.some(hasRunMetrics)) {
              stripMetrics = true
              continue
            }
            if (await idbReadable("history")) throw storageError("save data", error)
            break
          }
        }
      }

      assertLocalStorageLock("save data", lockState)
      const items = (await idbGet<unknown>("history")) ?? []
      const usage = await this.getUsage()
      const next = computeNext(items, usage)
      await writeWithRoom(next, (history) => idbSet("history", history))
    })
    notifyHistoryChange()
  }

  async appendHistoryFeedEntry(id: string, entry: ActivityFeedEntry): Promise<boolean> {
    const applyUpdate = (items: unknown): { next: HistoryRecord[]; updated: boolean } => {
      const existing = Array.isArray(items)
        ? items.map((item) => normalizeHistory(item)).filter((item): item is HistoryRecord => item !== null)
        : []
      const index = existing.findIndex((item) => item.id === id)
      if (index === -1) return { next: existing, updated: false }
      const target = existing[index]
      const currentFeed = target.feed ?? []
      if (currentFeed.some((item) => item.id === entry.id && item.message === entry.message)) {
        return { next: existing, updated: false }
      }
      const next = [...existing]
      next[index] = {
        ...target,
        feed: [entry, ...currentFeed].slice(0, 50),
      }
      return { next, updated: true }
    }

    const updated = await this.withHistoryLock(async (lockState) => {
      if (typeof indexedDB !== "undefined") {
        try {
          return await idbReadWriteKeys(["history"], (values) => {
            const outcome = applyUpdate(values.history)
            if (!outcome.updated) return { result: false }
            return { write: [["history", outcome.next]], result: true }
          })
        } catch (error) {
          if (await idbReadable("history")) throw storageError("save data", error)
        }
      }
      assertLocalStorageLock("save data", lockState)
      const outcome = applyUpdate(await idbGet<unknown>("history"))
      if (!outcome.updated) return false
      await idbSet("history", outcome.next)
      return true
    })
    if (updated) notifyHistoryChange()
    return updated
  }

  async deleteHistory(id: string): Promise<void> {
    await this.withHistoryLock(async (lockState) => {
      if (typeof indexedDB !== "undefined") {
        try {
          await idbReadWriteKeys(["history"], (values) => {
            const items = values.history ?? []
            const existing = Array.isArray(items)
              ? items.map((item) => normalizeHistory(item)).filter((item): item is HistoryRecord => item !== null)
              : []
            return { write: [["history", existing.filter((h) => h.id !== id)]], result: undefined }
          })
          return
        } catch (error) {
          if (await idbReadable("history")) throw storageError("delete data", error)
        }
      }
      assertLocalStorageLock("delete data", lockState)
      const items = (await idbGet<unknown>("history")) ?? []
      const existing = Array.isArray(items) ? items.map((item) => normalizeHistory(item)).filter((item): item is HistoryRecord => item !== null) : []
      await idbSet("history", existing.filter((h) => h.id !== id))
    })
    notifyHistoryChange()
  }

  async clearHistory(): Promise<void> {
    await this.withHistoryLock(async (lockState) => {
      await idbDel("history", [], () => assertLocalStorageLock("delete data", lockState))
    })
    notifyHistoryChange()
  }

  async getSetting(key: string): Promise<string | null> {
    const value = await idbGet<unknown>(`setting:${key}`)
    return typeof value === "string" ? value : null
  }

  async setSetting(key: string, value: string): Promise<void> {
    if (typeof value !== "string") throw new Error("Setting value must be a string.")
    await idbSet(`setting:${key}`, value)
  }

  async getUsage(): Promise<UsageRecord[]> {
    const entries = (await idbGet<unknown>("usage")) ?? []
    if (!Array.isArray(entries)) return []
    return entries.map(normalizeUsage).filter((item): item is UsageRecord => item !== null)
  }

  async setUsage(entries: UsageRecord[]): Promise<void> {
    const valid = normalizeUsageList(entries)
    // An import merges usage too, so it must not run in between.
    await this.withHistoryLock((lockState) =>
      idbSet("usage", valid, () => assertLocalStorageLock("save data", lockState)),
    )
  }

  async setUsageIfUnchanged(
    entries: UsageRecord[],
    expectedBaseline: UsageRecord[],
  ): Promise<boolean> {
    const valid = normalizeUsageList(entries)
    const expected = usageSignature(normalizeUsageList(expectedBaseline))
    return this.withHistoryLock(async (lockState) => {
      if (typeof indexedDB !== "undefined") {
        try {
          return await idbReadWriteKeys(["usage"], (values) => {
            const current = normalizeUsageList(values.usage)
            if (usageSignature(current) !== expected) {
              return { result: false }
            }
            return { write: [["usage", valid]], result: true }
          })
        } catch (error) {
          if (await idbReadable("usage")) throw storageError("save data", error)
        }
      }
      assertLocalStorageLock("save data", lockState)
      const current = normalizeUsageList(await idbGet<unknown>("usage"))
      if (usageSignature(current) !== expected) return false
      await idbSet("usage", valid)
      return true
    })
  }

  /**
   * Exports history and usage as JSON so saved histories remain backupable.
   */
  async exportJSON(): Promise<string> {
    const history = await this.listHistory()
    const usage = await this.getUsage()

    const payload = serializeAssemblyBackup(history, usage)
    const size = new TextEncoder().encode(payload).byteLength
    if (size > MAX_BACKUP_EXPORT_BYTES) {
      throw new Error(
        `History backup is too large to export (${Math.round(size / (1024 * 1024))} MiB). Maximum allowed backup size is ${MAX_BACKUP_IMPORT_MIB} MiB.`
      )
    }
    return payload
  }


  /**
 * Validates and imports history without partially updating existing storage.
 * Rejects external imports over 5 MiB while allowing bounded valid version-1
 * Assembly backups up to MAX_BACKUP_IMPORT_BYTES.
 */
  async importJSON(text: string, confirm?: ConfirmImport): Promise<ImportSummary | null> {
    const size = new TextEncoder().encode(text).byteLength

    if (size > MAX_BACKUP_IMPORT_BYTES) {
      throw new Error(
        `History backup is too large. Maximum allowed backup size is ${MAX_BACKUP_IMPORT_MIB} MiB. No saved data was changed.`
      )
    }

    let data: { history: HistoryRecord[]; usage: UsageRecord[] }
    if (size > MAX_HISTORY_FILE_SIZE) {
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        throw new Error(
          "History import is too large. Maximum allowed size is 5 MiB. No saved data was changed."
        )
      }
      if (!isAssemblyBackupEnvelope(raw)) {
        throw new Error(
          "History import is too large. Maximum allowed size is 5 MiB. No saved data was changed."
        )
      }
      data = validateImportPayload(raw)
    } else {
      // Parse and validate everything before the first write.
      data = parseImport(text)
    }

    let withMetrics = true
    let confirmed: ImportEffect | null = null
    for (;;) {
      // Asked without the lock, so a run that finishes meanwhile can be saved.
      if (confirm) {
        const { summary, effect } = await planImport(data, withMetrics)
        if (!confirmed || !sameEffect(confirmed, effect)) {
          if (!(await confirm(summary))) return null
          confirmed = effect
        }
      }

      const merged = await this.withHistoryLock(async (lockState) => {
        if (typeof indexedDB !== "undefined") {
          let plannedHistory: HistoryRecord[] = []
          try {
            return await idbReadWriteKeys<ImportSummary | null>(["history", "usage"], (values) => {
              const { history, usage, summary, effect } = planImportFromRaw(
                values.history ?? [],
                values.usage ?? [],
                data,
                withMetrics,
              )
              plannedHistory = history
              // The history changed while the question was open: ask again.
              if (confirmed && !sameEffect(confirmed, effect)) return { result: null }
              return {
                write: [
                  ["history", history],
                  ["usage", usage],
                ],
                result: summary,
              }
            })
          } catch (error) {
            if (error instanceof Error && error.message.includes("together exceed")) throw error
            if (await idbReadable("history")) {
              if (!plannedHistory.some(hasRunMetrics)) throw storageError("import history", error)
              withMetrics = false
              return null
            }
          }
        }
        assertLocalStorageLock("import history", lockState)
        const { history, usage, summary, effect } = await planImport(data, withMetrics)
        // The history changed while the question was open: ask again.
        if (confirmed && !sameEffect(confirmed, effect)) return null
        try {
          await idbSetImportState(history, usage)
          return summary
        } catch (error) {
          // The new history may be saved already, so show it with the error.
          if (error instanceof RollbackError) notifyHistoryChange()
          if (error instanceof RollbackError || !history.some(hasRunMetrics)) throw error
          // Storage may be full. Metrics are only given up after asking again.
          withMetrics = false
          return null
        }
      })
      if (merged) {
        notifyHistoryChange()
        return merged
      }
    }
  }
}

/** What an import does to each run and usage total, with the saved run that it replaces. */
type ImportEffect = Array<{ outcome: keyof ImportSummary; id: string; replaces?: HistoryRecord }>

/** Equal counts are not enough: other runs may be affected, or a replaced run may have a newer answer. */
function sameEffect(a: ImportEffect, b: ImportEffect): boolean {
  return a.length === b.length && a.every((item, index) =>
    item.outcome === b[index].outcome && item.id === b[index].id
    && JSON.stringify(item.replaces) === JSON.stringify(b[index].replaces))
}

/** Merge a validated import with raw saved data synchronously (safe inside an IDB transaction). */
function planImportFromRaw(
  currentHistory: unknown,
  currentUsage: unknown,
  data: { history: HistoryRecord[]; usage: UsageRecord[] },
  withMetrics: boolean,
): {
  history: HistoryRecord[]
  usage: UsageRecord[]
  summary: ImportSummary
  effect: ImportEffect
} {

  const history = Array.isArray(currentHistory)
    ? currentHistory.map((item) => normalizeHistory(item)).filter((item): item is HistoryRecord => item !== null)
    : []

  const usage = Array.isArray(currentUsage)
    ? currentUsage.map(normalizeUsage).filter((item): item is UsageRecord => item !== null)
    : []

  const mergedHistory = new Map(history.map((item) => [item.id, item]))
  const summary: ImportSummary = { added: 0, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 }
  const effect: ImportEffect = []

  const imported = new Set<string>()
  for (const item of data.history) {
    const current = mergedHistory.get(item.id)
    // Saved runs come first, so the limit only ever leaves out new ones.
    const outcome = current
      ? (isOlderCopy(item, current) ? "kept" : "replaced")
      : (mergedHistory.size >= MAX_HISTORY ? "leftOut" : "added")
    summary[outcome] += 1
    effect.push({ outcome, id: item.id, ...(outcome === "replaced" ? { replaces: current } : {}) })
    if (outcome === "kept" || outcome === "leftOut") continue
    mergedHistory.set(item.id, current ? withStoredRunMetrics(item, current) : item)
    imported.add(item.id)
  }

  const mergedUsage = new Map(
    usage.map((item) => [`${item.provider}\u0000${item.model}`, item])
  )

  for (const item of data.usage) {
    const key = `${item.provider}\u0000${item.model}`
    const current = mergedUsage.get(key)

    mergedUsage.set(key, current ? {
      ...item,
      count: Math.max(current.count, item.count),
      tokens: Math.max(current.tokens, item.tokens),
    } : item)
  }

  // Saved totals come first here too.
  const nextUsage = [...mergedUsage.values()].slice(0, MAX_USAGE)
  for (const key of [...mergedUsage.keys()].slice(MAX_USAGE)) {
    summary.usageLeftOut += 1
    effect.push({ outcome: "usageLeftOut", id: key })
  }
  const merged = [...mergedHistory.values()].slice(0, MAX_HISTORY)
  const nextHistory = fitToSizeLimit(withMetrics ? merged : merged.map(withoutRunMetrics), nextUsage, imported)
  if (!nextHistory) {
    throw new Error(
      `This backup and your saved history together exceed ${MAX_BACKUP_IMPORT_MIB} MiB. No saved data was changed. Export your current history to keep a copy, delete runs you no longer need, then import again.`
    )
  }
  merged.forEach((item, index) => {
    if (!hasRunMetrics(item) || hasRunMetrics(nextHistory[index])) return
    summary.metricsRemoved += 1
    effect.push({ outcome: "metricsRemoved", id: item.id })
  })
  return { history: nextHistory, usage: nextUsage, summary, effect }
}

/** Merge a validated import with the saved data, without writing anything. */
async function planImport(
  data: { history: HistoryRecord[]; usage: UsageRecord[] },
  withMetrics: boolean,
): Promise<{
  history: HistoryRecord[]
  usage: UsageRecord[]
  summary: ImportSummary
  effect: ImportEffect
}> {
  const currentHistory = (await idbGet<unknown>("history")) ?? []
  const currentUsage = (await idbGet<unknown>("usage")) ?? []
  return planImportFromRaw(currentHistory, currentUsage, data, withMetrics)
}

function hasRunMetrics(record: HistoryRecord): boolean {
  return Boolean(
    record.consensusMetrics ||
      record.critiqueActivity ||
      (record.claimAssessments && record.claimAssessments.length > 0),
  )
}

/** Write the history. If that fails, for example because storage is full, try once without run metrics. */
async function writeWithRoom(
  history: HistoryRecord[],
  write: (history: HistoryRecord[]) => Promise<void>,
): Promise<void> {
  try {
    await write(history)
  } catch (error) {
    if (!history.some(hasRunMetrics)) throw error
    await write(history.map(withoutRunMetrics))
  }
}

function withoutRunMetrics(record: HistoryRecord): HistoryRecord {
  const copy = { ...record }
  delete copy.consensusMetrics
  delete copy.critiqueActivity
  delete copy.claimAssessments
  return copy
}

/**
 * Fit the history into the size limit, or return null when it cannot fit.
 *
 * Run metrics are supplementary, so they must never cost the user an answer:
 * those of the incoming runs are left out first, then those of all runs.
 */
function fitToSizeLimit(
  items: HistoryRecord[],
  usage: UsageRecord[],
  incoming: ReadonlySet<string>,
): HistoryRecord[] | null {
  const candidates = [items]
  if (items.some((item) => incoming.has(item.id) && hasRunMetrics(item))) {
    candidates.push(items.map((item) => (incoming.has(item.id) ? withoutRunMetrics(item) : item)))
  }
  if (items.some((item) => !incoming.has(item.id) && hasRunMetrics(item))) {
    candidates.push(items.map(withoutRunMetrics))
  }
  // Measuring serializes the whole history, so stop at the first that fits.
  return candidates.find(
    (candidate) => calculateBackupSerializedBytes(candidate, usage) <= MAX_BACKUP_EXPORT_BYTES,
  ) ?? null
}

function sourcesMatch(
  left: SourceData[] | undefined,
  right: SourceData[] | undefined,
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  return a.every((source, index) => source.url === b[index]?.url)
}

const PHASE3_VERIFICATION_KEYS = [
  "sources_cited",
  "sources_verified",
  "sources_contradicted",
  "claims_supported",
  "claims_contradicted",
  "claims_insufficient",
  "claims_not_assessed",
  "claims_corroborated",
] as const

function phase3VerificationMatches(
  left: VerificationSummaryData | undefined,
  right: VerificationSummaryData | undefined,
): boolean {
  if (!left || !right) return false
  return PHASE3_VERIFICATION_KEYS.every((key) => left[key] === right[key])
}

/** Keep the stored metrics when a backup from an older version has none for the same answer. */
function withStoredRunMetrics(backup: HistoryRecord, current: HistoryRecord): HistoryRecord {
  if (backup.answer !== current.answer) return backup
  const merged = { ...backup }
  if (!merged.consensusMetrics && current.consensusMetrics) merged.consensusMetrics = current.consensusMetrics
  if (!merged.critiqueActivity && current.critiqueActivity) merged.critiqueActivity = current.critiqueActivity
  if (sourcesMatch(merged.sources, current.sources)) {
    const backupHasPhase3 = hasPhase3Verification(merged.verification)
    const backupHasAssessments = Boolean(
      merged.claimAssessments && merged.claimAssessments.length > 0,
    )
    const canRestoreAssessments =
      !backupHasPhase3 || phase3VerificationMatches(merged.verification, current.verification)
    if (
      canRestoreAssessments &&
      !backupHasAssessments &&
      current.claimAssessments &&
      current.claimAssessments.length > 0
    ) {
      merged.claimAssessments = current.claimAssessments
    }
    if (
      !backupHasPhase3 &&
      !backupHasAssessments &&
      hasPhase3Verification(current.verification)
    ) {
      merged.verification = { ...merged.verification, ...current.verification }
    }
  }
  return merged
}

/** True when a backup holds a run from before it finished in this browser. */
function isOlderCopy(backup: HistoryRecord, current: HistoryRecord): boolean {
  if (current.answer.trim() && !backup.answer.trim()) return true
  return backup.status === "running" && current.status !== "running"
}

export interface PersistUsageOptions {
  maxAttempts?: number
  retryDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  onFailure?: (error: unknown) => void
}

function isQuotaStorageError(error: unknown): boolean {
  if (isQuotaExceededError(error)) return true
  if (error instanceof StorageError) {
    return isQuotaExceededError(error.cause) || /storage is full/i.test(error.message)
  }
  return false
}

/**
 * Persist usage totals with a single retry on transient storage lock contention.
 * Quota-full errors fail fast, and final failures are reported via onFailure.
 */
export async function persistUsageWithRetry(
  store: Pick<StorageService, "setUsage" | "setUsageIfUnchanged"> & {
    getUsage?: () => Promise<UsageRecord[]>
  },
  entries: UsageRecord[],
  options: PersistUsageOptions = {},
): Promise<boolean> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2)
  const retryDelayMs = options.retryDelayMs ?? 150
  const sleep = options.sleep ?? delay
  const canCompareOnRetry =
    typeof store.getUsage === "function" && typeof store.setUsageIfUnchanged === "function"

  let baseline: UsageRecord[] | null = null
  if (canCompareOnRetry && maxAttempts > 1) {
    try {
      baseline = await store.getUsage!()
    } catch {
      baseline = null
    }
  }

  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (attempt === 1) {
        await store.setUsage(entries)
      } else if (canCompareOnRetry) {
        if (baseline === null) break
        const wrote = await store.setUsageIfUnchanged!(entries, baseline)
        if (!wrote) {
          // Newer usage was saved during the delay; keep it instead of overwriting.
          return true
        }
      } else {
        await store.setUsage(entries)
      }
      return true
    } catch (error) {
      lastError = error
      const retryable = error instanceof StorageError && !isQuotaStorageError(error)
      if (!retryable || attempt >= maxAttempts) break
      if (canCompareOnRetry && baseline === null) break
      if (retryDelayMs > 0) await sleep(retryDelayMs)
    }
  }

  options.onFailure?.(lastError)
  return false
}

export class BrowserStorage extends BaseStorage { }
export class DesktopStorage extends BaseStorage { }

export const storage: StorageService =
  typeof window !== "undefined" && window.ASSEMBLY_APP_MODE === "desktop"
    ? new DesktopStorage()
    : new BrowserStorage();
