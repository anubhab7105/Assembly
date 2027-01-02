import { describe, it, expect, vi, beforeEach } from "vitest"
import { MAX_BACKUP_IMPORT_BYTES } from "./history-file-limits"
import {
  describeImport,
  importHistoryFile,
  MAX_IMPORT_FILE_SIZE,
} from "./history-import"
import { BrowserStorage, type HistoryRecord } from "./storage"

function setupBrowserStorageGlobals(): void {
  const store = new Map<string, string>()
  const localStorageMock: Storage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key)
    },
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  }
  vi.stubGlobal("indexedDB", undefined)
  vi.stubGlobal("localStorage", localStorageMock)
  vi.stubGlobal("window", { localStorage: localStorageMock })
}

function makeByteBackedFile(content: string) {
  const blob = new Blob([content], { type: "application/json" })
  const textSpy = vi.fn(() => blob.text())
  return {
    name: "history.json",
    type: "application/json",
    size: blob.size,
    slice: (start?: number, end?: number) => blob.slice(start, end),
    text: textSpy,
  }
}

describe("History import file size validation", () => {
  beforeEach(() => {
    setupBrowserStorageGlobals()
  })

  it("allows a 4 MiB file", async () => {
    const file = {
      name: "history.json",
      type: "application/json",
      size: 4 * 1024 * 1024,
      text: vi.fn().mockResolvedValue("{}"),
    }

    const importJSON = vi.fn().mockResolvedValue(undefined)

    await importHistoryFile(file, importJSON)

    expect(file.text).toHaveBeenCalledOnce()
    expect(importJSON).toHaveBeenCalledWith("{}")
  })

  it("allows a file exactly 5 MiB", async () => {
    const file = {
      name: "history.json",
      type: "application/json",
      size: MAX_IMPORT_FILE_SIZE,
      text: vi.fn().mockResolvedValue("{}"),
    }

    const importJSON = vi.fn().mockResolvedValue(undefined)

    await importHistoryFile(file, importJSON)

    expect(file.text).toHaveBeenCalledOnce()
    expect(importJSON).toHaveBeenCalledWith("{}")
  })

  it("rejects a file larger than 5 MiB before reading it", async () => {
    const file = {
      name: "history.json",
      type: "application/json",
      size: 6 * 1024 * 1024,
      text: vi.fn().mockResolvedValue("{}"),
    }

    const importJSON = vi.fn().mockResolvedValue(undefined)

    await expect(
      importHistoryFile(file, importJSON)
    ).rejects.toThrow(
      "This file is too large to import."
    )

    expect(file.text).not.toHaveBeenCalled()
    expect(importJSON).not.toHaveBeenCalled()
  })

  it("restores > 5 MiB valid Assembly backups regardless of key order and rejects oversized non-backups", async () => {
    const storage = new BrowserStorage()
    const baseRecord: HistoryRecord = {
      id: "run-0",
      question: "Test question?",
      answer: "x".repeat(240_000),
      status: "completed",
      created_at: "2026-01-01T00:00:00.000Z",
      minutes: 5,
    }
    for (let i = 0; i < 24; i += 1) {
      await storage.saveHistory({ ...baseRecord, id: `big-${i}` })
    }
    await storage.setUsage([{ provider: "google", model: "gemini", count: 2, tokens: 1200 }])

    const exportedPayload = await storage.exportJSON()
    const exportedFile = makeByteBackedFile(exportedPayload)
    expect(exportedFile.size).toBeGreaterThan(MAX_IMPORT_FILE_SIZE)

    await storage.clearHistory()
    await storage.setUsage([])

    const importSpy = vi.spyOn(storage, "importJSON")
    await importHistoryFile(exportedFile, (text) => storage.importJSON(text))

    expect(exportedFile.text).toHaveBeenCalledOnce()
    expect(importSpy).toHaveBeenCalledWith(exportedPayload)
    expect(await storage.listHistory()).toHaveLength(24)
    expect(await storage.getUsage()).toEqual([
      { provider: "google", model: "gemini", count: 2, tokens: 1200 },
    ])

    // Reordered keys ("history" first, "version": 1 last) also pass bounded preflight and restore.
    const parsed = JSON.parse(exportedPayload) as {
      version: 1
      history: HistoryRecord[]
      usage: unknown[]
    }
    const reorderedPayload = JSON.stringify(
      { history: parsed.history, usage: parsed.usage, version: parsed.version },
      null,
      2,
    )
    const reorderedFile = makeByteBackedFile(reorderedPayload)
    expect(reorderedFile.size).toBeGreaterThan(MAX_IMPORT_FILE_SIZE)

    await storage.clearHistory()
    importSpy.mockClear()
    await importHistoryFile(reorderedFile, (text) => storage.importJSON(text))
    expect(importSpy).toHaveBeenCalledWith(reorderedPayload)
    expect(await storage.listHistory()).toHaveLength(24)

    // Non-backup > 5 MiB fails preflight before reading full file.
    const externalPayload = JSON.stringify({
      external: true,
      data: "a".repeat(MAX_IMPORT_FILE_SIZE + 1024),
    })
    const externalFile = makeByteBackedFile(externalPayload)
    const importExternal = vi.fn().mockResolvedValue(undefined)
    await expect(importHistoryFile(externalFile, importExternal)).rejects.toThrow(
      "This file is too large to import.",
    )
    expect(externalFile.text).not.toHaveBeenCalled()
    expect(importExternal).not.toHaveBeenCalled()

    // Spoofed prefix > 5 MiB with extra_field fails preflight before reading full file.
    const spoofedPayload = JSON.stringify({
      version: 1,
      history: [{ ...baseRecord, answer: "a".repeat(240_000) }],
      usage: [],
      extra_field: true,
      padding: "p".repeat(MAX_IMPORT_FILE_SIZE),
    })
    const spoofedFile = makeByteBackedFile(spoofedPayload)
    const importSpoofed = vi.fn().mockResolvedValue(undefined)
    await expect(importHistoryFile(spoofedFile, importSpoofed)).rejects.toThrow(
      "This file is too large to import.",
    )
    expect(spoofedFile.text).not.toHaveBeenCalled()
    expect(importSpoofed).not.toHaveBeenCalled()

    // Spoofed prefix > 5 MiB with empty history fails preflight without reading full file.
    const emptyHistorySpoof = JSON.stringify({
      version: 1,
      history: [],
      usage: [],
      junk: "j".repeat(MAX_IMPORT_FILE_SIZE + 1024),
    })
    const emptyHistoryFile = makeByteBackedFile(emptyHistorySpoof)
    const importEmptySpoof = vi.fn().mockResolvedValue(undefined)
    await expect(importHistoryFile(emptyHistoryFile, importEmptySpoof)).rejects.toThrow(
      "This file is too large to import.",
    )
    expect(emptyHistoryFile.text).not.toHaveBeenCalled()
    expect(importEmptySpoof).not.toHaveBeenCalled()
  }, 15_000)
})

describe("History import file checks", () => {
  it("rejects a file that is not JSON before reading it", async () => {
    const file = { name: "notes.txt", type: "text/plain", size: 10, text: vi.fn() }
    const importJSON = vi.fn()
    await expect(importHistoryFile(file, importJSON)).rejects.toThrow(/isn't a history file/)
    expect(file.text).not.toHaveBeenCalled()
    expect(importJSON).not.toHaveBeenCalled()
  })

  it("explains that a file could not be read", async () => {
    const file = { ...makeByteBackedFile("{}"), text: () => Promise.reject(new DOMException("NotReadableError")) }
    await expect(importHistoryFile(file, vi.fn())).rejects.toThrow(/could not be read.*history was not changed/)
  })

  it("accepts a .json file that the browser reports without a type", async () => {
    const file = { name: "History.JSON", type: "", size: 2, text: vi.fn().mockResolvedValue("{}") }
    await expect(importHistoryFile(file, async () => "imported")).resolves.toBe("imported")
  })

  it("accepts a large backup in any key order and rejects an unknown root key", async () => {
    const history = Array.from({ length: 24 }, (_, i) => ({ id: `r${i}`, answer: 'x"]}'.repeat(60_000) }))
    const usage = [{ provider: "google", model: "a]b}", count: 1, tokens: 2 }]
    const importJSON = vi.fn().mockResolvedValue(true)
    const longUsage = [{ ...usage[0], model: "m".repeat(200_000) }]
    for (const backup of [
      { usage, history, version: 1 },
      { version: 1, usage, history },
      { history, version: 1, usage },
      { history, version: 1, usage: [] },
      { version: 1, history, usage: longUsage },
      { usage: longUsage, version: 1, history },
    ]) {
      const file = makeByteBackedFile(JSON.stringify(backup))
      expect(file.size).toBeGreaterThan(MAX_IMPORT_FILE_SIZE)
      await expect(importHistoryFile(file, importJSON)).resolves.toBe(true)
    }
    // Another program may write the version as 1.0.
    const resaved = JSON.stringify({ history, usage, version: 1 }).replace(/1\}$/, "1.0 }")
    await expect(importHistoryFile(makeByteBackedFile(resaved), importJSON)).resolves.toBe(true)

    for (const other of [{ version: 1, usage, extra: {}, history }, { version: 1, history, usage, extra: 1 }]) {
      const file = makeByteBackedFile(JSON.stringify(other))
      await expect(importHistoryFile(file, importJSON)).rejects.toThrow(/too large/)
      expect(file.text).not.toHaveBeenCalled()
    }
  })

  it("accepts a large backup with long blank space around or inside its ends", async () => {
    const history = Array.from({ length: 24 }, (_, i) => ({ id: `r${i}`, answer: "x".repeat(240_000) }))
    const usage = [{ provider: "google", model: "gemini", count: 1, tokens: 2 }]
    const blank = " \t\r\n".repeat(100_000)
    const backup = JSON.stringify({ version: 1, history, usage })
    const versionLast = JSON.stringify({ history, usage, version: 1 })
    const texts = [
      backup + blank,
      blank + backup,
      backup.replace(/\}$/, `${blank}}${blank}`),
      versionLast.replace(/,"version":1\}$/, ["", ",", '"version"', ":", "1", "}"].join(blank)),
      // The ending may be split between two of the parts that are read.
      ...[1, 2, 7, 12].map((cut) => versionLast + " ".repeat(128 * 1024 - cut)),
    ]
    const importJSON = vi.fn(async (text: string) => JSON.parse(text).history.length)
    for (const text of texts) {
      const file = makeByteBackedFile(text)
      expect(file.size).toBeGreaterThan(MAX_IMPORT_FILE_SIZE)
      await expect(importHistoryFile(file, importJSON)).resolves.toBe(24)
      expect(importJSON).toHaveBeenLastCalledWith(text)
    }
  }, 15_000)

  it("still rejects other large files with blank space without reading them at once", async () => {
    const blank = " ".repeat(MAX_IMPORT_FILE_SIZE)
    const importJSON = vi.fn()
    for (const text of [
      blank + " ",
      `{${blank}}`,
      `{"version":1,"history":[],"usage":[]${blank}`,
      `{"version":1,"history":[],"usage":[],"extra":1}${blank}`,
      `${blank}{"extra":1,"version":1,"history":[],"usage":[]}`,
    ]) {
      const file = makeByteBackedFile(text)
      const slice = vi.spyOn(file, "slice")
      await expect(importHistoryFile(file, importJSON)).rejects.toThrow(/too large/)
      expect(file.text).not.toHaveBeenCalled()
      const parts = slice.mock.results.map((result) => (result.value as Blob).size)
      expect(Math.max(...parts)).toBeLessThanOrEqual(128 * 1024)
      // The start and the end are each read once at most.
      expect(parts.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(2 * file.size)
    }

    // Nothing is read above the backup limit, however much of the file is blank.
    const file = { ...makeByteBackedFile("{}"), size: MAX_BACKUP_IMPORT_BYTES + 1, slice: vi.fn() }
    await expect(importHistoryFile(file, importJSON)).rejects.toThrow(/backup is too large/)
    expect(file.slice).not.toHaveBeenCalled()
    expect(file.text).not.toHaveBeenCalled()
    expect(importJSON).not.toHaveBeenCalled()
  }, 15_000)

  it("scans the start of a large file once, even when it ends inside a string", async () => {
    const usage = [{ provider: "p", model: '"'.repeat(200_000), count: 1, tokens: 1 }]
    const file = makeByteBackedFile(JSON.stringify({ usage, version: 1, history: ["x".repeat(MAX_IMPORT_FILE_SIZE)] }))
    // Scanning again from every quote would run into the test's time limit.
    await expect(importHistoryFile(file, async () => true)).resolves.toBe(true)
  })

  it("explains what an import changes", () => {
    const mixed = describeImport({ added: 1, replaced: 2, kept: 1, leftOut: 3, metricsRemoved: 0, usageLeftOut: 0 })
    expect(mixed.intro).toContain("This file has 7 runs. 3 will be merged")
    expect(mixed.details).toHaveLength(4)
    expect(mixed.details[3]).toContain("3 runs won't fit, because your history holds up to 200 runs")
    expect(mixed.action).toBe("Import 3 runs")
    expect(mixed.result).toBe("1 run added. 2 runs replaced. 3 runs didn't fit.")

    const none = describeImport({ added: 0, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 })
    expect(none.intro).toContain("None will be merged")
    expect(none.details).toEqual([])
    expect(none.result).toBe("No runs were added or replaced.")

    const full = describeImport({ added: 0, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 1, usageLeftOut: 0 })
    expect(full.details[0]).toMatch(/any score details or claim checks of 1 run will be removed/)
    expect(full.result).toMatch(/any score details or claim checks of 1 run were removed/)

    const usage = describeImport({ added: 0, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 3 })
    expect(usage.details[0]).toMatch(/Usage totals of 3 models won't fit/)
    expect(usage.result).toMatch(/Usage totals of 3 models didn't fit/)
  })
})
