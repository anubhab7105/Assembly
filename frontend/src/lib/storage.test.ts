import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { calculateBackupSerializedBytes, MAX_BACKUP_EXPORT_BYTES } from "./history-file-limits"
import { BrowserStorage, type HistoryRecord, persistUsageWithRetry, StorageError } from "./storage"

const local = new Map<string, string>()

function setLocalStorage(options?: { blocked?: boolean; full?: boolean; failAt?: number }) {
  let writeCount = 0
  const storage = {
    getItem: (key: string) => {
      if (options?.blocked) throw new Error("localStorage blocked")
      return local.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (key !== "assembly:history-lock") writeCount += 1
      if (options?.blocked) throw new Error("localStorage blocked")
      if (options?.full) throw new Error("quota exceeded")
      if (key !== "assembly:history-lock" && options?.failAt === writeCount) {
        throw new Error("simulated one-off quota failure")
      }
      local.set(key, value)
    },
    removeItem: (key: string) => {
      if (options?.blocked) throw new Error("localStorage blocked")
      local.delete(key)
    },
  } as Storage
  vi.stubGlobal("localStorage", storage)
  vi.stubGlobal("window", {
    get localStorage() {
      if (options?.blocked) throw new Error("localStorage blocked")
      return storage
    },
    ASSEMBLY_APP_MODE: "web",
  } as unknown as Window)
}

/** IndexedDB holding ``values``. It rejects deletes, and writes or reads when told to. */
function setIndexedDB(
  values: Map<string, unknown>,
  { rejectsWrite, readable = true }: { rejectsWrite: (value: unknown) => boolean; readable?: boolean },
) {
  const transaction = () => {
    const tx: { error?: Error; oncomplete?: () => void; onabort?: () => void } = {}
    return Object.assign(tx, {
      objectStore: () => ({
        get: (key: string) => {
          const request: { result?: unknown; error?: Error; onsuccess?: () => void; onerror?: () => void } = {}
          queueMicrotask(() => {
            if (readable) {
              request.result = values.get(key)
              request.onsuccess?.()
            } else {
              request.error = new Error("IndexedDB read failed")
              request.onerror?.()
            }
          })
          return request
        },
        put: (value: unknown, key: string) => {
          queueMicrotask(() => {
            if (rejectsWrite(value)) {
              tx.error = new DOMException("Full", "QuotaExceededError")
              tx.onabort?.()
            } else {
              values.set(key, value)
              tx.oncomplete?.()
            }
          })
        },
        delete: () => {
          queueMicrotask(() => {
            tx.error = new Error("IndexedDB delete failed")
            tx.onabort?.()
          })
        },
      }),
    })
  }
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request: { result?: unknown; onsuccess?: () => void } = { result: { transaction, close: () => {} } }
      queueMicrotask(() => request.onsuccess?.())
      return request
    },
  })
}

const baseRecord = {
  id: "run-1",
  question: "Which option is correct?",
  answer: "Option A.",
  status: "completed",
  created_at: "2026-10-15T10:00:00.000Z",
  minutes: 5,
}

describe("BrowserStorage lifecycle contracts", () => {
  beforeEach(() => {
    local.clear()
    vi.stubGlobal("indexedDB", undefined)
    setLocalStorage()
  })

  afterEach(() => vi.unstubAllGlobals())

  it("round-trips history and usage through export/import and a fresh instance", async () => {
    const original = new BrowserStorage()
    await original.saveHistory(baseRecord)
    await original.setUsage([{ provider: "groq", model: "m1", count: 3, tokens: 99 }])
    const backup = await original.exportJSON()

    const fresh = new BrowserStorage()
    await fresh.clearHistory()
    await fresh.setUsage([])
    await fresh.importJSON(backup)
    expect(await new BrowserStorage().getHistory("run-1")).toEqual(baseRecord)
    expect(await new BrowserStorage().getUsage()).toEqual([{ provider: "groq", model: "m1", count: 3, tokens: 99 }])
  })

  it("keeps which outdated quota limits a run used, through export and import", async () => {
    const staleQuota = [{ provider_id: "groq", quota_last_verified: "2026-12-06" }]
    const storage = new BrowserStorage()
    await storage.saveHistory({ ...baseRecord, staleQuota })
    const backup = await storage.exportJSON()
    await storage.clearHistory()
    await storage.importJSON(backup)
    expect(await new BrowserStorage().getHistory("run-1")).toEqual({ ...baseRecord, staleQuota })

    // Anything else in an imported file is dropped, and an empty list isn't stored.
    const edited = JSON.parse(backup)
    edited.history[0].staleQuota = [{ ...staleQuota[0], key: "sk-CANARY" }]
    await storage.importJSON(JSON.stringify(edited))
    expect(await storage.getHistory("run-1")).toEqual({ ...baseRecord, staleQuota })
    edited.history[0].staleQuota = [{ provider_id: "groq", quota_last_verified: "soon" }]
    await storage.importJSON(JSON.stringify(edited))
    expect(await storage.getHistory("run-1")).toEqual(baseRecord)
  })

  it("represents a fresh profile as empty and exports a complete versioned shape", async () => {
    // A successful IndexedDB read that has no value is a valid empty profile.
    const values = new Map<string, unknown>()
    const db = {
      objectStoreNames: { contains: () => true },
      transaction: () => ({
        objectStore: () => ({
          get: (key: string) => {
            const request: { result?: unknown; onsuccess?: () => void } = {}
            queueMicrotask(() => {
              request.result = values.get(key)
              request.onsuccess?.()
            })
            return request
          },
        }),
      }),
    }
    vi.stubGlobal("indexedDB", {
      open: () => {
        const request: { result?: unknown; onsuccess?: () => void } = { result: db }
        queueMicrotask(() => request.onsuccess?.())
        return request
      },
    })

    const storage = new BrowserStorage()
    expect(await storage.listHistory()).toEqual([])
    expect(await storage.getHistory("missing")).toBeNull()
    expect(await storage.getUsage()).toEqual([])
    expect(JSON.parse(await storage.exportJSON())).toEqual({ version: 1, history: [], usage: [] })
  })

  it("falls back to localStorage when IndexedDB is unavailable", async () => {
    const storage = new BrowserStorage()
    await storage.saveHistory(baseRecord)
    expect(JSON.parse(local.get("assembly:history") ?? "null")).toEqual([baseRecord])
    expect(await new BrowserStorage().getHistory("run-1")).toEqual(baseRecord)
  })

  it("normalizes citation metadata independently and excludes unsafe source URLs", async () => {
    const storage = new BrowserStorage()
    const longId = "i".repeat(160)
    const longTitle = "t".repeat(1200)
    const longSnippet = "s".repeat(2400)
    const sources = [
      {
        id: "source-1",
        url: "https://example.com/article",
        title: "Primary source",
        snippet: "Relevant excerpt",
        verified: true,
      },
      {
        id: longId,
        url: "https://example.com/long-metadata",
        title: longTitle,
        snippet: longSnippet,
        verified: false,
      },
      { id: "unsafe", url: "javascript:alert(1)", title: "Unsafe link" },
    ]
    await storage.saveHistory({ ...baseRecord, sources })

    const saved = await storage.getHistory("run-1")
    expect(saved?.sources).toHaveLength(2)
    expect(saved?.sources?.[0]).toMatchObject(sources[0])
    expect(saved?.sources?.[1]).toMatchObject({
      id: longId.slice(0, 120),
      url: "https://example.com/long-metadata",
      title: longTitle.slice(0, 1000),
      snippet: longSnippet.slice(0, 2000),
      verified: false,
    })

    await storage.importJSON(JSON.stringify({
      version: 1,
      history: [{
        ...baseRecord,
        id: "unsafe-source-run",
        sources: [{ url: "javascript:alert(1)", title: "Unsafe link" }],
      }],
      usage: [],
    }))
    expect(await storage.getHistory("unsafe-source-run")).not.toHaveProperty("sources")
  })

  it("rejects a history read when IndexedDB fails and no localStorage fallback exists", async () => {
    const storage = new BrowserStorage()
    vi.stubGlobal("indexedDB", {
      open: () => {
        const request: { error?: Error; onerror?: () => void } = {}
        queueMicrotask(() => {
          request.error = new Error("IndexedDB open failed")
          request.onerror?.()
        })
        return request
      },
    })

    // Exercise the real BrowserStorage reader with an IndexedDB open failure
    // and no localStorage history entry.
    expect(local.has("assembly:history")).toBe(false)
    await expect(storage.listHistory()).rejects.toBeInstanceOf(StorageError)
  })

  it("keeps an intentionally cleared history readable when IndexedDB is unavailable", async () => {
    const storage = new BrowserStorage()
    await storage.saveHistory(baseRecord)

    await storage.clearHistory()

    // The empty array is an explicit fallback marker, unlike a missing key.
    expect(local.get("assembly:history")).toBe("[]")
    expect(await storage.listHistory()).toEqual([])
  })

  it("fails clearly rather than falsely claiming a save when both layers fail", async () => {
    setLocalStorage({ blocked: true })
    const storage = new BrowserStorage()
    await expect(storage.saveHistory(baseRecord)).rejects.toBeInstanceOf(StorageError)
    await expect(storage.setSetting("example", "value")).rejects.toThrow(/storage is unavailable or full/i)
    await expect(storage.clearHistory()).rejects.toBeInstanceOf(StorageError)
  })

  it("rejects malformed JSON and unsupported/incomplete exports without changing saved data", async () => {
    const storage = new BrowserStorage()
    await storage.saveHistory(baseRecord)
    await expect(storage.importJSON("{nope")).rejects.toThrow(/valid JSON/)
    await expect(storage.importJSON(JSON.stringify({ version: 2, history: [], usage: [] }))).rejects.toThrow(/Unsupported/)
    await expect(storage.importJSON(JSON.stringify({ version: 1, history: [] }))).rejects.toThrow(/history and usage arrays/)
    expect(await storage.listHistory()).toEqual([baseRecord])
  })

  it("rejects malformed records as a whole without changing existing history or usage", async () => {
    const storage = new BrowserStorage()
    await storage.saveHistory(baseRecord)
    const existingUsage = [{ provider: "groq", model: "m1", count: 3, tokens: 10 }]
    await storage.setUsage(existingUsage)
    await expect(storage.importJSON(JSON.stringify({
      version: 1,
      history: [
        { ...baseRecord, id: "run-2" },
        { ...baseRecord, id: "", answer: "malformed" },
      ],
      usage: [{ provider: "", model: "broken", count: 0, tokens: 0 }],
    }))).rejects.toThrow(/invalid history record at row 2/i)
    expect(await storage.listHistory()).toEqual([baseRecord])
    expect(await storage.getUsage()).toEqual(existingUsage)
  })

  it("keeps the first duplicate valid history id and merges duplicate usage conservatively", async () => {
    const storage = new BrowserStorage()
    await storage.importJSON(JSON.stringify({
      version: 1,
      history: [
        baseRecord,
        { ...baseRecord, answer: "duplicate should be ignored" },
      ],
      usage: [
        { provider: "groq", model: "m1", count: 3, tokens: 10 },
        { provider: "groq", model: "m1", count: 4, tokens: 9 },
      ],
    }))
    expect(await storage.listHistory()).toEqual([baseRecord])
    expect(await storage.getUsage()).toEqual([{ provider: "groq", model: "m1", count: 4, tokens: 10 }])
  })

  it("rolls back a partial localStorage import when writing usage fails", async () => {
    const storage = new BrowserStorage()
    await storage.saveHistory(baseRecord)
    const existingUsage = [{ provider: "groq", model: "m1", count: 2, tokens: 20 }]
    await storage.setUsage(existingUsage)
    const incoming = JSON.stringify({
      version: 1,
      history: [{ ...baseRecord, id: "imported" }],
      usage: [{ provider: "gemini", model: "m2", count: 7, tokens: 70 }],
    })

    // Simulate the second write failing after the history write succeeds.
    // The one-shot failure still allows rollback writes to complete.
    setLocalStorage({ failAt: 2 })
    await expect(storage.importJSON(incoming)).rejects.toBeInstanceOf(StorageError)
    expect(await storage.listHistory()).toEqual([baseRecord])
    expect(await storage.getUsage()).toEqual(existingUsage)

    // The one-shot storage failure is gone, so the same valid backup can be
    // retried without clearing or recreating the existing local history.
    await storage.importJSON(incoming)
    expect((await storage.listHistory()).map((record) => record.id).sort()).toEqual(["imported", "run-1"])
    expect(await storage.getUsage()).toEqual([
      { provider: "groq", model: "m1", count: 2, tokens: 20 },
      { provider: "gemini", model: "m2", count: 7, tokens: 70 },
    ])
  })

  it("merges imports without deleting unrelated local history and is idempotent", async () => {
    const storage = new BrowserStorage()
    await storage.saveHistory({ ...baseRecord, id: "existing" })
    await storage.importJSON(JSON.stringify({
      version: 1,
      history: [{ ...baseRecord, id: "imported" }],
      usage: [],
    }))
    await storage.importJSON(JSON.stringify({
      version: 1,
      history: [{ ...baseRecord, id: "imported" }],
      usage: [],
    }))
    const ids = (await storage.listHistory()).map((item) => item.id).sort()
    expect(ids).toEqual(["existing", "imported"])
  })

  it("does not read a false empty state or report delete success when both stores fail", async () => {
    const storage = new BrowserStorage()
    setLocalStorage({ blocked: true })
    await expect(storage.listHistory()).rejects.toBeInstanceOf(StorageError)
    await expect(storage.deleteHistory("run-1")).rejects.toBeInstanceOf(StorageError)
  })

  it("surfaces localStorage quota exhaustion if IndexedDB is unavailable", async () => {
    const storage = new BrowserStorage()
    setLocalStorage({ full: true })
    await expect(storage.setSetting("example", "value")).rejects.toBeInstanceOf(StorageError)
  })

  it("round-trips only attachment metadata, never uploaded content", async () => {
    const store = new BrowserStorage()
    const contentCanary = "ATTACHMENT-CONTENT-MUST-NOT-BE-PERSISTED"
    await store.importJSON(JSON.stringify({
      version: 1,
      history: [{
        ...baseRecord,
        attachments: [{
          filename: "analysis.txt",
          media_type: "text/plain",
          size_bytes: 50,
          content: contentCanary,
        }],
      }],
      usage: [],
    }))
    const loaded = await new BrowserStorage().getHistory("run-1")
    expect(loaded?.attachments).toEqual([
      { filename: "analysis.txt", media_type: "text/plain", size_bytes: 50 },
    ])
    const backup = await new BrowserStorage().exportJSON()
    expect(backup).not.toContain(contentCanary)
    expect(backup).not.toContain('"content"')
  })

  it("drops invalid attachment metadata when importing history", async () => {
    const store = new BrowserStorage()
    await store.importJSON(JSON.stringify({
      version: 1,
      history: [{
        ...baseRecord,
        attachments: [{ filename: "../unsafe.txt", media_type: "text/plain", size_bytes: 25 }],
      }],
      usage: [],
    }))
    expect((await store.getHistory("run-1"))?.attachments).toBeUndefined()
  })

  it("preserves metadata for more than five attachments and files up to 10 MiB (50 MiB total)", async () => {
    const store = new BrowserStorage()
    const eightMiB = 8 * 1024 * 1024
    const attachments = [
      { filename: "empty.txt", media_type: "text/plain", size_bytes: 0 },
      ...Array.from({ length: 6 }, (_, i) => ({
        filename: `part-${i}.txt`,
        media_type: "text/plain",
        size_bytes: eightMiB,
      })),
    ]
    await store.saveHistory({ ...baseRecord, id: "run-7-files", attachments })
    const saved = await store.getHistory("run-7-files")
    expect(saved?.attachments).toEqual(attachments)

    // Drops attachment metadata arrays that exceed 10 MiB per file or 50 MiB total.
    await store.saveHistory({
      ...baseRecord,
      id: "run-over-10",
      attachments: [{ filename: "too-big.txt", media_type: "text/plain", size_bytes: 10 * 1024 * 1024 + 1 }],
    })
    expect((await store.getHistory("run-over-10"))?.attachments).toBeUndefined()

    await store.saveHistory({
      ...baseRecord,
      id: "run-over-50",
      attachments: Array.from({ length: 6 }, (_, i) => ({
        filename: `nine-${i}.txt`,
        media_type: "text/plain",
        size_bytes: 9 * 1024 * 1024,
      })),
    })
    expect((await store.getHistory("run-over-50"))?.attachments).toBeUndefined()
  })

  it("enforces consistent answer, export, and import size contracts", async () => {
    const store = new BrowserStorage()

    // 1. saveHistory rejects records exceeding MAX_ANSWER_CHARS (250,000 chars)
    await expect(
      store.saveHistory({
        ...baseRecord,
        id: "too-long",
        answer: "a".repeat(250_001),
      }),
    ).rejects.toThrow(/exceeds maximum allowed length/)

    // 2. importJSON rejects backups exceeding MAX_BACKUP_IMPORT_BYTES (50 MiB)
    const overFiftyMiB = JSON.stringify({
      version: 1,
      history: [],
      usage: [],
      padding: "x".repeat(50 * 1024 * 1024 + 1),
    })
    await expect(store.importJSON(overFiftyMiB)).rejects.toThrow(/Maximum allowed backup size is 50 MiB/)

    // 3. saveHistory rejects when resulting persisted history exceeds MAX_BACKUP_EXPORT_BYTES (50 MiB)
    // 72 records of 240,000 '€' chars (720,000 UTF-8 bytes each) = ~51.84 MB (under 52,428,800 bytes)
    const largeValidRecords = Array.from({ length: 72 }, (_, i) => ({
      ...baseRecord,
      id: `saved-${i}`,
      answer: "€".repeat(240_000),
    }))
    local.set("assembly:history", JSON.stringify(largeValidRecords))

    // A 73rd record pushes total serialized backup size over 50 MiB
    await expect(
      store.saveHistory({
        ...baseRecord,
        id: "overflow-record",
        answer: "€".repeat(240_000),
      }),
    ).rejects.toThrow(/History exceeds maximum backup storage limit of 50 MiB\. Nothing was saved\./)

    // Existing history remains unchanged, and the rejected record was not saved
    expect(await store.getHistory("overflow-record")).toBeNull()
    const preserved = await store.listHistory()
    expect(preserved.length).toBe(72)
    expect(preserved[0].id).toBe("saved-0")
  }, 15_000)

  it("enforces the 5 MiB limit on external imports while allowing export and restore of valid > 5 MiB Assembly v1 backups", async () => {
    const store = new BrowserStorage()
    await store.saveHistory(baseRecord)

    // External non-backup > 5 MiB is rejected before updating storage.
    const utf8Over5MiBExternal = JSON.stringify({
      version: 1,
      external_source: true,
      history: [{ ...baseRecord, id: "oversized", answer: "x".repeat(100_000) }],
      usage: [],
      extra_payload: "p".repeat(5 * 1024 * 1024 + 1024),
    })
    await expect(store.importJSON(utf8Over5MiBExternal)).rejects.toThrow(/5 MiB/)
    expect(await store.listHistory()).toEqual([baseRecord])

    // Large valid histories (> 5 MiB UTF-8 bytes) within MAX_ANSWER_CHARS still export cleanly and restore.
    for (let i = 0; i < 24; i += 1) {
      await store.saveHistory({
        ...baseRecord,
        id: `big-${i}`,
        answer: "x".repeat(240_000),
      })
    }
    const backup = await store.exportJSON()
    expect(new TextEncoder().encode(backup).byteLength).toBeGreaterThan(5 * 1024 * 1024)

    await store.clearHistory()
    expect(await store.listHistory()).toEqual([])

    await store.importJSON(backup)
    expect((await store.listHistory()).length).toBe(25)
  }, 15_000)

  it("preserves oversized legacy records so they remain visible, exportable, and not lost during saves, deletions, or imports", async () => {
    const store = new BrowserStorage()

    // 1. Seed an oversized legacy record that exceeds MAX_ANSWER_CHARS (250,000) and MAX_QUESTION_CHARS (4,000)
    const legacyRecord: HistoryRecord = {
      ...baseRecord,
      id: "legacy-oversized",
      question: "Q".repeat(4_500),
      answer: "A".repeat(260_000),
    }
    local.set("assembly:history", JSON.stringify([legacyRecord]))

    // 2. Reading history returns the oversized legacy record
    const historyBefore = await store.listHistory()
    expect(historyBefore).toHaveLength(1)
    expect(historyBefore[0].id).toBe("legacy-oversized")
    expect(await store.getHistory("legacy-oversized")).toEqual(legacyRecord)

    // 3. Export preserves the oversized legacy record in a restorable backup
    const exported = await store.exportJSON()
    expect(exported).toContain("legacy-oversized")

    // 4. Modifying history: saving a new record preserves the legacy record
    const newRecord: HistoryRecord = {
      ...baseRecord,
      id: "new-record-1",
      question: "Normal question?",
      answer: "Normal answer.",
    }
    await store.saveHistory(newRecord)
    const historyAfterSave = await store.listHistory()
    expect(historyAfterSave).toHaveLength(2)
    expect(await store.getHistory("legacy-oversized")).toEqual(legacyRecord)
    expect(await store.getHistory("new-record-1")).toEqual(newRecord)

    // 5. Modifying history: deleting the new record does not lose the legacy record
    await store.deleteHistory("new-record-1")
    const historyAfterDelete = await store.listHistory()
    expect(historyAfterDelete).toHaveLength(1)
    expect(historyAfterDelete[0].id).toBe("legacy-oversized")

    // 6. Modifying history: importing a backup restores and preserves the legacy record
    await store.clearHistory()
    expect(await store.listHistory()).toEqual([])
    await store.importJSON(exported)
    expect(await store.getHistory("legacy-oversized")).toEqual(legacyRecord)

    // 7. Incoming oversized records remain rejected on saveHistory
    await expect(
      store.saveHistory({
        ...baseRecord,
        id: "rejected-incoming",
        answer: "X".repeat(250_001),
      }),
    ).rejects.toThrow(/exceeds maximum allowed length/)
    expect(await store.getHistory("rejected-incoming")).toBeNull()
    expect(await store.getHistory("legacy-oversized")).toEqual(legacyRecord)
  })

  it("preserves an explicitly empty retrievedSources array while keeping legacy undefined absent", async () => {
    const store = new BrowserStorage()
    const baseRecord = {
      question: "Citation check?",
      answer: "Answer with source.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
      sources: [{ id: "source-1", url: "https://example.com/1", title: "Example 1" }],
    }

    await store.saveHistory({ ...baseRecord, id: "explicit-empty", retrievedSources: [] })
    await store.saveHistory({ ...baseRecord, id: "legacy-omitted" })

    const explicit = await store.getHistory("explicit-empty")
    const legacy = await store.getHistory("legacy-omitted")
    expect(explicit?.retrievedSources).toEqual([])
    expect(legacy?.retrievedSources).toBeUndefined()
  })

  it("saves the answer without run metrics when only the metrics exceed the size limit", async () => {
    const metrics = {
      consensusMetrics: { factors: null, weights: null, new_info_rate: 0.5, score_basis: "weighted" as const },
      critiqueActivity: [
        { round: 2, kind: "debate" as const, attempted: 2, completed: 2, failed: 0, independent_reruns: 0 },
      ],
    }
    const saved = Array.from({ length: 72 }, (_, i) => ({
      ...baseRecord,
      id: `saved-${i}`,
      answer: "€".repeat(240_000),
      ...(i === 0 ? metrics : {}),
    }))
    // Fills the limit exactly, so there is no room for the new run's metrics.
    const fillRemaining = (history: typeof saved) => {
      const empty = { ...baseRecord, id: "new-run", answer: "" }
      const free = MAX_BACKUP_EXPORT_BYTES - calculateBackupSerializedBytes([empty, ...history], [])
      return { ...empty, answer: "€".repeat(Math.floor(free / 3)) + "a".repeat(free % 3) }
    }

    // Leaving out the new run's metrics is enough: older runs keep theirs.
    local.set("assembly:history", JSON.stringify(saved))
    const store = new BrowserStorage()
    const newRun = fillRemaining(saved)
    await store.saveHistory({ ...newRun, ...metrics })
    expect(await store.getHistory("new-run")).toEqual(newRun)
    expect(await store.getHistory("saved-0")).toMatchObject(metrics)

    // The answer only fits once older metrics go too.
    local.set("assembly:history", JSON.stringify(saved))
    const larger = fillRemaining([{ ...baseRecord, id: "saved-0", answer: saved[0].answer }, ...saved.slice(1)])
    await store.saveHistory({ ...larger, ...metrics })
    expect(await store.getHistory("new-run")).toEqual(larger)
    const older = await store.getHistory("saved-0")
    expect(older?.answer).toBe(saved[0].answer)
    expect(older).not.toHaveProperty("consensusMetrics")
  }, 30_000)

  it("saves and imports without run metrics when browser storage has no room for them", async () => {
    const metrics = { critiqueActivity: [] }
    const store = new BrowserStorage()
    await store.saveHistory({ ...baseRecord, id: "earlier" })
    const setItem = window.localStorage.setItem
    // Full, except for records without metrics.
    window.localStorage.setItem = (key, value) => {
      if (value.includes("critiqueActivity")) throw new DOMException("Full", "QuotaExceededError")
      setItem(key, value)
    }
    await store.saveHistory({ ...baseRecord, ...metrics })
    expect(await store.getHistory("run-1")).toEqual(baseRecord)

    const imported = { ...baseRecord, id: "imported" }
    await store.importJSON(JSON.stringify({ version: 1, history: [{ ...imported, ...metrics }], usage: [] }))
    expect(await store.getHistory("imported")).toEqual(imported)
    expect(await store.listHistory()).toHaveLength(3)
  })

  it("saves a finished answer without its metrics where History and Export read it", async () => {
    const running = { ...baseRecord, answer: "", status: "running" }
    const values = new Map<string, unknown>([["history", [running]]])
    // IndexedDB only has room without metrics; localStorage would take both.
    setIndexedDB(values, { rejectsWrite: (value) => JSON.stringify(value).includes("critiqueActivity") })
    const store = new BrowserStorage()
    await store.saveHistory({ ...baseRecord, critiqueActivity: [] })

    expect(await store.listHistory()).toEqual([baseRecord])
    expect(JSON.parse(await store.exportJSON()).history).toEqual([baseRecord])
    expect(local.has("assembly:history")).toBe(false)
  })

  it("does not report a save or a clear that History and Export cannot see", async () => {
    const running = { ...baseRecord, answer: "", status: "running" }
    const values = new Map<string, unknown>([["history", [running]]])
    setIndexedDB(values, { rejectsWrite: () => true })
    const store = new BrowserStorage()

    await expect(store.saveHistory(baseRecord)).rejects.toBeInstanceOf(StorageError)
    await expect(store.clearHistory()).rejects.toBeInstanceOf(StorageError)
    expect(await store.listHistory()).toEqual([running])
    expect(local.has("assembly:history")).toBe(false)
  })

  it("still falls back to localStorage when IndexedDB opens but cannot be read", async () => {
    setIndexedDB(new Map(), { rejectsWrite: () => true, readable: false })
    local.set("assembly:history", "[]")
    local.set("assembly:usage", "[]")
    const store = new BrowserStorage()
    await store.saveHistory(baseRecord)
    expect(await store.listHistory()).toEqual([baseRecord])
  })

  describe("import confirmation", () => {
    const exported = (...history: object[]) => JSON.stringify({ version: 1, history, usage: [] })
    const run = (id: string, extra: object = {}) => ({ ...baseRecord, id, ...extra })

    it("reports what would change before writing anything", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("replaced"))
      await store.saveHistory(run("kept"))
      const before = await store.exportJSON()
      const confirm = vi.fn(async () => {
        expect(await store.exportJSON()).toBe(before)
        return true
      })
      const summary = { added: 1, replaced: 1, kept: 1, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 }
      const file = exported(
        run("new"), run("replaced", { answer: "Option B." }), run("kept", { answer: "", status: "running" }),
      )
      expect(await store.importJSON(file, confirm)).toEqual(summary)
      expect(confirm.mock.calls).toEqual([[summary]])
      expect(await store.getHistory("new")).not.toBeNull()
      expect((await store.getHistory("replaced"))?.answer).toBe("Option B.")
      expect((await store.getHistory("kept"))?.answer).toBe(baseRecord.answer)
    })

    it("changes nothing when it is declined", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("saved"))
      const before = await store.exportJSON()
      expect(await store.importJSON(exported(run("new")), async () => false)).toBeNull()
      expect(await store.exportJSON()).toBe(before)
    })

    it.each([
      ["malformed JSON", "{nope", /valid JSON/],
      ["an invalid record", exported(run("new"), { id: "broken" }), /invalid history record at row 2/],
      ["another version", JSON.stringify({ version: 2, history: [], usage: [] }), /Unsupported/],
    ])("rejects %s without asking", async (_name, text, message) => {
      const store = new BrowserStorage()
      await store.saveHistory(run("saved"))
      const before = await store.exportJSON()
      const confirm = vi.fn(async () => true)
      await expect(store.importJSON(text, confirm)).rejects.toThrow(message)
      expect(confirm).not.toHaveBeenCalled()
      expect(await store.exportJSON()).toBe(before)
    })

    it("counts the runs beyond the limit and keeps every saved run", async () => {
      const saved = Array.from({ length: 199 }, (_, i) => run(`saved-${i}`))
      local.set("assembly:history", JSON.stringify(saved))
      const store = new BrowserStorage()
      const summary = { added: 1, replaced: 1, kept: 0, leftOut: 2, metricsRemoved: 0, usageLeftOut: 0 }
      const file = exported(run("new-1"), run("new-2"), run("new-3"), run("saved-198"))
      expect(await store.importJSON(file, async () => true)).toEqual(summary)
      const ids = (await store.listHistory()).map((item) => item.id)
      expect(ids).toHaveLength(200)
      expect(ids).toEqual(expect.arrayContaining([...saved.map((item) => item.id), "new-1"]))
    })

    it("counts runs of a file that is itself over the limit", async () => {
      const file = exported(...Array.from({ length: 203 }, (_, i) => run(`new-${i}`)))
      const confirm = vi.fn(async () => true)
      const summary = { added: 200, replaced: 0, kept: 0, leftOut: 3, metricsRemoved: 0, usageLeftOut: 0 }
      expect(await new BrowserStorage().importJSON(file, confirm)).toEqual(summary)
      expect(confirm.mock.calls).toEqual([[summary]])
    })

    it("reports when a full storage removes run metrics", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("saved", { critiqueActivity: [] }))
      const setItem = window.localStorage.setItem
      window.localStorage.setItem = (key, value) => {
        if (value.includes("critiqueActivity")) throw new DOMException("Full", "QuotaExceededError")
        setItem(key, value)
      }
      expect(await store.importJSON(exported())).toEqual({
        added: 0, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 1, usageLeftOut: 0,
      })
      expect(await store.getHistory("saved")).toEqual(run("saved"))
    })

    it.each([true, false])("asks before a full storage removes run metrics (accepted: %s)", async (accepted) => {
      const store = new BrowserStorage()
      await store.saveHistory(run("saved", { critiqueActivity: [] }))
      const before = await store.exportJSON()
      const setItem = window.localStorage.setItem
      window.localStorage.setItem = (key, value) => {
        if (value.includes("critiqueActivity")) throw new DOMException("Full", "QuotaExceededError")
        setItem(key, value)
      }
      const full = { added: 1, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 }
      const reduced = { ...full, metricsRemoved: 1, usageLeftOut: 0 }
      const confirm = vi.fn(async (summary: object) => {
        expect(await store.exportJSON()).toBe(before)
        return summary === confirm.mock.calls[0][0] || accepted
      })
      expect(await store.importJSON(exported(run("new")), confirm)).toEqual(accepted ? reduced : null)
      expect(confirm.mock.calls).toEqual([[full], [reduced]])
      if (accepted) expect(await store.getHistory("saved")).toEqual(run("saved"))
      else expect(await store.exportJSON()).toBe(before)
    })

    it("asks again when even more run metrics have to be removed", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("saved", { critiqueActivity: [] }))
      // Over the size limit with the new run's metrics. Without them it fits,
      // but the browser then has no room for the saved run's metrics either.
      const encode = TextEncoder.prototype.encode
      const spy = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, text) {
        const isBackup = text?.startsWith("{\n")
        const tooLarge = isBackup && JSON.parse(text!).history.some((item: HistoryRecord) => item.id === "new" && item.critiqueActivity)
        return tooLarge ? { byteLength: MAX_BACKUP_EXPORT_BYTES + 1 } as Uint8Array<ArrayBuffer> : encode.call(this, text)
      })
      const setItem = window.localStorage.setItem
      window.localStorage.setItem = (key, value) => {
        if (value.includes("critiqueActivity")) throw new DOMException("Full", "QuotaExceededError")
        setItem(key, value)
      }
      const confirm = vi.fn(async () => true)
      try {
        await store.importJSON(exported(run("new", { critiqueActivity: [] })), confirm)
      } finally {
        spy.mockRestore()
      }
      const summary = { added: 1, replaced: 0, kept: 0, leftOut: 0 }
      expect(confirm.mock.calls).toEqual([
        [{ ...summary, metricsRemoved: 1, usageLeftOut: 0 }],
        [{ ...summary, metricsRemoved: 2, usageLeftOut: 0 }],
      ])
    })

    it("reports a failed rollback instead of asking again", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("saved", { critiqueActivity: [] }))
      const setItem = window.localStorage.setItem
      const dispatchEvent = vi.fn()
      Object.assign(window, { dispatchEvent })
      let writes = 0
      window.localStorage.setItem = (key, value) => {
        // The history is written. Then the usage and the rollback both fail.
        if (key !== "assembly:history-lock") {
          writes += 1
          if (writes > 1) throw new DOMException("Full", "QuotaExceededError")
        }
        setItem(key, value)
      }
      const confirm = vi.fn(async () => true)
      await expect(store.importJSON(exported(run("new")), confirm)).rejects.toThrow(/rollback could not be confirmed/)
      expect(confirm).toHaveBeenCalledOnce()
      // The lists show what is really saved now.
      expect(dispatchEvent).toHaveBeenCalledOnce()
    })

    it("does not overwrite usage that is saved during an import", async () => {
      const usage = [{ provider: "groq", model: "newer", count: 9, tokens: 90 }]
      const values = new Map<string, unknown>()
      setIndexedDB(values, { rejectsWrite: () => false })
      const store = new BrowserStorage()
      let saving: Promise<void> | undefined
      const get = values.get.bind(values)
      values.get = (key) => {
        // A run ends right after the import has read the usage.
        if (key === "usage") saving ??= store.setUsage(usage)
        return get(key)
      }
      await store.importJSON(exported(run("new")))
      await saving
      expect(await store.getUsage()).toEqual(usage)
    })

    it("asks again when the history changed while the question was open", async () => {
      const store = new BrowserStorage()
      const confirm = vi.fn(async () => {
        // The run finishes and is saved while the first question is open.
        if (confirm.mock.calls.length === 1) await store.saveHistory(run("new"))
        return true
      })
      await store.importJSON(exported(run("new")), confirm)
      expect(confirm.mock.calls).toEqual([
        [{ added: 1, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 }],
        [{ added: 0, replaced: 1, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 }],
      ])
    })

    it("asks again when other runs are affected, even if the counts are the same", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("a"))
      const confirm = vi.fn(async () => {
        if (confirm.mock.calls.length === 1) {
          await store.deleteHistory("a")
          await store.saveHistory(run("b"))
        }
        return true
      })
      await store.importJSON(exported(run("a"), run("b")), confirm)
      const summary = { added: 1, replaced: 1, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 }
      expect(confirm.mock.calls).toEqual([[summary], [summary]])
    })

    it.each([true, false])("asks again when a run it replaces gets a newer answer (accepted: %s)", async (accepted) => {
      const store = new BrowserStorage()
      await store.saveHistory(run("a", { answer: "", status: "running" }))
      const confirm = vi.fn(async () => {
        if (confirm.mock.calls.length > 1) return accepted
        await store.saveHistory(run("a", { answer: "Newer answer." }))
        return true
      })
      await store.importJSON(exported(run("a", { answer: "Answer in the file." })), confirm)
      expect(confirm).toHaveBeenCalledTimes(2)
      expect((await store.getHistory("a"))?.answer).toBe(accepted ? "Answer in the file." : "Newer answer.")
    })

    it("asks once when a saved run has an activity entry without a time", async () => {
      local.set("assembly:history", JSON.stringify([run("a", { feed: [{ id: "f", message: "Started", type: "info" }] })]))
      const store = new BrowserStorage()
      const confirm = vi.fn(async () => {
        // The clock moves on while the question is open.
        await new Promise((resolve) => setTimeout(resolve, 5))
        return confirm.mock.calls.length < 3
      })
      expect(await store.importJSON(exported(run("a")), confirm)).not.toBeNull()
      expect(confirm).toHaveBeenCalledOnce()
    })

    it("reads a saved run the same way every time", async () => {
      local.set("assembly:history", JSON.stringify([run("a", { feed: [{ id: "f", message: "Started", type: "info" }] })]))
      const feed = (await new BrowserStorage().getHistory("a"))?.feed
      expect(feed).toEqual([{ id: "f", message: "Started", type: "info", timestamp: baseRecord.created_at }])
    })

    it("does not ask again when only other runs change", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("a"))
      const confirm = vi.fn(async () => {
        await store.saveHistory(run("other"))
        return true
      })
      await store.importJSON(exported(run("a", { answer: "Answer in the file." })), confirm)
      expect(confirm).toHaveBeenCalledOnce()
      expect(await store.getHistory("other")).toEqual(run("other"))
    })

    it("counts the usage totals that do not fit", async () => {
      const usage = (model: string, count: number) => ({ provider: "groq", model, count, tokens: count })
      const store = new BrowserStorage()
      await store.setUsage(Array.from({ length: 199 }, (_, i) => usage(`saved-${i}`, 1)))
      const file = JSON.stringify({
        version: 1, history: [],
        usage: [usage("saved-0", 5), ...Array.from({ length: 203 }, (_, i) => usage(`new-${i}`, 1))],
      })
      const confirm = vi.fn(async () => true)
      const summary = { added: 0, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 202 }
      expect(await store.importJSON(file, confirm)).toEqual(summary)
      expect(confirm.mock.calls).toEqual([[summary]])
      const saved = await store.getUsage()
      expect(saved).toHaveLength(200)
      expect(saved[0]).toEqual(usage("saved-0", 5))
      expect(saved[199]).toEqual(usage("new-0", 1))
    })

    it("keeps the saved history when the write fails after confirming", async () => {
      const store = new BrowserStorage()
      await store.saveHistory(run("saved"))
      const before = local.get("assembly:history")
      setLocalStorage({ full: true })
      // Nothing was written, so there is nothing to roll back or to warn about.
      await expect(store.importJSON(exported(run("new")), async () => true)).rejects.toThrow(/unavailable or full/)
      expect(local.get("assembly:history")).toBe(before)
    })
  })

  it("measures the history once when it fits", async () => {
    const store = new BrowserStorage()
    const encode = vi.spyOn(TextEncoder.prototype, "encode")
    await store.saveHistory({ ...baseRecord, critiqueActivity: [] })
    expect(encode).toHaveBeenCalledTimes(1)
    encode.mockRestore()
  })

  it.each(["running", "interrupted"])(
    "does not replace a finished answer with the %s copy from an older backup",
    async (status) => {
      const store = new BrowserStorage()
      await store.saveHistory({ ...baseRecord, id: "unfinished", answer: "", status })
      await store.saveHistory({ ...baseRecord, id: "other" })
      const backup = await store.exportJSON()
      await store.saveHistory({ ...baseRecord, id: "unfinished", answer: "Finished later." })
      await store.deleteHistory("other")

      await store.importJSON(backup)
      expect(await store.getHistory("unfinished")).toMatchObject({
        answer: "Finished later.",
        status: "completed",
      })
      expect(await store.getHistory("other")).not.toBeNull()
    },
  )

  it("does not reopen a run that ended without an answer after the backup was made", async () => {
    const store = new BrowserStorage()
    await store.saveHistory({ ...baseRecord, answer: "", status: "running" })
    const backup = await store.exportJSON()
    await store.saveHistory({ ...baseRecord, answer: "", status: "failed" })

    await store.importJSON(backup)
    expect((await store.getHistory("run-1"))?.status).toBe("failed")
  })

  it("keeps stored run metrics when a backup from an older version has none", async () => {
    const metrics = {
      consensusMetrics: { factors: null, weights: null, new_info_rate: 0.5, score_basis: "weighted" as const },
      critiqueActivity: [],
    }
    const store = new BrowserStorage()
    await store.saveHistory({ ...baseRecord, ...metrics })
    const olderBackup = (answer: string) =>
      JSON.stringify({ version: 1, history: [{ ...baseRecord, answer }], usage: [] })

    await store.importJSON(olderBackup(baseRecord.answer))
    expect(await store.getHistory("run-1")).toEqual({ ...baseRecord, ...metrics })

    // The metrics describe one answer, so they are not attached to another one.
    await store.importJSON(olderBackup("A different answer."))
    expect(await store.getHistory("run-1")).toEqual({ ...baseRecord, answer: "A different answer." })
  })

  it("imports a backup without its run metrics when only the metrics exceed the size limit", async () => {
    const metrics = { critiqueActivity: [] }
    const large = (id: string) => ({ ...baseRecord, id, answer: "€".repeat(240_000) })
    const current = [{ ...large("current"), ...metrics }, ...Array.from({ length: 35 }, (_, i) => large(`current-${i}`))]
    const older = Array.from({ length: 35 }, (_, i) => large(`backup-${i}`))
    const last = { ...baseRecord, id: "backup-last", answer: "" }
    const free = MAX_BACKUP_EXPORT_BYTES - calculateBackupSerializedBytes([...current, ...older, last], [])
    const filled = { ...last, answer: "€".repeat(Math.floor(free / 3 / 2)) }
    const filler = { ...last, id: "backup-filler", answer: "" }
    const rest = MAX_BACKUP_EXPORT_BYTES
      - calculateBackupSerializedBytes([...current, ...older, filled, filler], [])
    const history = [...older, filled, { ...filler, answer: "€".repeat(Math.floor(rest / 3)) + "a".repeat(rest % 3) }]

    local.set("assembly:history", JSON.stringify(current))
    const store = new BrowserStorage()
    await store.importJSON(JSON.stringify({
      version: 1,
      history: history.map((record) => ({ ...record, ...metrics })),
      usage: [],
    }))
    expect(await store.listHistory()).toHaveLength(current.length + history.length)
    expect(await store.getHistory("backup-last")).toEqual(filled)
    // The runs that were already saved keep their metrics.
    expect(await store.getHistory("current")).toMatchObject(metrics)

    // Without room even for the answers, the message says what to do.
    await expect(store.importJSON(JSON.stringify({ version: 1, history: [large("one-more")], usage: [] })))
      .rejects.toThrow(/together exceed 50 MiB\. No saved data was changed\. .*delete runs/)
    expect(await store.getHistory("one-more")).toBeNull()
    expect(await store.getHistory("current")).toMatchObject(metrics)
  }, 30_000)

  it("round-trips run metrics with zeros and keeps older records without them", async () => {
    const metrics = {
      consensusMetrics: {
        factors: {
          agreement: 1,
          calibrated_confidence: 0.7,
          evidence_quality: 0,
          contradiction_ratio: 0,
          stability: 0,
        },
        weights: null,
        new_info_rate: 0,
        score_basis: "no_sources" as const,
      },
      critiqueActivity: [
        { round: 2, kind: "debate" as const, attempted: 2, completed: 0, failed: 2, independent_reruns: 0 },
      ],
    }
    const source = new BrowserStorage()
    await source.saveHistory({ ...baseRecord, id: "with-metrics", ...metrics })
    await source.saveHistory({ ...baseRecord, id: "no-critiques", critiqueActivity: [] })
    await source.saveHistory({ ...baseRecord, id: "legacy" })
    const exported = await source.exportJSON()

    local.clear()
    const restored = new BrowserStorage()
    await restored.importJSON(exported)

    expect(await restored.getHistory("with-metrics")).toMatchObject(metrics)
    expect((await restored.getHistory("no-critiques"))?.critiqueActivity).toEqual([])
    const legacy = await restored.getHistory("legacy")
    expect(legacy).not.toHaveProperty("consensusMetrics")
    expect(legacy).not.toHaveProperty("critiqueActivity")
  })

  it("restores run metrics from a backup after an older version removed them", async () => {
    const consensusMetrics = {
      factors: null,
      weights: null,
      new_info_rate: 0.5,
      score_basis: "weighted" as const,
    }
    const store = new BrowserStorage()
    await store.saveHistory({ ...baseRecord, consensusMetrics, critiqueActivity: [] })
    const backup = await store.exportJSON()

    // An older version rewrites the record with only the fields it knows.
    await store.saveHistory(baseRecord)
    expect(await store.getHistory("run-1")).toEqual(baseRecord)

    await store.importJSON(backup)
    expect(await store.getHistory("run-1")).toEqual({
      ...baseRecord,
      consensusMetrics,
      critiqueActivity: [],
    })
  })

  it("lists a run whose save has only just started", async () => {
    const store = new BrowserStorage()
    const saving = store.saveHistory({ ...baseRecord, answer: "", status: "running" })
    expect((await store.listHistory()).map((item) => item.id)).toEqual([baseRecord.id])
    await saving
  })

  it("serializes concurrent saveHistory mutations without dropping updates", async () => {
    const store = new BrowserStorage()
    const createdAt = new Date().toISOString()
    await Promise.all([
      store.saveHistory({
        id: "concurrent-1",
        question: "Q1",
        answer: "",
        status: "interrupted",
        created_at: createdAt,
        minutes: 3,
      }),
      store.saveHistory({
        id: "concurrent-2",
        question: "Q2",
        answer: "",
        status: "interrupted",
        created_at: createdAt,
        minutes: 3,
      }),
    ])

    const all = await store.listHistory()
    expect(all.map((item) => item.id).sort()).toEqual(["concurrent-1", "concurrent-2"])
  })

  it("serializes two BrowserStorage instances sharing IndexedDB when Web Locks is unavailable", async () => {
    vi.stubGlobal("navigator", {})
    const values = new Map<string, unknown>()
    type TxOp = { op: "get" | "put" | "delete"; key: string }
    const transactions: Array<{ id: number; mode: string; ops: TxOp[] }> = []
    let nextTxId = 0
    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: { result?: unknown; onsuccess?: () => void } = {
          result: {
            objectStoreNames: { contains: () => true },
            transaction: (_store: string, mode: string) => {
              const record = { id: ++nextTxId, mode, ops: [] as TxOp[] }
              transactions.push(record)
              const tx: { oncomplete?: () => void; onabort?: () => void; error?: Error } = {}
              return Object.assign(tx, {
                objectStore: () => ({
                  get: (key: string) => {
                    record.ops.push({ op: "get", key })
                    const rq: { result?: unknown; onsuccess?: () => void } = {}
                    queueMicrotask(() => {
                      rq.result = structuredClone(values.get(key))
                      rq.onsuccess?.()
                    })
                    return rq
                  },
                  put: (value: unknown, key: string) => {
                    record.ops.push({ op: "put", key })
                    queueMicrotask(() => {
                      values.set(key, structuredClone(value))
                      tx.oncomplete?.()
                    })
                  },
                  delete: (key: string) => {
                    record.ops.push({ op: "delete", key })
                    queueMicrotask(() => {
                      values.delete(key)
                      tx.oncomplete?.()
                    })
                  },
                }),
                abort: () => tx.onabort?.(),
              })
            },
            close: () => {},
          },
        }
        queueMicrotask(() => req.onsuccess?.())
        return req
      },
    })

    const assertAtomicHistoryWrites = (fromIndex: number, expectedWrites: number) => {
      const historyPuts = transactions
        .slice(fromIndex)
        .filter((tx) => tx.ops.some((entry) => entry.op === "put" && entry.key === "history"))
      expect(historyPuts).toHaveLength(expectedWrites)
      for (const tx of historyPuts) {
        expect(tx.mode).toBe("readwrite")
        const readIndex = tx.ops.findIndex((entry) => entry.op === "get" && entry.key === "history")
        const writeIndex = tx.ops.findIndex((entry) => entry.op === "put" && entry.key === "history")
        expect(readIndex).toBeGreaterThanOrEqual(0)
        expect(readIndex).toBeLessThan(writeIndex)
      }
    }

    const tabA = new BrowserStorage()
    const tabB = new BrowserStorage()

    const saveStart = transactions.length
    await Promise.all([
      tabA.saveHistory({ ...baseRecord, id: "tab-a-run" }),
      tabB.saveHistory({ ...baseRecord, id: "tab-b-run" }),
    ])
    expect((await tabA.listHistory()).map((item) => item.id).sort()).toEqual(["tab-a-run", "tab-b-run"])
    assertAtomicHistoryWrites(saveStart, 2)

    // Delete from one tab while the other saves a new record.
    const deleteSaveStart = transactions.length
    await Promise.all([
      tabA.deleteHistory("tab-a-run"),
      tabB.saveHistory({ ...baseRecord, id: "tab-b-run-2" }),
    ])
    expect((await tabB.listHistory()).map((item) => item.id).sort()).toEqual(["tab-b-run", "tab-b-run-2"])
    assertAtomicHistoryWrites(deleteSaveStart, 2)

    // Clearing in one tab and saving in another must never leave corrupt state.
    const clearSaveStart = transactions.length
    await Promise.all([
      tabA.clearHistory(),
      tabB.saveHistory({ ...baseRecord, id: "after-clear" }),
    ])
    const afterClearIds = (await tabA.listHistory()).map((item) => item.id)
    expect([[], ["after-clear"]]).toContainEqual(afterClearIds)
    assertAtomicHistoryWrites(clearSaveStart, 1)

    // Import confirmation runs outside the lock so another tab can save meanwhile,
    // and revalidation inside the transaction prompts again before writing.
    await tabA.clearHistory()
    await tabA.saveHistory({ ...baseRecord, id: "existing" })
    const backup = JSON.stringify({
      version: 1,
      history: [{ ...baseRecord, id: "imported-run" }],
      usage: [],
    })
    const confirm = vi.fn(async () => {
      if (confirm.mock.calls.length === 1) {
        await tabB.saveHistory({ ...baseRecord, id: "imported-run", answer: "Saved by tab B." })
      }
      return true
    })
    const importStart = transactions.length
    await tabA.importJSON(backup, confirm)
    expect(confirm).toHaveBeenCalledTimes(2)
    expect((await tabA.listHistory()).map((item) => item.id).sort()).toEqual(["existing", "imported-run"])
    assertAtomicHistoryWrites(importStart, 2)
    const releasedIdb = local.get("assembly:history-lock")
    expect(releasedIdb).toBeDefined()
    expect(JSON.parse(releasedIdb!).expiresAt).toBe("0".repeat(16))
  })

  it("coordinates history mutations through navigator.locks when Web Locks is available", async () => {
    const lockCalls: Array<{ name: string; mode: string }> = []
    vi.stubGlobal("navigator", {
      locks: {
        request: async <T>(
          name: string,
          options: { mode: string },
          callback: () => Promise<T>,
        ) => {
          lockCalls.push({ name, mode: options.mode })
          return callback()
        },
      },
    })

    const tabA = new BrowserStorage()
    const tabB = new BrowserStorage()
    await Promise.all([
      tabA.saveHistory({ ...baseRecord, id: "wl-a" }),
      tabB.saveHistory({ ...baseRecord, id: "wl-b" }),
    ])
    expect((await tabA.listHistory()).map((item) => item.id).sort()).toEqual(["wl-a", "wl-b"])
    expect(lockCalls).toEqual([
      { name: "assembly:history-lock", mode: "exclusive" },
      { name: "assembly:history-lock", mode: "exclusive" },
    ])
    expect(local.has("assembly:history-lock")).toBe(false)
  })

  it("preserves concurrent saves and releases the localStorage lease lock when IndexedDB and Web Locks are unavailable", async () => {
    vi.stubGlobal("navigator", {})
    const tabA = new BrowserStorage()
    const tabB = new BrowserStorage()

    await Promise.all([
      tabA.saveHistory({ ...baseRecord, id: "ls-a" }),
      tabB.saveHistory({ ...baseRecord, id: "ls-b" }),
    ])
    expect((await tabA.listHistory()).map((item) => item.id).sort()).toEqual(["ls-a", "ls-b"])
    const released = local.get("assembly:history-lock")
    expect(released).toBeDefined()
    expect(JSON.parse(released!).expiresAt).toBe("0".repeat(16))
  })

  it("coordinates independent module contexts through the localStorage lease lock and rejects on timeout", async () => {
    vi.stubGlobal("navigator", {})

    // Load two independent copies of storage.ts so they do not share sharedHistoryLock.
    vi.resetModules()
    const modA = await import("./storage")
    vi.resetModules()
    const modB = await import("./storage")
    const tabA = new modA.BrowserStorage()
    const tabB = new modB.BrowserStorage()

    await Promise.all([
      tabA.saveHistory({ ...baseRecord, id: "iso-a" }),
      tabB.saveHistory({ ...baseRecord, id: "iso-b" }),
    ])
    expect((await tabA.listHistory()).map((item) => item.id).sort()).toEqual(["iso-a", "iso-b"])
    const releasedIso = local.get("assembly:history-lock")
    expect(releasedIso).toBeDefined()
    expect(JSON.parse(releasedIso!).expiresAt).toBe("0".repeat(16))

    // When another tab holds an unexpired lease past the wait deadline, do not
    // run the non-transactional localStorage fallback unlocked.
    const realNow = Date.now
    let calls = 0
    vi.spyOn(Date, "now").mockImplementation(() => {
      calls += 1
      return calls <= 2 ? 1_000 : 10_000
    })
    local.set("assembly:history-lock", JSON.stringify({ token: "other-tab", expiresAt: 60_000 }))
    try {
      await expect(tabA.saveHistory({ ...baseRecord, id: "should-timeout" })).rejects.toBeInstanceOf(modA.StorageError)
      expect((await tabA.listHistory()).map((item) => item.id)).not.toContain("should-timeout")
    } finally {
      Date.now = realNow
      local.delete("assembly:history-lock")
    }
  })

  it("rejects localStorage fallback mutations when indexedDB is defined but unusable and another tab holds a lease", async () => {
    vi.stubGlobal("navigator", {})
    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: { error?: Error; onerror?: () => void } = {
          error: new Error("IndexedDB blocked"),
        }
        queueMicrotask(() => req.onerror?.())
        return req
      },
    })

    local.set("assembly:history", JSON.stringify([{ ...baseRecord, id: "existing" }]))
    local.set(
      "assembly:history-lock",
      JSON.stringify({ token: "other-tab", expiresAt: Number.MAX_SAFE_INTEGER }),
    )

    const realNow = Date.now
    let now = 1_000
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 6_000
      return now
    })

    const tab = new BrowserStorage()
    const backup = JSON.stringify({
      version: 1,
      history: [{ ...baseRecord, id: "imported" }],
      usage: [],
    })
    try {
      await expect(tab.saveHistory({ ...baseRecord, id: "blocked-save" })).rejects.toBeInstanceOf(StorageError)
      await expect(tab.deleteHistory("existing")).rejects.toBeInstanceOf(StorageError)
      await expect(tab.clearHistory()).rejects.toBeInstanceOf(StorageError)
      await expect(tab.importJSON(backup)).rejects.toBeInstanceOf(StorageError)
      expect((await tab.listHistory()).map((item) => item.id)).toEqual(["existing"])
    } finally {
      Date.now = realNow
      local.delete("assembly:history-lock")
    }
  })

  it("deterministically serializes independent modules when paused between reading and writing history", async () => {
    vi.stubGlobal("navigator", {})

    let releasePause!: () => void
    const pauseGate = new Promise<void>((resolve) => {
      releasePause = resolve
    })
    let markTabAPaused!: () => void
    const tabAPaused = new Promise<void>((resolve) => {
      markTabAPaused = resolve
    })

    // Reject IndexedDB opens so tabs fall back to localStorage, and deterministically
    // pause Tab A's fallback read-modify-write right after it reads "assembly:history"
    // (on the open() call inside getUsage()).
    let openCount = 0
    vi.stubGlobal("indexedDB", {
      open: () => {
        openCount += 1
        const current = openCount
        const req: { error?: Error; onerror?: () => void } = {
          error: new Error("IndexedDB unavailable"),
        }
        if (current === 4) {
          markTabAPaused()
          void pauseGate.then(() => req.onerror?.())
        } else {
          queueMicrotask(() => req.onerror?.())
        }
        return req
      },
    })

    vi.resetModules()
    const modA = await import("./storage")
    vi.resetModules()
    const modB = await import("./storage")
    const tabA = new modA.BrowserStorage()
    const tabB = new modB.BrowserStorage()

    const readEvents: string[] = []
    const origGetItem = window.localStorage.getItem
    window.localStorage.getItem = (key: string) => {
      if (key === "assembly:history") readEvents.push(key)
      return origGetItem(key)
    }

    try {
      const saveA = tabA.saveHistory({ ...baseRecord, id: "det-a" })
      await tabAPaused
      expect(readEvents).toHaveLength(1)

      const saveB = tabB.saveHistory({ ...baseRecord, id: "det-b" })
      await new Promise((resolve) => setTimeout(resolve, 60))
      // Tab B must still be waiting on Tab A's lease instead of reading stale history.
      expect(readEvents).toHaveLength(1)

      releasePause()
      await Promise.all([saveA, saveB])
      expect((await tabA.listHistory()).map((item) => item.id).sort()).toEqual(["det-a", "det-b"])
      const releasedDet = local.get("assembly:history-lock")
      expect(releasedDet).toBeDefined()
      expect(JSON.parse(releasedDet!).expiresAt).toBe("0".repeat(16))
    } finally {
      window.localStorage.getItem = origGetItem
      local.delete("assembly:history-lock")
    }
  })

  it("reuses the reserved fixed-width lease slot when full and explains quota failure without one", async () => {
    vi.stubGlobal("navigator", {})
    const tab = new BrowserStorage()

    // First save provisions the fixed-width lease slot.
    await tab.saveHistory({ ...baseRecord, id: "quota-keep" })
    const slotLength = local.get("assembly:history-lock")?.length ?? 0
    expect(slotLength).toBeGreaterThan(0)

    // Simulate quota exhaustion: rejecting any new key or growing an existing key.
    const origSetItem = window.localStorage.setItem
    window.localStorage.setItem = (key: string, value: string) => {
      const current = local.get(key)
      if (current === undefined || value.length > current.length) {
        const err = new Error("Quota exceeded")
        err.name = "QuotaExceededError"
        throw err
      }
      origSetItem(key, value)
    }

    try {
      await tab.deleteHistory("quota-keep")
      expect(await tab.listHistory()).toEqual([])
      expect(local.get("assembly:history-lock")?.length).toBe(slotLength)

      // Without a reserved slot on an already-full store, never proceed unlocked.
      local.delete("assembly:history-lock")
      await expect(tab.deleteHistory("quota-keep")).rejects.toThrow(/Free some browser storage/i)
    } finally {
      window.localStorage.setItem = origSetItem
      local.delete("assembly:history-lock")
    }
  })

  it("retries persistUsageWithRetry on transient lock StorageError and succeeds", async () => {
    const sleep = vi.fn(async () => {})
    const onFailure = vi.fn()
    const setUsage = vi
      .fn<BrowserStorage["setUsage"]>()
      .mockRejectedValueOnce(new StorageError("save data"))
      .mockResolvedValueOnce(undefined)

    const saved = await persistUsageWithRetry(
      { setUsage },
      [{ provider: "openai", model: "gpt-4o", count: 1, tokens: 42 }],
      { retryDelayMs: 50, sleep, onFailure },
    )

    expect(saved).toBe(true)
    expect(setUsage).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(50)
    expect(onFailure).not.toHaveBeenCalled()
  })

  it("fails fast without sleeping when persistUsageWithRetry hits a quota-full StorageError", async () => {
    const sleep = vi.fn(async () => {})
    const onFailure = vi.fn()
    const quotaError = new StorageError(
      "save data",
      "Browser storage is full, so the history lock couldn't be saved. Free some browser storage and try again.",
    )
    const setUsage = vi.fn<BrowserStorage["setUsage"]>().mockRejectedValue(quotaError)

    const saved = await persistUsageWithRetry(
      { setUsage },
      [{ provider: "openai", model: "gpt-4o", count: 1, tokens: 42 }],
      { retryDelayMs: 50, sleep, onFailure },
    )

    expect(saved).toBe(false)
    expect(setUsage).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledWith(quotaError)
  })

  it("reports final failure after persistUsageWithRetry exhausts maxAttempts", async () => {
    const sleep = vi.fn(async () => {})
    const onFailure = vi.fn()
    const lockError = new StorageError("save data")
    const setUsage = vi.fn<BrowserStorage["setUsage"]>().mockRejectedValue(lockError)

    const saved = await persistUsageWithRetry(
      { setUsage },
      [{ provider: "openai", model: "gpt-4o", count: 1, tokens: 42 }],
      { maxAttempts: 2, retryDelayMs: 25, sleep, onFailure },
    )

    expect(saved).toBe(false)
    expect(setUsage).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(onFailure).toHaveBeenCalledWith(lockError)
  })

  it("merges run usage delta atomically across an intervening import and retry", async () => {
    vi.stubGlobal("indexedDB", undefined)
    vi.stubGlobal("navigator", {})
    const tab = new BrowserStorage()
    const initial = [{ provider: "openai", model: "gpt-4o", count: 1, tokens: 10 }]
    const imported = { provider: "anthropic", model: "claude", count: 9, tokens: 90 }
    const runDelta = { provider: "run", model: "", count: 1, tokens: 20 }
    const otherRun = { provider: "run", model: "", count: 1, tokens: 35 }
    await tab.setUsage(initial)

    // Simulate an import landing between pre-run read and run.finished.
    await tab.setUsage([...initial, imported])

    const origAppend = tab.appendUsageEntries.bind(tab)
    const appendSpy = vi
      .spyOn(tab, "appendUsageEntries")
      .mockRejectedValueOnce(new StorageError("save data"))
      .mockImplementation(origAppend)
    const sleep = vi.fn(async () => {
      // Simulate another tab's run saving usage during the retry delay.
      await origAppend([otherRun])
    })
    const onFailure = vi.fn()

    const saved = await persistUsageWithRetry(tab, [runDelta], {
      retryDelayMs: 10,
      sleep,
      onFailure,
    })

    expect(saved).toBe(true)
    expect(appendSpy).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(onFailure).not.toHaveBeenCalled()
    expect(await tab.getUsage()).toEqual([...initial, imported, otherRun, runDelta])
  })

  it("treats localStorage fallback QuotaExceededError from BrowserStorage.setUsage as non-retryable", async () => {
    vi.stubGlobal("indexedDB", undefined)
    vi.stubGlobal("navigator", {})
    const origSetItem = window.localStorage.setItem
    let usageWrites = 0
    window.localStorage.setItem = (key: string, value: string) => {
      if (key === "assembly:usage") {
        usageWrites += 1
        const err = new Error("Quota exceeded")
        err.name = "QuotaExceededError"
        throw err
      }
      origSetItem(key, value)
    }

    const sleep = vi.fn(async () => {})
    const onFailure = vi.fn()
    try {
      const tab = new BrowserStorage()
      const saved = await persistUsageWithRetry(
        tab,
        [{ provider: "openai", model: "gpt-4o", count: 1, tokens: 42 }],
        { retryDelayMs: 50, sleep, onFailure },
      )

      expect(saved).toBe(false)
      expect(usageWrites).toBe(1)
      expect(sleep).not.toHaveBeenCalled()
      expect(onFailure).toHaveBeenCalledTimes(1)
    } finally {
      window.localStorage.setItem = origSetItem
      local.delete("assembly:history-lock")
    }
  })

  it("prepends feed warnings atomically via appendHistoryFeedEntry and skips missing records", async () => {
    vi.stubGlobal("indexedDB", undefined)
    vi.stubGlobal("navigator", {})
    const tab = new BrowserStorage()
    const warning = {
      id: "delayed-warning-1",
      timestamp: "2027-01-02T07:00:00.000Z",
      message: "Usage totals couldn't be saved on this device.",
      type: "warning" as const,
    }

    // Missing record: leave history untouched and return false.
    expect(await tab.appendHistoryFeedEntry("missing-run", warning)).toBe(false)
    expect(local.get("assembly:history")).toBeUndefined()

    await tab.saveHistory({ ...baseRecord, id: "warn-run", answer: "final answer" })
    expect(await tab.appendHistoryFeedEntry("warn-run", warning)).toBe(true)
    const updated = await tab.getHistory("warn-run")
    expect(updated?.answer).toBe("final answer")
    expect(updated?.feed?.[0]).toEqual(warning)

    // Duplicate call is a no-op.
    expect(await tab.appendHistoryFeedEntry("warn-run", warning)).toBe(false)
    expect((await tab.getHistory("warn-run"))?.feed).toHaveLength(1)

    // Deleted record is never resurrected.
    await tab.deleteHistory("warn-run")
    expect(await tab.appendHistoryFeedEntry("warn-run", warning)).toBe(false)
    expect(await tab.listHistory()).toEqual([])

    // Oversized append beyond MAX_BACKUP_EXPORT_BYTES is rejected without changing saved history.
    await tab.saveHistory({ ...baseRecord, id: "big-run", answer: "keep me" })
    const encode = TextEncoder.prototype.encode
    const encodeSpy = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, text) {
      const isBackup = text?.startsWith("{\n")
      if (isBackup && text?.includes(warning.id)) {
        return { byteLength: MAX_BACKUP_EXPORT_BYTES + 1 } as Uint8Array<ArrayBuffer>
      }
      return encode.call(this, text)
    })
    try {
      expect(await tab.appendHistoryFeedEntry("big-run", warning)).toBe(false)
      expect((await tab.getHistory("big-run"))?.feed).toBeUndefined()
    } finally {
      encodeSpy.mockRestore()
    }
  })

  it("remaps claim assessment citation numbers when malformed sources are removed", async () => {
    const store = new BrowserStorage()
    await store.saveHistory({
      ...baseRecord,
      id: "aligned-sources",
      sources: [
        { id: "bad", url: "javascript:alert(1)", title: "Bad" },
        { id: "s2", url: "https://alpha.example/doc", title: "Alpha" },
        { id: "s3", url: "https://beta.example/doc", title: "Beta" },
      ],
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Removed source claim",
          source_id: "pool-1",
          citation_number: 1,
          status: "not_assessed",
          reason: "Unsafe URL.",
          corroborated: false,
        },
        {
          claim_id: "claim-2",
          claim: "Supported claim",
          source_id: "pool-2",
          citation_number: 2,
          status: "supported",
          reason: "Alpha confirms.",
          corroborated: false,
        },
        {
          claim_id: "claim-3",
          claim: "Contradicted claim",
          source_id: "pool-3",
          citation_number: 3,
          status: "contradicted",
          reason: "Beta contradicts.",
          corroborated: false,
        },
      ],
    })

    const saved = await store.getHistory("aligned-sources")
    expect(saved?.sources?.map((s) => s.url)).toEqual([
      "https://alpha.example/doc",
      "https://beta.example/doc",
    ])
    expect(saved?.claimAssessments).toEqual([
      {
        claim_id: "claim-2",
        claim: "Supported claim",
        source_id: "pool-2",
        citation_number: 1,
        status: "supported",
        reason: "Alpha confirms.",
        corroborated: false,
      },
      {
        claim_id: "claim-3",
        claim: "Contradicted claim",
        source_id: "pool-3",
        citation_number: 2,
        status: "contradicted",
        reason: "Beta contradicts.",
        corroborated: false,
      },
    ])
  })

  it("preserves existing Phase 3 verification and claimAssessments when merging an older-format backup", async () => {
    const store = new BrowserStorage()
    const phase3Verification = {
      agents: 3,
      sources_cited: 1,
      sources_verified: 1,
      claims_supported: 1,
      claims_contradicted: 0,
      claims_insufficient: 0,
      claims_not_assessed: 0,
      claims_corroborated: 0,
    }
    const phase3Assessments = [
      {
        claim_id: "claim-1",
        claim: "Verified fact",
        source_id: "pool-1",
        citation_number: 1,
        status: "supported" as const,
        reason: "Confirmed by source.",
        corroborated: false,
      },
    ]
    await store.saveHistory({
      ...baseRecord,
      sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
      verification: phase3Verification,
      claimAssessments: phase3Assessments,
    })

    const legacyBackup = JSON.stringify({
      version: 1,
      history: [
        {
          ...baseRecord,
          sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
          verification: { agents: 3, sources_verified: 0 },
        },
      ],
      usage: [],
    })

    await store.importJSON(legacyBackup)
    const merged = await store.getHistory("run-1")
    expect(merged?.verification).toEqual(phase3Verification)
    expect(merged?.claimAssessments).toEqual(phase3Assessments)
  })

  it("does not restore stored assessments when an imported backup has a different source list", async () => {
    const store = new BrowserStorage()
    await store.saveHistory({
      ...baseRecord,
      id: "mismatched-sources",
      sources: [
        { id: "s1", url: "https://alpha.example/doc", title: "Alpha" },
        { id: "s2", url: "https://beta.example/doc", title: "Beta" },
      ],
      verification: {
        agents: 3,
        sources_cited: 2,
        sources_verified: 1,
        sources_contradicted: 1,
        claims_supported: 1,
        claims_contradicted: 1,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Supported on Alpha",
          source_id: "pool-1",
          citation_number: 1,
          status: "supported",
          reason: "Alpha confirms.",
          corroborated: false,
        },
        {
          claim_id: "claim-2",
          claim: "Contradicted on Beta",
          source_id: "pool-2",
          citation_number: 2,
          status: "contradicted",
          reason: "Beta contradicts.",
          corroborated: false,
        },
      ],
    })

    const mismatchedBackup = JSON.stringify({
      version: 1,
      history: [
        {
          ...baseRecord,
          id: "mismatched-sources",
          sources: [{ id: "s2", url: "https://beta.example/doc", title: "Beta" }],
          verification: { agents: 3, sources_verified: 0 },
        },
      ],
      usage: [],
    })

    await store.importJSON(mismatchedBackup)
    const merged = await store.getHistory("mismatched-sources")
    expect(merged?.sources?.map((s) => s.url)).toEqual(["https://beta.example/doc"])
    expect(merged?.claimAssessments).toBeUndefined()
    expect(merged?.verification).toEqual({ agents: 3, sources_verified: 0 })
  })

  it("applies the 100-row assessment bound after filtering assessments for removed malformed sources", async () => {
    const store = new BrowserStorage()
    const removedRows = Array.from({ length: 60 }, (_, idx) => ({
      claim_id: `removed-${idx + 1}`,
      claim: `Removed ${idx + 1}`,
      source_id: "pool-1",
      citation_number: 1,
      status: "contradicted" as const,
      reason: "Points to malformed source.",
      corroborated: false,
    }))
    const keptRows = Array.from({ length: 50 }, (_, idx) => ({
      claim_id: `kept-${idx + 1}`,
      claim: `Kept ${idx + 1}`,
      source_id: "pool-2",
      citation_number: 2,
      status: "supported" as const,
      reason: "Confirmed by valid source.",
      corroborated: false,
    }))

    await store.saveHistory({
      ...baseRecord,
      id: "bound-after-filter",
      sources: [
        { id: "bad", url: "javascript:alert(1)", title: "Bad" },
        { id: "good", url: "https://alpha.example/doc", title: "Alpha" },
      ],
      claimAssessments: [...removedRows, ...keptRows],
    })

    const saved = await store.getHistory("bound-after-filter")
    expect(saved?.sources?.map((s) => s.url)).toEqual(["https://alpha.example/doc"])
    expect(saved?.claimAssessments).toHaveLength(50)
    expect(saved?.claimAssessments?.every((a) => a.citation_number === 1 && a.status === "supported")).toBe(true)
  })

  it("does not pair stored assessments with a backup whose Phase 3 verification counts disagree", async () => {
    const store = new BrowserStorage()
    await store.saveHistory({
      ...baseRecord,
      id: "conflicting-summary",
      sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
      verification: {
        agents: 3,
        sources_cited: 1,
        sources_verified: 0,
        sources_contradicted: 1,
        claims_supported: 0,
        claims_contradicted: 1,
        claims_insufficient: 0,
        claims_not_assessed: 0,
        claims_corroborated: 0,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Contested fact",
          source_id: "pool-1",
          citation_number: 1,
          status: "contradicted",
          reason: "Alpha contradicts the claim.",
          corroborated: false,
        },
      ],
    })

    const conflictingBackup = JSON.stringify({
      version: 1,
      history: [
        {
          ...baseRecord,
          id: "conflicting-summary",
          sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
          verification: {
            agents: 3,
            sources_cited: 1,
            sources_verified: 1,
            sources_contradicted: 0,
            claims_supported: 1,
            claims_contradicted: 0,
            claims_insufficient: 0,
            claims_not_assessed: 0,
            claims_corroborated: 0,
          },
        },
      ],
      usage: [],
    })

    await store.importJSON(conflictingBackup)
    const merged = await store.getHistory("conflicting-summary")
    expect(merged?.verification?.claims_supported).toBe(1)
    expect(merged?.claimAssessments).toBeUndefined()
  })

  it("reconciles verification totals when source normalization removes invalid sources", async () => {
    const store = new BrowserStorage()
    await store.saveHistory({
      ...baseRecord,
      id: "reconcile-filtered-sources",
      sources: [
        { id: "bad", url: "javascript:alert(1)", title: "Bad" },
        { id: "good", url: "https://beta.example/doc", title: "Beta" },
      ],
      verification: {
        agents: 3,
        sources_cited: 2,
        sources_verified: 1,
        sources_contradicted: 0,
        claims_supported: 1,
        claims_contradicted: 0,
        claims_insufficient: 0,
        claims_not_assessed: 1,
        claims_corroborated: 0,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Claim on invalid source",
          source_id: "pool-1",
          citation_number: 1,
          status: "supported",
          reason: "Invalid source.",
          corroborated: false,
        },
        {
          claim_id: "claim-2",
          claim: "Unassessed claim on valid source",
          source_id: "pool-2",
          citation_number: 2,
          status: "not_assessed",
          reason: "Not assessed.",
          corroborated: false,
        },
      ],
    })

    const saved = await store.getHistory("reconcile-filtered-sources")
    expect(saved?.sources?.map((s) => s.url)).toEqual(["https://beta.example/doc"])
    expect(saved?.verification?.sources_cited).toBe(1)
    expect(saved?.verification?.sources_verified).toBe(0)
    expect(saved?.verification?.claims_supported).toBe(0)
    expect(saved?.verification?.claims_not_assessed).toBe(1)
  })

  it("clears corroboration flags and counts when source filtering removes a corroborating domain", async () => {
    const store = new BrowserStorage()
    const oversizedUrl = `https://beta.example/${"a".repeat(2060)}`
    await store.saveHistory({
      ...baseRecord,
      id: "reconcile-corroboration",
      sources: [
        { id: "s1", url: "https://alpha.example/doc", title: "Alpha" },
        { id: "s2", url: oversizedUrl, title: "Oversized Beta" },
      ],
      verification: {
        agents: 3,
        sources_cited: 2,
        sources_verified: 2,
        sources_contradicted: 0,
        claims_supported: 2,
        claims_contradicted: 0,
        claims_insufficient: 0,
        claims_not_assessed: 0,
        claims_corroborated: 1,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Corroborated fact",
          source_id: "pool-1",
          citation_number: 1,
          status: "supported",
          reason: "Alpha confirms.",
          corroborated: true,
        },
        {
          claim_id: "claim-1",
          claim: "Corroborated fact",
          source_id: "pool-2",
          citation_number: 2,
          status: "supported",
          reason: "Beta confirms.",
          corroborated: true,
        },
      ],
    })

    const saved = await store.getHistory("reconcile-corroboration")
    expect(saved?.sources?.map((s) => s.url)).toEqual(["https://alpha.example/doc"])
    expect(saved?.claimAssessments).toHaveLength(1)
    expect(saved?.claimAssessments?.[0]?.corroborated).toBe(false)
    expect(saved?.verification?.sources_cited).toBe(1)
    expect(saved?.verification?.sources_verified).toBe(1)
    expect(saved?.verification?.claims_corroborated).toBe(0)
  })

  it("does not treat sibling subdomains as independent domains after filtering the independent source", async () => {
    const store = new BrowserStorage()
    const oversizedIndependentUrl = `https://independent.org/${"a".repeat(2060)}`
    await store.saveHistory({
      ...baseRecord,
      id: "reconcile-sibling-subdomains",
      sources: [
        { id: "s1", url: "https://a.example.com/doc1", title: "Subdomain A" },
        { id: "s2", url: "https://b.example.com/doc2", title: "Subdomain B" },
        { id: "s3", url: oversizedIndependentUrl, title: "Oversized Independent" },
      ],
      verification: {
        agents: 3,
        sources_cited: 3,
        sources_verified: 3,
        sources_contradicted: 0,
        claims_supported: 3,
        claims_contradicted: 0,
        claims_insufficient: 0,
        claims_not_assessed: 0,
        claims_corroborated: 1,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Corroborated fact",
          source_id: "pool-1",
          citation_number: 1,
          status: "supported",
          reason: "Subdomain A confirms.",
          corroborated: true,
        },
        {
          claim_id: "claim-1",
          claim: "Corroborated fact",
          source_id: "pool-2",
          citation_number: 2,
          status: "supported",
          reason: "Subdomain B confirms.",
          corroborated: true,
        },
        {
          claim_id: "claim-1",
          claim: "Corroborated fact",
          source_id: "pool-3",
          citation_number: 3,
          status: "supported",
          reason: "Independent source confirms.",
          corroborated: true,
        },
      ],
    })

    const saved = await store.getHistory("reconcile-sibling-subdomains")
    expect(saved?.sources?.map((s) => s.url)).toEqual([
      "https://a.example.com/doc1",
      "https://b.example.com/doc2",
    ])
    expect(saved?.claimAssessments).toHaveLength(2)
    expect(saved?.claimAssessments?.every((a) => a.corroborated === false)).toBe(true)
    expect(saved?.verification?.sources_cited).toBe(2)
    expect(saved?.verification?.sources_verified).toBe(2)
    expect(saved?.verification?.claims_corroborated).toBe(0)
  })

  it("does not restore stored verification counts onto a backup that already supplies its own assessments", async () => {
    const store = new BrowserStorage()
    await store.saveHistory({
      ...baseRecord,
      id: "backup-assessments-only",
      sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
      verification: {
        agents: 3,
        sources_cited: 1,
        sources_verified: 0,
        sources_contradicted: 1,
        claims_supported: 0,
        claims_contradicted: 1,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Contested fact",
          source_id: "pool-1",
          citation_number: 1,
          status: "contradicted",
          reason: "Contradicted.",
          corroborated: false,
        },
      ],
    })

    const assessmentsOnlyBackup = JSON.stringify({
      version: 1,
      history: [
        {
          ...baseRecord,
          id: "backup-assessments-only",
          sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
          claimAssessments: [
            {
              claim_id: "claim-1",
              claim: "Supported fact",
              source_id: "pool-1",
              citation_number: 1,
              status: "supported",
              reason: "Confirmed by Alpha.",
              corroborated: false,
            },
          ],
        },
      ],
      usage: [],
    })

    await store.importJSON(assessmentsOnlyBackup)
    const merged = await store.getHistory("backup-assessments-only")
    expect(merged?.claimAssessments?.[0]?.status).toBe("supported")
    expect(merged?.verification).toBeUndefined()
  })

  it("treats partial Phase 3 source-level contradiction summaries as recorded evidence on backup merge", async () => {
    const store = new BrowserStorage()
    await store.saveHistory({
      ...baseRecord,
      id: "partial-source-contradiction",
      sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
      verification: {
        agents: 3,
        sources_cited: 1,
        sources_verified: 1,
        sources_contradicted: 0,
        claims_supported: 1,
        claims_contradicted: 0,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Supported fact",
          source_id: "pool-1",
          citation_number: 1,
          status: "supported",
          reason: "Confirmed by Alpha.",
          corroborated: false,
        },
      ],
    })

    const partialBackup = JSON.stringify({
      version: 1,
      history: [
        {
          ...baseRecord,
          id: "partial-source-contradiction",
          sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
          verification: {
            agents: 3,
            sources_contradicted: 1,
          },
        },
      ],
      usage: [],
    })

    await store.importJSON(partialBackup)
    const merged = await store.getHistory("partial-source-contradiction")
    expect(merged?.verification).toEqual({ agents: 3, sources_contradicted: 1 })
    expect(merged?.claimAssessments).toBeUndefined()
  })
})
