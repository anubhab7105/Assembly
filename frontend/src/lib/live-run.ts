import type { RunStreamEvent } from "./api-client"

export interface LiveRunSnapshot {
  id: string
  question: string
  minutes: number
  attachments: Array<{ filename: string; media_type: string; size_bytes: number }>
  events: RunStreamEvent[]
  terminal: boolean
  status: string
  error?: string
  startedAt: number
  elapsedSeconds?: number
}

interface LiveRunRecord extends LiveRunSnapshot {
  controller: AbortController
  stopping?: boolean
  listeners: Set<() => void>
  seenEvents: Set<string>
}

const records = new Map<string, LiveRunRecord>()
export const MAX_LIVE_RUN_EVENTS = 5000
/** Longest wait for a stopped run's last events before its stream is closed. */
export const STOP_GRACE_MS = 3000

function notify(record: LiveRunRecord) {
  record.listeners.forEach((listener) => listener())
}

function snapshot(record: LiveRunRecord): LiveRunSnapshot {
  return {
    id: record.id,
    question: record.question,
    minutes: record.minutes,
    attachments: record.attachments,
    events: record.events.slice(),
    terminal: record.terminal,
    status: record.status,
    startedAt: record.startedAt,
    ...(record.elapsedSeconds !== undefined ? { elapsedSeconds: record.elapsedSeconds } : {}),
    ...(record.error ? { error: record.error } : {}),
  }
}

/** Browser-memory owner for a single stateless SSE run. Never persists keys or request bodies. */
export const liveRun = {
  begin(id: string, question: string, minutes: number, attachments: LiveRunSnapshot["attachments"]) {
    const existing = records.get(id)
    if (existing) existing.controller.abort()
    const record: LiveRunRecord = {
      id, question, minutes, attachments, events: [], terminal: false, status: "starting",
      startedAt: Date.now(),
      controller: new AbortController(), listeners: new Set(), seenEvents: new Set(),
    }
    records.set(id, record)
    notify(record)
    return record.controller.signal
  },

  append(id: string, event: RunStreamEvent) {
    const record = records.get(id)
    if (!record || record.terminal) return
    // The stateless SSE envelope has no sequence number. Keep each delivered event
    // once; a stable serialized fingerprint protects against repeated delivery.
    const fingerprint = JSON.stringify(event)
    if (record.seenEvents.has(fingerprint)) return
    if (record.events.length < MAX_LIVE_RUN_EVENTS || event.event_type === "execution.completed") {
      record.seenEvents.add(fingerprint)
      record.events.push(event)
    }
    if (event.event_type === "execution.started" || event.event_type === "run.started") {
      record.status = "running"
    } else if (event.event_type === "execution.completed") {
      record.status = "completing"
    } else if (event.event_type === "run.finished") {
      record.terminal = true
      record.status = typeof event.status === "string" ? event.status : "unknown"
      record.elapsedSeconds = Math.max(0, Math.round((Date.now() - record.startedAt) / 1000))
      if (typeof event.message === "string") record.error = event.message
    }
    notify(record)
  },

  fail(id: string, message: string) {
    const record = records.get(id)
    if (!record || record.terminal) return
    record.terminal = true
    record.status = "failed"
    record.elapsedSeconds = Math.max(0, Math.round((Date.now() - record.startedAt) / 1000))
    record.error = message
    notify(record)
  },

  failOutcome(id: string, message: string) {
    const record = records.get(id)
    if (!record) return
    record.terminal = true
    record.status = "failed"
    if (record.elapsedSeconds === undefined) {
      record.elapsedSeconds = Math.max(0, Math.round((Date.now() - record.startedAt) / 1000))
    }
    record.error = message
    notify(record)
  },

  /**
   * Stop a run but keep its last events, such as the outcome of a critique that
   * ended just before. The stream closes at once if the server cannot be asked,
   * the run has no server ID yet, or Stop is pressed again.
   */
  stop(id: string, requestCancel: (runId: string) => Promise<void>) {
    const record = records.get(id)
    if (!record) return false
    const runId = record.events.find((event) => event.event_type === "run.started")?.run_id
    if (record.terminal || record.stopping || typeof runId !== "string") return liveRun.cancel(id)
    record.stopping = true
    const close = () => {
      if (records.get(id) === record) liveRun.cancel(id)
    }
    setTimeout(close, STOP_GRACE_MS)
    requestCancel(runId).catch(close)
    return true
  },

  /**
   * Close the stream now. The server cancels the run when it notices. A run
   * that already ended keeps its outcome; only its open stream is closed.
   */
  cancel(id: string) {
    const record = records.get(id)
    if (!record) return false
    record.controller.abort()
    if (record.terminal) return false
    // The server may have reported it already, before a slow end of the stream.
    if (!record.events.some((event) => event.event_type === "execution.cancelled")) {
      record.events.push({ event_type: "execution.cancelled", data: {} })
    }
    record.terminal = true
    record.status = "cancelled"
    record.elapsedSeconds = Math.max(0, Math.round((Date.now() - record.startedAt) / 1000))
    notify(record)
    return true
  },

  subscribe(id: string, listener: () => void) {
    const record = records.get(id)
    if (!record) return () => {}
    record.listeners.add(listener)
    return () => {
      record.listeners.delete(listener)
    }
  },

  get(id: string) {
    const record = records.get(id)
    return record ? snapshot(record) : null
  },

  signal(id: string) {
    return records.get(id)?.controller.signal
  },

  isActive(id: string) {
    const record = records.get(id)
    return Boolean(record && !record.terminal && !record.controller.signal.aborted)
  },

  clear(id: string) {
    const record = records.get(id)
    if (record && !record.terminal) record.controller.abort()
    records.delete(id)
  },
}
