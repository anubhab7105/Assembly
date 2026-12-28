/** Local KeyVault persistence, passphrase protection and legacy-migration regression tests. */
import { describe, it, expect, vi, beforeEach } from "vitest"

const store = new Map<string, unknown>()

/** Sees every write inside a transaction. A test can make it throw or save something else. */
const onTransactionWrite = vi.fn((_key: string, value?: unknown): unknown => value)

/** An IndexedDB transaction over `store`: all of its changes are kept, or none of them. */
function openTransaction() {
  const staged = new Map(store)
  const steps: Array<() => void> = []
  let aborted = false
  const transaction = {
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
    abort: () => { aborted = true },
  }
  const request = (run: () => unknown) => {
    const pending = { result: undefined as unknown, onsuccess: null as (() => void) | null }
    steps.push(() => {
      pending.result = run()
      pending.onsuccess?.()
    })
    return pending
  }
  setTimeout(() => {
    try {
      while (steps.length > 0 && !aborted) steps.shift()?.()
    } catch {
      aborted = true
    }
    if (aborted) {
      transaction.onabort?.()
      return
    }
    store.clear()
    for (const [key, value] of staged) store.set(key, value)
    transaction.oncomplete?.()
  })
  return {
    transaction,
    get: (key: string) => request(() => staged.get(key)),
    put: (value: unknown, key: string) => request(() => {
      staged.set(key, onTransactionWrite(key, value))
    }),
    delete: (key: string) => request(() => {
      onTransactionWrite(key)
      staged.delete(key)
    }),
  }
}

vi.mock("idb-keyval", async importOriginal => ({
  promisifyRequest: (await importOriginal<typeof import("idb-keyval")>()).promisifyRequest,
  createStore: (database: string, name: string) => async (mode: string, run: (objects: unknown) => unknown) => {
    expect([database, name, mode]).toEqual(["keyval-store", "keyval", "readwrite"])
    return run(openTransaction())
  },
  get: vi.fn((key: string) => Promise.resolve(store.get(key))),
  set: vi.fn((key: string, value: unknown) => { store.set(key, value); return Promise.resolve() }),
  del: vi.fn((key: string) => { store.delete(key); return Promise.resolve() }),
}))

import { del, get, set } from "idb-keyval"
import {
  KeyVault,
  KeyStorageError,
  KeyChangeBlockedError,
  VaultLockedError,
  VaultOutOfReachError,
  RemoveKeysError,
  WeakPassphraseError,
  KEYS_STORE_KEY,
  PROTECTED_STORE_KEY,
} from "./key-vault"

const CANARY_A = "gsk-CANARY-VAULT-A1"
const CANARY_B = "tvly-CANARY-VAULT-B2"
const LEGACY_PASS = "old correct horse battery staple"
const PASS = "seven quiet rivers at dawn"
const NEW_PASS = "nine loud markets by noon"
const PROTECTED_LS_KEY = "assembly:keys_protected_v5"
const READABLE_LS_KEY = "assembly:keys_local_v4"
const NOTE_LS_KEY = "assembly:keys_in_indexeddb"

let lockQueue: Promise<unknown> = Promise.resolve()
let localStorageBag: Map<string, string>

function installWebLocks() {
  const locks = {
    request: vi.fn((_name: string, _options: unknown, callback: () => Promise<unknown>) => {
      const result = lockQueue.then(callback, callback)
      lockQueue = result.then(() => undefined, () => undefined)
      return result
    }),
  }
  vi.stubGlobal("navigator", { locks } as unknown as Navigator)
}

function installLocalStorage() {
  localStorageBag = new Map<string, string>()
  const localStorageMock = {
    getItem: (key: string) => localStorageBag.get(key) ?? null,
    setItem: (key: string, value: string) => { localStorageBag.set(key, value) },
    removeItem: (key: string) => { localStorageBag.delete(key) },
  }
  vi.stubGlobal("window", { localStorage: localStorageMock })
  return localStorageBag
}

async function makeLegacyRecord(version: 2 | 3, passphrase: string, keys: Record<string, string>) {
  const iterations = version === 2 ? 210_000 : 600_000
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  )
  const legacyKey = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    legacyKey,
    new TextEncoder().encode(JSON.stringify(keys)),
  )
  const b64 = (value: Uint8Array | ArrayBuffer) =>
    btoa(String.fromCharCode(...(value instanceof Uint8Array ? value : new Uint8Array(value))))
  return {
    v: version,
    ...(version === 3 ? { kdf: "PBKDF2-SHA-256", iterations } : {}),
    salt: b64(salt),
    iv: b64(iv),
    ciphertext: b64(ciphertext),
  }
}

async function makeLegacyBlob(passphrase: string, keys: Record<string, string>) {
  await set("assembly_keys_encrypted_v2", await makeLegacyRecord(2, passphrase, keys))
}

/** Every localStorage record except the note for tabs without IndexedDB. */
function fallbackRecords() {
  return [...localStorageBag.keys()].filter(name => name !== NOTE_LS_KEY)
}

/** Everything saved in this browser, as text. */
function savedText() {
  return JSON.stringify([[...store], [...localStorageBag]])
}

beforeEach(() => {
  store.clear()
  lockQueue = Promise.resolve()
  installWebLocks()
  installLocalStorage()
  vi.stubGlobal("indexedDB", {})
  onTransactionWrite.mockReset().mockImplementation((_key, value) => value)
  vi.mocked(get).mockImplementation((key) => Promise.resolve(store.get(String(key))))
  vi.mocked(set).mockImplementation((key, value) => {
    store.set(String(key), value)
    return Promise.resolve()
  })
  vi.mocked(del).mockImplementation((key) => {
    store.delete(String(key))
    return Promise.resolve()
  })
})

describe("KeyVault local persistence", () => {
  it("initializes without a passphrase and persists keys locally across reloads", async () => {
    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({ keys: {}, status: "passwordless" })
    expect(vault.isUnlocked()).toBe(true)

    await vault.setKey("groq", CANARY_A)
    await vault.setKey("tavily", CANARY_B)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A, tavily: CANARY_B })

    const reloaded = new KeyVault()
    expect(await reloaded.initialize()).toEqual({
      keys: { groq: CANARY_A, tavily: CANARY_B },
      status: "passwordless",
    })
  })

  it("uses a localStorage fallback when IndexedDB is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined)
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)

    expect(JSON.parse(localStorageBag.get("assembly:keys_local_v4") ?? "{}")).toEqual({
      groq: CANARY_A,
    })
    expect(await new KeyVault().initialize()).toEqual({
      keys: { groq: CANARY_A },
      status: "passwordless",
    })
  })

  it.each([
    ["blocked", () => { window.localStorage.getItem = () => { throw new Error("blocked") } }],
    ["damaged", () => { localStorageBag.set(PROTECTED_LS_KEY, "{broken") }],
  ])("loads readable keys but changes none while localStorage is %s", async (_case, breakIt) => {
    store.set(KEYS_STORE_KEY, { groq: CANARY_A })
    const { getItem } = window.localStorage
    breakIt()
    const before = savedText()
    const vault = new KeyVault()
    // An encrypted vault in localStorage can't be ruled out, so nothing is saved as readable text.
    expect(await vault.initialize()).toEqual({
      keys: { groq: CANARY_A },
      status: "passwordless",
      warning: expect.stringContaining("localStorage can't be read"),
    })
    for (const change of [
      () => vault.setKey("tavily", CANARY_B),
      () => vault.removeKey("groq"),
      () => vault.enableProtection("seven quiet rivers at dawn"),
    ]) await expect(change()).rejects.toBeInstanceOf(KeyChangeBlockedError)
    expect(savedText()).toBe(before)

    // A read that works again doesn't remove what a tab without IndexedDB has saved there.
    window.localStorage.getItem = getItem
    localStorageBag.clear()
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ openrouter: "sk-or-CANARY-C3" }))
    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(localStorageBag.size).toBe(1)
    await vault.setKey("tavily", CANARY_B)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
  })

  it("automatically migrates legacy plaintext records into the current local store", async () => {
    await set("assembly_keys_v1", { groq: CANARY_A })
    const vault = new KeyVault()

    expect(await vault.initialize()).toEqual({
      keys: { groq: CANARY_A },
      status: "passwordless",
    })
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(store.has("assembly_keys_v1")).toBe(false)
  })

  it.each([
    ["a readable v1 record", async () => { await set("assembly_keys_v1", { groq: CANARY_A }) }],
    ["a readable v1 record in localStorage", async () => { localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A })) }],
    ["an encrypted v2 vault", async () => { await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A }) }],
  ])("leaves %s where it is when it is only read", async (_case, seed) => {
    await seed()
    const before = savedText()
    const vault = new KeyVault()

    expect(await vault.initialize({ readOnly: true })).toMatchObject({ keys: {}, status: "legacy" })
    expect(vault.isUnlocked()).toBe(false)
    await expect(vault.setKey("tavily", CANARY_B)).rejects.toBeInstanceOf(VaultLockedError)
    expect(savedText()).toBe(before)
    expect(onTransactionWrite).not.toHaveBeenCalled()

    // The user can still remove them. An encrypted record never contains the readable key,
    // so check that no record is left at all.
    await vault.clearAll()
    expect([...store.keys(), ...localStorageBag.keys()]).toEqual([])
  })

  it("doesn't retry removing an old copy when it only reads the keys", async () => {
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    const vault = new KeyVault()
    await vault.initialize()
    window.localStorage.removeItem = removeItem

    const before = savedText()
    expect(before).toContain("assembly:keys_v1")
    expect(await vault.initialize({ readOnly: true })).toMatchObject({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(savedText()).toBe(before)
    await vault.initialize()
    expect(savedText()).not.toContain("assembly:keys_v1")
  })

  // Desktop Chat loads its keys read-only, so the check before a run must leave old copies there too (#93).
  it.each([
    ["removes", false],
    ["keeps", true],
  ])("%s an old copy that had to stay while it checks a saved key (read-only: %s)", async (_result, readOnly) => {
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    const vault = new KeyVault()
    await vault.initialize()
    if (readOnly) await vault.initialize({ readOnly })
    window.localStorage.removeItem = removeItem

    const before = savedText()
    expect(before).toContain("assembly:keys_v1")
    expect(await vault.whileSaved({ groq: CANARY_A }, () => undefined)).toBe(true)
    if (readOnly) expect(savedText()).toBe(before)
    else expect(savedText()).not.toContain("assembly:keys_v1")
  })

  it.each([
    ["removes", false],
    ["keeps", true],
  ])("%s an old copy next to an encrypted vault while it checks a saved key (read-only: %s)", async (_result, readOnly) => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.enableProtection("seven quiet rivers at dawn")
    await vault.initialize({ readOnly })
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))

    const before = savedText()
    expect(await vault.whileSaved({ groq: CANARY_A }, () => undefined)).toBe(true)
    if (readOnly) expect(savedText()).toBe(before)
    else expect(savedText()).not.toContain("assembly:keys_v1")
  })

  it("warns about an old copy next to an encrypted vault that it only reads", async () => {
    const passphrase = "seven quiet rivers at dawn"
    const first = new KeyVault()
    await first.initialize()
    await first.setKey("groq", CANARY_A)
    await first.enableProtection(passphrase)
    expect((await new KeyVault().initialize({ readOnly: true })).warning).toBeUndefined()
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
    const before = savedText()

    const vault = new KeyVault()
    const locked = await vault.initialize({ readOnly: true })
    expect(locked).toMatchObject({ keys: {}, status: "locked" })
    expect(locked.warning).toContain("old copies")
    const unlocked = await first.initialize({ readOnly: true })
    expect(unlocked).toMatchObject({ keys: { groq: CANARY_A }, status: "unlocked" })
    expect(unlocked.warning).toContain("old copies")
    expect(savedText()).toBe(before)

    // A normal read removes the copy, so there is nothing left to warn about.
    expect((await vault.initialize()).warning).toBeUndefined()
    expect(savedText()).not.toContain("assembly:keys_v1")
    expect((await first.initialize({ readOnly: true })).warning).toBeUndefined()
  })

  it("warns about readable keys next to an unlocked vault that it only reads", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.enableProtection("seven quiet rivers at dawn")
    await set(KEYS_STORE_KEY, { tavily: CANARY_B })
    const before = savedText()

    const read = await vault.initialize({ readOnly: true })
    expect(read).toMatchObject({ keys: { groq: CANARY_A, tavily: CANARY_B }, status: "unlocked" })
    expect(read.warning).toBeTruthy()
    expect(savedText()).toBe(before)
  })

  it("still loads current readable keys when it only reads them", async () => {
    await set(KEYS_STORE_KEY, { groq: CANARY_A })
    const before = savedText()
    const vault = new KeyVault()

    expect(await vault.initialize({ readOnly: true })).toMatchObject({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(savedText()).toBe(before)
  })

  it.each([
    ["a legacy plaintext record", "assembly_keys_v1", "The keys saved by an older version couldn't be moved"],
    ["an encrypted v2 vault", "assembly_keys_encrypted_v2", "Your keys couldn't be saved without a passphrase"],
  ])("leaves %s alone when it can't be moved completely", async (_case, oldKey, reason) => {
    if (oldKey === "assembly_keys_v1") await set(oldKey, { groq: CANARY_A })
    else await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const before = savedText()
    const vault = new KeyVault()
    const move = async () => {
      const { keys, status } = await vault.initialize()
      return status === "legacy" ? vault.migrateLegacy(LEGACY_PASS, null) : keys
    }
    onTransactionWrite.mockImplementation((key, value) => {
      if (key === oldKey) throw new Error("delete blocked")
      return value
    })
    await expect(move()).rejects.toThrow(reason)
    expect(savedText()).toBe(before)

    onTransactionWrite.mockImplementation((_key, value) => value)
    expect(await move()).toEqual({ groq: CANARY_A })
    expect([...store.keys()]).toEqual([KEYS_STORE_KEY])
  })

  it("moves an encrypted v2 vault to readable storage when the user picks that", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()

    expect(await vault.initialize()).toEqual({ keys: {}, status: "legacy" })
    expect(vault.isUnlocked()).toBe(false)
    await expect(vault.migrateLegacy("incorrect passphrase", null)).rejects.toThrow(/Incorrect legacy passphrase/)
    expect(store.has("assembly_keys_encrypted_v2")).toBe(true)

    expect(await vault.migrateLegacy(LEGACY_PASS, null)).toEqual({ groq: CANARY_A })
    expect(vault.isUnlocked()).toBe(true)
    expect(vault.getStatus()).toBe("passwordless")
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(store.has("assembly_keys_encrypted_v2")).toBe(false)
  })

  it("preserves a newer local record when another tab already completed migration", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({ keys: {}, status: "legacy" })

    const newerRecord = { groq: CANARY_B, openrouter: "sk-or-CANARY-NEWER-C3" }
    store.set(KEYS_STORE_KEY, newerRecord)

    await expect(vault.migrateLegacy(LEGACY_PASS, null)).resolves.toEqual(newerRecord)
    expect(store.get(KEYS_STORE_KEY)).toEqual(newerRecord)
    expect(await vault.allKeys()).toEqual(newerRecord)
    expect(store.has("assembly_keys_encrypted_v2")).toBe(false)
  })

  it("doesn't bring back a key of an old vault that was removed after another tab moved it", async () => {
    store.set("assembly_keys_encrypted_v3", await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A, tavily: CANARY_B }))
    const vault = new KeyVault()
    await vault.initialize()
    // Another tab moved both keys and removed one, but the old vault couldn't be deleted.
    store.set(KEYS_STORE_KEY, { groq: CANARY_A })
    expect(await vault.migrateLegacy(LEGACY_PASS, null)).toEqual({ groq: CANARY_A })
    expect([...store]).toEqual([[KEYS_STORE_KEY, { groq: CANARY_A }]])
  })

  it("rejects empty keys and invalid persisted key records", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await expect(vault.setKey("groq", " ")).rejects.toThrow(/Empty key/)
    store.set(KEYS_STORE_KEY, { groq: 123 })
    await expect(new KeyVault().initialize()).rejects.toBeInstanceOf(KeyStorageError)
  })

  it("merges concurrent writes from separate instances against the latest local record", async () => {
    const first = new KeyVault()
    const second = new KeyVault()
    await first.initialize()
    await second.initialize()

    await Promise.all([
      first.setKey("groq", CANARY_A),
      second.setKey("tavily", CANARY_B),
    ])

    expect(await new KeyVault().initialize()).toEqual({
      keys: { groq: CANARY_A, tavily: CANARY_B },
      status: "passwordless",
    })
  })

  it("clears in-memory keys on lock but preserves the local copy for next initialization", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.lock()

    await expect(vault.allKeys()).rejects.toBeInstanceOf(VaultLockedError)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(await new KeyVault().initialize()).toEqual({
      keys: { groq: CANARY_A },
      status: "passwordless",
    })
  })

  it("removes one provider without changing other local keys", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.setKey("tavily", CANARY_B)
    await vault.removeKey("groq")

    expect(await vault.allKeys()).toEqual({ tavily: CANARY_B })
    expect(store.get(KEYS_STORE_KEY)).toEqual({ tavily: CANARY_B })
  })

  it("clears leftover encrypted copies before committing a single-key removal", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.setKey("tavily", CANARY_B)
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })

    await vault.removeKey("groq")

    expect(await vault.allKeys()).toEqual({ tavily: CANARY_B })
    expect(store.get(KEYS_STORE_KEY)).toEqual({ tavily: CANARY_B })
    expect(store.has("assembly_keys_encrypted_v2")).toBe(false)
  })

  it("does not commit a key removal when legacy ciphertext cleanup fails", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    vi.mocked(del).mockImplementation((key) => {
      if (String(key) === "assembly_keys_encrypted_v2") {
        return Promise.reject(new Error("legacy cleanup blocked"))
      }
      store.delete(String(key))
      return Promise.resolve()
    })

    await expect(vault.removeKey("groq")).rejects.toBeInstanceOf(KeyStorageError)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(store.has("assembly_keys_encrypted_v2")).toBe(true)
  })

  it("clears all local and legacy key records and remains ready for new keys", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await set("assembly_keys_v1", { tavily: CANARY_B })
    await makeLegacyBlob(LEGACY_PASS, { openrouter: "legacy" })

    await vault.clearAll()
    expect(await vault.allKeys()).toEqual({})
    expect(store.has(KEYS_STORE_KEY)).toBe(false)
    expect(store.has("assembly_keys_v1")).toBe(false)
    expect(store.has("assembly_keys_encrypted_v2")).toBe(false)

    await vault.setKey("groq", CANARY_B)
    expect(await vault.allKeys()).toEqual({ groq: CANARY_B })
  })

  it("clears every record or none, so an older vault can't come back", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_B })
    onTransactionWrite.mockImplementation(record => {
      if (record === "assembly_keys_encrypted_v2") throw new Error("delete blocked")
    })
    await expect(vault.clearAll()).rejects.toBeInstanceOf(KeyStorageError)
    expect(await new KeyVault().initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })

    onTransactionWrite.mockReset()
    await vault.clearAll()
    expect(store.size).toBe(0)
  })

  it("doesn't bring back an old localStorage copy when clearing fails", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await expect(vault.clearAll()).rejects.toBeInstanceOf(KeyStorageError)
    expect(await new KeyVault().initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
  })

  it("preserves the previous local record when an IndexedDB write fails", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    vi.mocked(set).mockRejectedValue(new Error("IndexedDB write failed"))

    await expect(vault.setKey("tavily", CANARY_B)).rejects.toBeInstanceOf(KeyStorageError)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
  })
})

describe("KeyVault passphrase protection", () => {
  /** A tab with one saved key and protection turned on. */
  async function openProtectedTab() {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.enableProtection(PASS)
    return vault
  }

  it("keeps only ciphertext once it is turned on", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    // Copies that an interrupted cleanup or an older version left behind.
    for (const name of [
      "assembly_keys_v1",
      "assembly_keys_encrypted_v2",
      "assembly_keys_encrypted_v3",
      "assembly_keys_encrypted",
      "assembly_master_key",
    ]) store.set(name, { groq: CANARY_A })
    for (const name of [READABLE_LS_KEY, "assembly:keys_v1", "assembly:keys_encrypted_v3"]) {
      localStorageBag.set(name, JSON.stringify({ groq: CANARY_A }))
    }
    await vault.enableProtection(PASS)

    expect(vault.getStatus()).toBe("unlocked")
    expect(await vault.allKeys()).toEqual({ groq: CANARY_A })
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    expect(fallbackRecords()).toEqual([])
    expect(savedText()).not.toContain(CANARY_A)
    expect(savedText()).not.toContain(PASS)
  })

  it("needs the passphrase after a refresh and leaves the record alone when it is wrong", async () => {
    await openProtectedTab()
    const before = savedText()
    const reloaded = new KeyVault()

    expect(await reloaded.initialize()).toEqual({ keys: {}, status: "locked" })
    await expect(reloaded.allKeys()).rejects.toBeInstanceOf(VaultLockedError)
    await expect(reloaded.setKey("tavily", CANARY_B)).rejects.toBeInstanceOf(VaultLockedError)
    await expect(reloaded.unlock("seven quiet rivers at dusk")).rejects.toThrow(/Incorrect passphrase/)
    expect(reloaded.getStatus()).toBe("locked")
    expect(savedText()).toBe(before)

    expect(await reloaded.unlock(PASS)).toEqual({ groq: CANARY_A })
    expect(reloaded.getStatus()).toBe("unlocked")
    expect(savedText()).toBe(before)
  })

  it("stays unlocked in the same tab when it is initialized again", async () => {
    const vault = await openProtectedTab()
    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "unlocked" })
    expect(await Promise.all([vault.initialize(), vault.initialize()])).toEqual([
      { keys: { groq: CANARY_A }, status: "unlocked" },
      { keys: { groq: CANARY_A }, status: "unlocked" },
    ])
  })

  it("encrypts every later change with a fresh IV", async () => {
    const vault = await openProtectedTab()
    const first = store.get(PROTECTED_STORE_KEY) as { iv: string; salt: string }
    await vault.setKey("tavily", CANARY_B)
    const second = store.get(PROTECTED_STORE_KEY) as { iv: string; salt: string }
    await vault.removeKey("groq")

    expect(second.salt).toBe(first.salt)
    expect(second.iv).not.toBe(first.iv)
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    expect(savedText()).not.toMatch(/CANARY/)
    const reloaded = new KeyVault()
    await reloaded.initialize()
    expect(await reloaded.unlock(PASS)).toEqual({ tavily: CANARY_B })
  })

  it("stays locked when it is initialized again after a lock", async () => {
    const vault = await openProtectedTab()
    await vault.lock()
    expect(JSON.stringify(vault)).not.toContain(CANARY_A)
    expect(await vault.initialize()).toEqual({ keys: {}, status: "locked" })
    await expect(vault.allKeys()).rejects.toBeInstanceOf(VaultLockedError)
  })

  it("derives a new key with a new salt every time and never lets it leave the browser", async () => {
    const derive = vi.spyOn(crypto.subtle, "deriveKey")
    const salt = () => (store.get(PROTECTED_STORE_KEY) as { salt: string }).salt
    const vault = await openProtectedTab()
    const first = salt()
    await vault.changePassphrase(PASS, PASS)
    expect(salt()).not.toBe(first)
    for (const [kdf, , cipher, extractable] of derive.mock.calls) {
      expect(kdf).toMatchObject({ name: "PBKDF2", hash: "SHA-256", iterations: 600_000 })
      expect(cipher).toEqual({ name: "AES-GCM", length: 256 })
      expect(extractable).toBe(false)
    }
    derive.mockRestore()
  })

  it("accepts the same passphrase in another Unicode form", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.enableProtection("twelve caf\u00e9 chairs")
    await vault.lock()
    expect(await vault.unlock("twelve cafe\u0301 chairs")).toEqual({ groq: CANARY_A })
  })

  it("can't be turned on twice, or over a vault that still needs its old passphrase", async () => {
    const vault = await openProtectedTab()
    await expect(vault.enableProtection(NEW_PASS)).rejects.toThrow(/already on/)
    await vault.lock()
    expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A })

    store.clear()
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const legacy = new KeyVault()
    await legacy.initialize()
    await expect(legacy.enableProtection(PASS)).rejects.toBeInstanceOf(VaultLockedError)
    expect([...store.keys()]).toEqual(["assembly_keys_encrypted_v2"])
  })

  it("takes the lock shared by all tabs once for every read and change", async () => {
    const requests = vi.mocked(navigator.locks.request)
    const vault = new KeyVault()
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    for (const step of [
      () => vault.initialize(),
      () => vault.migrateLegacy(LEGACY_PASS, null),
      () => vault.setKey("tavily", CANARY_B),
      () => vault.enableProtection(PASS),
      () => vault.changePassphrase(PASS, NEW_PASS),
      async () => { await vault.lock(); await vault.unlock(NEW_PASS) },
      () => vault.removeKey("tavily"),
      () => vault.disableProtection(NEW_PASS),
      () => vault.clearAll(),
    ]) {
      requests.mockClear()
      await step()
      expect(requests).toHaveBeenCalledTimes(1)
      expect(requests.mock.calls[0].slice(0, 2)).toEqual(["assembly-key-vault-write", { mode: "exclusive" }])
    }
  })

  it("rejects a short passphrase before it changes anything", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await expect(vault.enableProtection("eleven char")).rejects.toBeInstanceOf(WeakPassphraseError)
    expect(vault.getStatus()).toBe("passwordless")
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(store.has(PROTECTED_STORE_KEY)).toBe(false)
  })

  it.each([
    ["the encrypted record can't be written", (key: string) => {
      if (key === PROTECTED_STORE_KEY) throw new Error("quota exceeded")
    }],
    ["the readable record can't be deleted", (key: string) => {
      if (key === KEYS_STORE_KEY) throw new Error("delete blocked")
    }],
  ])("stays off when %s", async (_case, fail) => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    onTransactionWrite.mockImplementation((key, value) => { fail(key); return value })

    await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on.*readable text/)
    expect(vault.getStatus()).toBe("passwordless")
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(store.has(PROTECTED_STORE_KEY)).toBe(false)
    expect(await new KeyVault().initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
  })

  it("stays off when the encrypted record doesn't read back", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    onTransactionWrite.mockImplementation((_key, value) => value && { ...value, ciphertext: "cut" })

    await expect(vault.enableProtection(PASS)).rejects.toBeInstanceOf(KeyStorageError)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(store.has(PROTECTED_STORE_KEY)).toBe(false)
  })

  it("stays off when the keys can't be encrypted or localStorage is blocked", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    const encrypt = vi.spyOn(crypto.subtle, "encrypt").mockResolvedValueOnce(new ArrayBuffer(48))
    await expect(vault.enableProtection(PASS)).rejects.toThrow(/could not be encrypted/)
    encrypt.mockRestore()

    window.localStorage.getItem = () => { throw new Error("blocked") }
    await expect(vault.enableProtection(PASS)).rejects.toBeInstanceOf(KeyChangeBlockedError)
    expect([...store]).toEqual([[KEYS_STORE_KEY, { groq: CANARY_A }]])
    expect(vault.getStatus()).toBe("passwordless")
  })

  it("keeps a key that only localStorage has when the IndexedDB change fails", async () => {
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
    const vault = new KeyVault()
    await vault.initialize()
    onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
    await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on/)
    expect([...localStorageBag]).toEqual([[READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A })]])
    expect(store.size).toBe(0)
  })

  it("keeps readable localStorage keys until the IndexedDB change is saved", async () => {
    store.set(KEYS_STORE_KEY, { groq: CANARY_A })
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    const vault = new KeyVault()
    await vault.initialize()
    const before = savedText()
    const { removeItem } = window.localStorage
    const removed = vi.fn(removeItem)
    window.localStorage.removeItem = removed
    onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
    await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on.*readable text/)
    expect(savedText()).toBe(before)
    expect(removed).not.toHaveBeenCalledWith(READABLE_LS_KEY)

    // If they can't be removed later, the change doesn't start. They still don't count as an old copy then.
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on.*couldn't check or remove old copies/)
    window.localStorage.removeItem = removeItem
    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(savedText()).toBe(before)

    await vault.enableProtection(PASS)
    expect(fallbackRecords()).toEqual([])
    const reloaded = new KeyVault()
    await reloaded.initialize()
    expect(await reloaded.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
  })

  it("changes nothing when an old localStorage copy can't be removed", async () => {
    const vault = await openProtectedTab()
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
    const before = savedText()
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await expect(vault.changePassphrase(PASS, NEW_PASS)).rejects.toThrow(/current passphrase still works/)
    await expect(vault.disableProtection(PASS)).rejects.toThrow(/still encrypted/)
    await expect(vault.setKey("tavily", CANARY_B)).rejects.toThrow(/Nothing was changed/)
    expect(savedText()).toBe(before)
    expect(await vault.initialize()).toEqual({
      keys: { groq: CANARY_A },
      status: "unlocked",
      warning: expect.stringContaining("couldn't check or remove old copies"),
    })
  })

  it("warns until an old localStorage copy of keys that moved to IndexedDB is gone", async () => {
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
    const vault = new KeyVault()
    await vault.initialize()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await vault.enableProtection(PASS)
    const oldCopy = expect.stringContaining("couldn't check or remove old copies")
    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "unlocked", warning: oldCopy })

    const reloaded = new KeyVault()
    const readable = expect.stringContaining("Some keys are still saved as readable text")
    expect(await reloaded.initialize()).toEqual({ keys: {}, status: "locked", warning: readable })
    expect(await reloaded.unlock(PASS)).toEqual({ groq: CANARY_A })
    expect((await reloaded.initialize()).warning).toEqual(oldCopy)

    window.localStorage.removeItem = removeItem
    expect(await reloaded.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "unlocked" })
    expect(fallbackRecords()).toEqual([])
  })

  it("warns about an old localStorage copy without a passphrase too, until it is gone", async () => {
    localStorageBag.set(
      "assembly:keys_encrypted_v3",
      JSON.stringify(await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A })),
    )
    const vault = new KeyVault()
    await vault.initialize()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await vault.migrateLegacy(LEGACY_PASS, null)
    expect(await vault.initialize()).toEqual({
      keys: { groq: CANARY_A },
      status: "passwordless",
      warning: expect.stringContaining("couldn't check or remove old copies"),
    })

    window.localStorage.removeItem = removeItem
    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(fallbackRecords()).toEqual([])
  })

  it("retries only the copy it left behind, not newer keys in another record", async () => {
    localStorageBag.set(
      "assembly:keys_encrypted_v3",
      JSON.stringify(await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A })),
    )
    const vault = new KeyVault()
    await vault.initialize()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await vault.migrateLegacy(LEGACY_PASS, null)
    expect(vault.getWarning()).toMatch(/couldn't check or remove old copies/)
    window.localStorage.removeItem = removeItem

    // The old vault is still there, so a tab without IndexedDB moves it as well.
    vi.stubGlobal("indexedDB", undefined)
    const other = new KeyVault()
    await other.initialize()
    await other.migrateLegacy(LEGACY_PASS, null)
    await other.setKey("tavily", CANARY_B)

    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(JSON.parse(localStorageBag.get(READABLE_LS_KEY)!)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
  })

  it("doesn't remove the copy it left behind once a tab without IndexedDB saved newer keys in it", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()
    await vault.initialize()
    vi.stubGlobal("indexedDB", undefined)
    const other = new KeyVault()
    await other.initialize()
    await other.setKey("tavily", CANARY_B)

    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await vault.migrateLegacy(LEGACY_PASS, null)
    window.localStorage.removeItem = removeItem
    await other.setKey("openrouter", "sk-or-CANARY-C3")

    const keys = { groq: CANARY_A, tavily: CANARY_B }
    expect(await vault.initialize()).toEqual({ keys, status: "passwordless" })
    expect(JSON.parse(localStorageBag.get(READABLE_LS_KEY)!)).toEqual({ tavily: CANARY_B, openrouter: "sk-or-CANARY-C3" })
  })

  it("retries only the copies that are left, even if the same keys are saved again", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()
    await vault.initialize()
    const readable = JSON.stringify({ tavily: CANARY_B })
    localStorageBag.set(READABLE_LS_KEY, readable)
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: "gsk-older-key" }))
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = name => {
      if (name !== READABLE_LS_KEY) throw new Error("blocked")
      removeItem(name)
    }
    await vault.migrateLegacy(LEGACY_PASS, null)
    expect(fallbackRecords()).toEqual(["assembly:keys_v1"])
    window.localStorage.removeItem = removeItem

    // A tab without IndexedDB saves the key again that is gone for it.
    localStorageBag.set(READABLE_LS_KEY, readable)
    const keys = { groq: CANARY_A, tavily: CANARY_B }
    expect(await vault.initialize()).toEqual({ keys, status: "passwordless" })
    expect(fallbackRecords()).toEqual([READABLE_LS_KEY])
  })

  it("removes an old copy later when localStorage can't be read right after the change", async () => {
    localStorageBag.set(
      "assembly:keys_encrypted_v3",
      JSON.stringify(await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A })),
    )
    const vault = new KeyVault()
    await vault.initialize()
    const { getItem } = window.localStorage
    onTransactionWrite.mockImplementationOnce((_key, value) => {
      window.localStorage.getItem = () => { throw new Error("blocked") }
      return value
    })
    await vault.migrateLegacy(LEGACY_PASS, null)
    window.localStorage.getItem = getItem
    expect(vault.getWarning()).toMatch(/couldn't check or remove old copies/)
    expect(fallbackRecords()).toEqual(["assembly:keys_encrypted_v3"])

    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(fallbackRecords()).toEqual([])
  })

  it("doesn't take a key from a tab without IndexedDB for an old copy", async () => {
    const vault = await openProtectedTab()
    const other = new KeyVault()
    await other.initialize()
    await other.unlock(PASS)
    // This tab can't clean up localStorage for a moment, then another one turns protection off.
    const { getItem } = window.localStorage
    window.localStorage.getItem = () => { throw new Error("blocked") }
    expect((await vault.initialize()).warning).toMatch(/couldn't check or remove old copies/)
    window.localStorage.getItem = getItem
    await other.disableProtection(PASS)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))

    for (let read = 0; read < 2; read += 1) {
      expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    }
    expect(JSON.parse(localStorageBag.get(READABLE_LS_KEY)!)).toEqual({ tavily: CANARY_B })
  })

  it.each([
    ["replaced", (vault: KeyVault) => vault.setKey("groq", "gsk-newer-key"), { groq: "gsk-newer-key", tavily: CANARY_B }],
    ["removed", (vault: KeyVault) => vault.removeKey("groq"), { tavily: CANARY_B }],
  ])("doesn't bring back a key from localStorage that was %s in IndexedDB", async (_case, change, keys) => {
    // IndexedDB was missing when these were saved. The first change moves them.
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A, tavily: CANARY_B }))
    const vault = new KeyVault()
    await vault.initialize()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = name => {
      if (name === READABLE_LS_KEY) throw new Error("blocked")
      removeItem(name)
    }
    await change(vault)
    expect((await vault.initialize()).warning).toMatch(/couldn't check or remove old copies/)
    expect(fallbackRecords()).toEqual([READABLE_LS_KEY])

    window.localStorage.removeItem = removeItem
    expect(await vault.initialize()).toEqual({ keys, status: "passwordless" })
    expect(fallbackRecords()).toEqual([])
    await vault.enableProtection(PASS)
    expect(await vault.allKeys()).toEqual(keys)
  })

  it("still removes an older copy later when the copy of a first change has to stay as well", async () => {
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
    const vault = new KeyVault()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await vault.initialize()
    // An older version could only clear IndexedDB. Then a tab without it saved a key.
    store.clear()
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    await vault.setKey("groq", "gsk-newer-key")
    expect(fallbackRecords()).toEqual(["assembly:keys_v1", READABLE_LS_KEY])

    window.localStorage.removeItem = removeItem
    const keys = { groq: "gsk-newer-key", tavily: CANARY_B }
    expect(await vault.initialize()).toEqual({ keys, status: "passwordless" })
    expect(fallbackRecords()).toEqual([])
  })

  it("keeps the copy in localStorage when the first change in IndexedDB fails", async () => {
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
    const vault = new KeyVault()
    await vault.initialize()
    const before = savedText()
    vi.mocked(set).mockRejectedValueOnce(new Error("quota exceeded"))
    await expect(vault.setKey("tavily", CANARY_B)).rejects.toBeInstanceOf(KeyStorageError)
    expect(savedText()).toBe(before)
    await vault.setKey("tavily", CANARY_B)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
    expect(fallbackRecords()).toEqual([])
  })

  it("leaves localStorage alone when IndexedDB doesn't save a change", async () => {
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
    const vault = new KeyVault()
    await vault.initialize()
    const only = savedText()
    vi.mocked(set).mockRejectedValueOnce(new Error("quota exceeded"))
    await expect(vault.removeKey("groq")).rejects.toBeInstanceOf(KeyStorageError)
    expect(savedText()).toBe(only)
    // Now it reports no error, but the new record isn't there.
    vi.mocked(set).mockResolvedValueOnce(undefined)
    await expect(vault.setKey("tavily", CANARY_B)).rejects.toThrow(/did not retain the saved keys/)
    expect(savedText()).toBe(only)

    // Both have keys now. The one in localStorage is from a tab without IndexedDB.
    await vault.setKey("tavily", CANARY_B)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key" }))
    const both = savedText()
    vi.mocked(set).mockRejectedValueOnce(new Error("quota exceeded"))
    await expect(vault.setKey("groq", "gsk-newer-key")).rejects.toBeInstanceOf(KeyStorageError)
    expect(savedText()).toBe(both)
  })

  it("removes only the copy that the first change started from, not an old vault next to it", async () => {
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    const vault = new KeyVault()
    await vault.initialize()
    // An older version without IndexedDB saved this one later, so its key isn't loaded here.
    const oldVault = JSON.stringify(await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A }))
    localStorageBag.set("assembly:keys_encrypted_v3", oldVault)
    await vault.setKey("openrouter", "sk-or-CANARY-C3")
    expect([...localStorageBag]).toEqual([["assembly:keys_encrypted_v3", oldVault]])

    // A tab without IndexedDB can still open it.
    vi.stubGlobal("indexedDB", undefined)
    const other = new KeyVault()
    expect((await other.initialize()).status).toBe("legacy")
    expect(await other.migrateLegacy(LEGACY_PASS, null)).toEqual({ groq: CANARY_A })
  })

  it.each([
    ["removed", (vault: KeyVault) => vault.removeKey("groq"), { tavily: CANARY_B }],
    ["replaced", (vault: KeyVault) => vault.setKey("groq", "gsk-newer-key"), { groq: "gsk-newer-key", tavily: CANARY_B }],
  ])("doesn't take over another tab's key for a provider that was %s", async (_case, change, keys) => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    // A tab without IndexedDB saved these.
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key", tavily: CANARY_B }))
    await change(vault)
    expect(JSON.parse(localStorageBag.get(READABLE_LS_KEY)!)).toEqual({ tavily: CANARY_B })
    await vault.enableProtection(PASS)
    expect(await vault.allKeys()).toEqual(keys)

    await vault.disableProtection(PASS)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key" }))
    await change(vault)
    expect(fallbackRecords()).toEqual([])
  })

  it("removes no key while localStorage keeps another one for that provider", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key", tavily: CANARY_B }))
    const before = savedText()
    const { setItem } = window.localStorage
    window.localStorage.setItem = () => { throw new Error("quota exceeded") }
    await expect(vault.removeKey("groq")).rejects.toBeInstanceOf(KeyStorageError)
    expect(savedText()).toBe(before)

    // A new key is saved anyway. Turning protection on notices the other one.
    await vault.setKey("groq", "gsk-newer-key")
    window.localStorage.setItem = setItem
    await expect(vault.enableProtection(PASS)).rejects.toThrow(/two different keys for groq/)
    await vault.removeKey("groq")
    await vault.enableProtection(PASS)
    expect(await vault.allKeys()).toEqual({ tavily: CANARY_B })
  })

  it("stops a change that can't read the other record in localStorage", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key", tavily: CANARY_B }))
    const before = savedText()
    const { getItem } = window.localStorage
    window.localStorage.getItem = name => {
      if (name === READABLE_LS_KEY) throw new Error("blocked")
      return getItem(name)
    }
    await expect(vault.removeKey("groq")).rejects.toBeInstanceOf(KeyStorageError)
    await expect(vault.enableProtection(PASS)).rejects.toBeInstanceOf(KeyChangeBlockedError)
    expect(savedText()).toBe(before)
  })

  it("takes over keys that only localStorage has when protection is turned on", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    // A tab without IndexedDB saved these. One of them is the same.
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A, tavily: CANARY_B }))
    expect((await vault.initialize()).keys).toEqual({ groq: CANARY_A })
    await vault.enableProtection(PASS)
    expect(await vault.allKeys()).toEqual({ groq: CANARY_A, tavily: CANARY_B })
    expect(fallbackRecords()).toEqual([])

    const reloaded = new KeyVault()
    await reloaded.initialize()
    expect(await reloaded.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
  })

  it("isn't turned on while localStorage has another key for the same provider", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key", tavily: CANARY_B }))
    const before = savedText()
    await expect(vault.enableProtection(PASS)).rejects.toThrow(/two different keys for groq\./)
    expect(savedText()).toBe(before)
    expect(vault.getStatus()).toBe("passwordless")

    // The way out that the message names.
    await vault.clearAll()
    expect(store.size + localStorageBag.size).toBe(0)
    await vault.setKey("groq", CANARY_A)
    await vault.enableProtection(PASS)
    expect(vault.getStatus()).toBe("unlocked")
  })

  it("names every provider with two different keys", async () => {
    store.set(KEYS_STORE_KEY, { groq: CANARY_A, tavily: CANARY_B })
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key", tavily: "tvly-other-key" }))
    const vault = new KeyVault()
    await vault.initialize()
    const change = vault.enableProtection(PASS)
    await expect(change).rejects.toThrow(/two different keys for groq, tavily\./)
    // Settings shows the message of this kind of error instead of its own.
    await expect(change).rejects.toBeInstanceOf(KeyChangeBlockedError)
  })

  it.each([
    ["can't be parsed", "{broken"],
    ["holds no keys", JSON.stringify({ groq: 123 })],
  ])("isn't stopped by a record in localStorage that %s", async (_case, damaged) => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    await vault.setKey("tavily", CANARY_B)
    localStorageBag.set(READABLE_LS_KEY, damaged)
    await vault.removeKey("tavily")
    await vault.enableProtection(PASS)
    expect(await vault.allKeys()).toEqual({ groq: CANARY_A })
    expect(fallbackRecords()).toEqual([])
  })

  it.each([
    ["a passphrase", PASS],
    ["no passphrase", null],
  ])("takes over keys that only localStorage has when a late tab moves an old vault with %s", async (_case, protectWith) => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()
    await vault.initialize()
    // Another tab has moved it already, and one without IndexedDB saved a key after that.
    store.set(KEYS_STORE_KEY, { groq: CANARY_A })
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: "gsk-other-key" }))
    const before = savedText()
    await expect(vault.migrateLegacy(LEGACY_PASS, protectWith)).rejects.toThrow(/two different keys for groq/)
    expect(savedText()).toBe(before)

    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    expect(await vault.migrateLegacy(LEGACY_PASS, protectWith)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
    expect(fallbackRecords()).toEqual([])
  })

  it("forgets the copies it left behind once another tab turned protection off", async () => {
    const readable = JSON.stringify({ tavily: CANARY_B })
    localStorageBag.set(READABLE_LS_KEY, readable)
    const vault = new KeyVault()
    await vault.initialize()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await vault.enableProtection(PASS)
    expect(vault.getWarning()).toMatch(/couldn't check or remove old copies/)
    window.localStorage.removeItem = removeItem

    const other = new KeyVault()
    await other.initialize()
    await other.unlock(PASS)
    await other.disableProtection(PASS)
    expect(fallbackRecords()).toEqual([])
    // A tab without IndexedDB saves the same key again.
    localStorageBag.set(READABLE_LS_KEY, readable)
    expect(await vault.initialize()).toEqual({ keys: { tavily: CANARY_B }, status: "passwordless" })
    expect(fallbackRecords()).toEqual([READABLE_LS_KEY])
  })

  it("doesn't change keys while an old localStorage copy would undo it", async () => {
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
    const vault = new KeyVault()
    await vault.initialize()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await vault.enableProtection(PASS)

    for (const change of [
      () => vault.setKey("groq", "gsk-newer-key"),
      () => vault.removeKey("groq"),
      () => vault.clearAll(),
      () => vault.changePassphrase(PASS, NEW_PASS),
      () => vault.disableProtection(PASS),
    ]) {
      await expect(change()).rejects.toBeInstanceOf(KeyStorageError)
      expect(await vault.initialize()).toMatchObject({ keys: { groq: CANARY_A }, status: "unlocked" })
    }
    await expect(vault.setKey("groq", "gsk-newer-key")).rejects.toThrow(/Saved keys can't be changed/)

    window.localStorage.removeItem = removeItem
    await vault.setKey("groq", "gsk-newer-key")
    expect(fallbackRecords()).toEqual([])
    const reloaded = new KeyVault()
    await reloaded.initialize()
    expect(await reloaded.unlock(PASS)).toEqual({ groq: "gsk-newer-key" })
  })

  it("clears readable keys that an older version saved after this tab was unlocked", async () => {
    const vault = await openProtectedTab()
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    store.set(KEYS_STORE_KEY, { openrouter: "sk-or-CANARY-C3" })
    const before = savedText()
    const { removeItem } = window.localStorage
    window.localStorage.removeItem = () => { throw new Error("blocked") }
    await expect(vault.clearAll()).rejects.toBeInstanceOf(KeyStorageError)
    expect(savedText()).toBe(before)

    window.localStorage.removeItem = removeItem
    onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
    await expect(vault.clearAll()).rejects.toThrow(/may still be saved/)
    // Settings reads storage again after a failure, so it only shows the keys that are left.
    expect((await vault.initialize()).keys).toEqual({ groq: CANARY_A, openrouter: "sk-or-CANARY-C3" })
    await vault.clearAll()
    expect(await vault.initialize()).toEqual({ keys: {}, status: "unlocked" })
    expect(savedText()).not.toMatch(/CANARY/)
  })

  it("removes readable localStorage keys only after an unlock has encrypted them", async () => {
    await openProtectedTab()
    // Saved by an older version while IndexedDB was missing, or left behind by a crash.
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
    store.set(KEYS_STORE_KEY, { openrouter: "sk-or-CANARY-C3" })
    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({
      keys: {},
      status: "locked",
      warning: expect.stringContaining("Some keys are still saved as readable text"),
    })
    expect(fallbackRecords()).toEqual([READABLE_LS_KEY])

    const all = { groq: CANARY_A, tavily: CANARY_B, openrouter: "sk-or-CANARY-C3" }
    expect(await vault.unlock(PASS)).toEqual(all)
    expect(await vault.initialize()).toEqual({ keys: all, status: "unlocked" })
    expect(fallbackRecords()).toEqual([])
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
  })

  it("says that a key in localStorage is still readable until it is encrypted", async () => {
    const vault = await openProtectedTab()
    // Saved by an older version in a tab without IndexedDB.
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    const keys = { groq: CANARY_A, tavily: CANARY_B }
    expect(await vault.initialize({ move: false })).toEqual({
      keys,
      status: "unlocked",
      warning: expect.stringContaining("Some keys are still saved as readable text"),
    })
    onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
    await expect(vault.initialize()).rejects.toThrow(/They are still readable in this browser/)
    expect(await vault.initialize()).toEqual({ keys, status: "unlocked" })
    expect(fallbackRecords()).toEqual([])
  })

  it("reports a failed encrypted write instead of saving readable text", async () => {
    const vault = await openProtectedTab()
    const before = savedText()
    onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })

    await expect(vault.setKey("tavily", CANARY_B)).rejects.toThrow(/couldn't be saved.*nothing was saved as readable text/)
    await expect(vault.removeKey("groq")).rejects.toBeInstanceOf(KeyStorageError)
    expect(savedText()).toBe(before)
    expect(await vault.allKeys()).toEqual({ groq: CANARY_A })
  })

  it("forgets the keys in this tab when locked, even while a save is waiting", async () => {
    const vault = await openProtectedTab()
    const before = savedText()
    const pending = vault.setKey("tavily", CANARY_B)
    await vault.lock()

    await expect(pending).rejects.toBeInstanceOf(VaultLockedError)
    await expect(vault.getKey("groq")).rejects.toBeInstanceOf(VaultLockedError)
    expect(vault.getStatus()).toBe("locked")
    expect(savedText()).toBe(before)
    expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A })
  })

  it("drops saves that were waiting when the tab was locked, even after an unlock", async () => {
    const vault = await openProtectedTab()
    const saves = Promise.allSettled([
      vault.setKey("tavily", CANARY_B),
      vault.setKey("openrouter", "sk-or-CANARY-C3"),
    ])
    await vault.lock()
    await vault.unlock(PASS)
    expect((await saves).map(save => save.status)).toEqual(["rejected", "rejected"])
    expect((await vault.initialize()).keys).toEqual({ groq: CANARY_A })
  })

  it.each([
    ["turning protection on", 1, null, (vault: KeyVault) => vault.enableProtection(PASS)],
    ["changing the passphrase", 2, PASS, (vault: KeyVault) => vault.changePassphrase(PASS, NEW_PASS)],
    ["turning protection off", 1, PASS, (vault: KeyVault) => vault.disableProtection(PASS)],
    ["moving an old vault", 2, "legacy", (vault: KeyVault) => vault.migrateLegacy(LEGACY_PASS, PASS)],
  ])("stays closed when it is locked while %s", async (_case, derivations, start, change) => {
    const open = async () => {
      store.clear()
      if (start === "legacy") await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
      const vault = start === PASS ? await openProtectedTab() : new KeyVault()
      if (start !== PASS) await vault.initialize()
      if (start === null) await vault.setKey("groq", CANARY_A)
      return vault
    }

    // Locked right after the call, or before anything is written: nothing changes.
    const early = await open()
    const before = savedText()
    const pending = change(early)
    await early.lock()
    await expect(pending).rejects.toBeInstanceOf(VaultLockedError)
    expect(savedText()).toBe(before)
    if (start === PASS) await early.unlock(PASS)
    else await early.initialize()
    const derive = crypto.subtle.deriveKey.bind(crypto.subtle) as (...args: unknown[]) => Promise<CryptoKey>
    let derived = 0
    const spy = vi.spyOn(crypto.subtle, "deriveKey").mockImplementation((async (...args: unknown[]) => {
      const key = await derive(...args)
      derived += 1
      if (derived === derivations) await early.lock()
      return key
    }) as never)
    await expect(change(early)).rejects.toBeInstanceOf(VaultLockedError)
    spy.mockRestore()
    expect(savedText()).toBe(before)

    // Locked while it is written: the change is kept, but this tab stays closed.
    const late = await open()
    onTransactionWrite.mockImplementation((_key, value) => { void late.lock(); return value })
    await expect(change(late)).rejects.toBeInstanceOf(VaultLockedError)
    expect(late.isUnlocked()).toBe(false)
  })

  it("stays locked when it is locked while being cleared", async () => {
    const vault = await openProtectedTab()
    const cleared = vault.clearAll()
    await vault.lock()
    await cleared
    expect(vault.getStatus()).toBe("locked")
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    expect(await vault.unlock(PASS)).toEqual({})
  })

  it("doesn't open a vault that is cleared while it is being unlocked", async () => {
    await openProtectedTab()
    const vault = new KeyVault()
    await vault.initialize()
    const [unlock] = await Promise.allSettled([vault.unlock(PASS), vault.clearAll()])
    expect(unlock.status).toBe("rejected")
    expect(await vault.allKeys()).toEqual({})
    expect(store.size).toBe(0)
  })

  it("needs a new look at storage when the vault is gone", async () => {
    const vault = await openProtectedTab()
    const other = new KeyVault()
    await other.initialize()
    await vault.disableProtection(PASS)
    await expect(other.unlock(PASS)).rejects.toThrow(/changed in another tab/)
    expect(other.getStatus()).toBe("loading")
    expect((await other.initialize()).status).toBe("passwordless")
  })

  it("stays locked when it is locked while unlocking", async () => {
    await openProtectedTab()
    const vault = new KeyVault()
    await vault.initialize()
    const pending = vault.unlock(PASS)
    await vault.lock()
    await expect(pending).rejects.toBeInstanceOf(VaultLockedError)
    expect(vault.getStatus()).toBe("locked")
    await expect(vault.allKeys()).rejects.toBeInstanceOf(VaultLockedError)
  })

  it("stops a tab that loaded before protection was turned on from saving readable text", async () => {
    const other = new KeyVault()
    await other.initialize()
    await openProtectedTab()

    await expect(other.setKey("tavily", CANARY_B)).rejects.toThrow(/turned on in another tab/)
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    expect(other.getStatus()).toBe("locked")
    expect(await other.unlock(PASS)).toEqual({ groq: CANARY_A })
    await other.setKey("tavily", CANARY_B)
    expect(savedText()).not.toMatch(/CANARY/)
  })

  it("merges saves from two unlocked tabs", async () => {
    const first = await openProtectedTab()
    const second = new KeyVault()
    await second.initialize()
    await second.unlock(PASS)
    await Promise.all([
      first.setKey("tavily", CANARY_B),
      second.setKey("openrouter", "sk-or-CANARY-C3"),
    ])
    expect((await first.initialize()).keys).toEqual({
      groq: CANARY_A,
      tavily: CANARY_B,
      openrouter: "sk-or-CANARY-C3",
    })
  })

  it("changes the passphrase and locks tabs that still hold the old key", async () => {
    const vault = await openProtectedTab()
    const other = new KeyVault()
    await other.initialize()
    await other.unlock(PASS)
    const before = savedText()

    await expect(vault.changePassphrase("not the right one", NEW_PASS)).rejects.toThrow(/Incorrect passphrase/)
    await expect(vault.changePassphrase(PASS, "too short")).rejects.toThrow(/at least 12 characters/)
    expect(savedText()).toBe(before)

    await vault.changePassphrase(PASS, NEW_PASS)
    await vault.setKey("tavily", CANARY_B)
    await expect(other.setKey("groq", "stale")).rejects.toThrow(/changed in another tab/)
    expect(await other.initialize()).toEqual({ keys: {}, status: "locked" })
    await expect(other.unlock(PASS)).rejects.toThrow(/Incorrect passphrase/)
    expect(await other.unlock(NEW_PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
  })

  it("keeps the current passphrase when a change can't be saved", async () => {
    const vault = await openProtectedTab()
    const before = savedText()
    onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
    await expect(vault.changePassphrase(PASS, NEW_PASS)).rejects.toThrow(/current passphrase still works/)
    expect(savedText()).toBe(before)
    onTransactionWrite.mockImplementation((_key, value) => value)
    await vault.setKey("tavily", CANARY_B)
    await vault.lock()
    expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
  })

  it("turns off only with the passphrase and only when the readable record is saved", async () => {
    const vault = await openProtectedTab()
    const before = savedText()
    await expect(vault.disableProtection("not the right one")).rejects.toThrow(/Incorrect passphrase/)
    onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
    await expect(vault.disableProtection(PASS)).rejects.toThrow(/still encrypted/)
    expect(savedText()).toBe(before)
    expect(vault.getStatus()).toBe("unlocked")

    onTransactionWrite.mockImplementation((_key, value) => value)
    await vault.disableProtection(PASS)
    expect(vault.getStatus()).toBe("passwordless")
    expect([...store]).toEqual([[KEYS_STORE_KEY, { groq: CANARY_A }]])
    expect(await new KeyVault().initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
  })

  it("doesn't let an unlocked tab save after another tab turned protection off", async () => {
    const vault = await openProtectedTab()
    const other = new KeyVault()
    await other.initialize()
    await other.unlock(PASS)
    await vault.disableProtection(PASS)

    await expect(other.setKey("tavily", CANARY_B)).rejects.toBeInstanceOf(VaultLockedError)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(await other.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect(other.getStatus()).toBe("passwordless")
  })

  it("doesn't save or clear through an unlocked tab that missed the change", async () => {
    const vault = await openProtectedTab()
    const tabs = [new KeyVault(), new KeyVault()]
    for (const tab of tabs) {
      await tab.initialize()
      await tab.unlock(PASS)
    }
    await vault.disableProtection(PASS)

    await expect(tabs[0].clearAll()).rejects.toThrow(/changed in another tab/)
    await expect(tabs[0].setKey("tavily", CANARY_B)).rejects.toBeInstanceOf(VaultLockedError)
    // This tab reads the change just before its save runs.
    const [read, save] = await Promise.allSettled([tabs[1].initialize(), tabs[1].setKey("tavily", CANARY_B)])
    expect([read.status, save.status]).toEqual(["fulfilled", "rejected"])
    expect([...store]).toEqual([[KEYS_STORE_KEY, { groq: CANARY_A }]])
  })

  it("keeps keys another tab saved when the mode or the passphrase changes", async () => {
    const first = new KeyVault()
    const second = new KeyVault()
    await first.initialize()
    await second.initialize()
    await second.setKey("groq", CANARY_A)
    await first.enableProtection(PASS)
    await expect(second.enableProtection(NEW_PASS)).rejects.toThrow(/turned on in another tab/)
    await second.unlock(PASS)
    await second.setKey("tavily", CANARY_B)
    await first.changePassphrase(PASS, NEW_PASS)
    await second.unlock(NEW_PASS)
    await second.setKey("openrouter", "sk-or-CANARY-C3")
    await first.disableProtection(NEW_PASS)
    expect(store.get(KEYS_STORE_KEY)).toEqual({
      groq: CANARY_A,
      tavily: CANARY_B,
      openrouter: "sk-or-CANARY-C3",
    })
  })

  it("stays protected when an unlocked vault is cleared", async () => {
    const vault = await openProtectedTab()
    await vault.clearAll()
    expect(vault.getStatus()).toBe("unlocked")
    expect(await vault.allKeys()).toEqual({})

    await vault.setKey("tavily", CANARY_B)
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    expect(savedText()).not.toMatch(/CANARY/)
  })

  it("doesn't clear a vault that another tab protected or gave a new passphrase", async () => {
    const readableTab = new KeyVault()
    await readableTab.initialize()
    const vault = await openProtectedTab()
    const unlockedTab = new KeyVault()
    await unlockedTab.initialize()
    await unlockedTab.unlock(PASS)

    vi.mocked(get).mockRejectedValueOnce(new Error("read failed"))
    await expect(readableTab.clearAll()).rejects.toBeInstanceOf(KeyStorageError)
    expect(store.has(PROTECTED_STORE_KEY)).toBe(true)
    await expect(readableTab.clearAll()).rejects.toThrow(/turned on in another tab/)
    await vault.changePassphrase(PASS, NEW_PASS)
    const before = savedText()
    await expect(unlockedTab.clearAll()).rejects.toThrow(/changed in another tab/)
    expect([readableTab.getStatus(), unlockedTab.getStatus()]).toEqual(["locked", "locked"])
    expect(savedText()).toBe(before)
  })

  it("removes a locked vault without its passphrase", async () => {
    const other = await openProtectedTab()
    const vault = new KeyVault()
    await vault.initialize()
    onTransactionWrite.mockImplementationOnce(() => { throw new Error("delete blocked") })
    await expect(vault.clearAll()).rejects.toBeInstanceOf(KeyStorageError)
    expect(vault.getStatus()).toBe("locked")
    expect(store.has(PROTECTED_STORE_KEY)).toBe(true)

    // One more key doesn't make it another vault.
    await other.setKey("tavily", CANARY_B)
    await vault.clearAll()
    expect(vault.getStatus()).toBe("passwordless")
    expect(store.size).toBe(0)
  })

  it.each([
    ["turned protection off", "passwordless", (tab: KeyVault) => tab.disableProtection(PASS)],
    ["changed the passphrase", "locked", (tab: KeyVault) => tab.changePassphrase(PASS, NEW_PASS)],
    ["removed the vault and saved a new key", "passwordless", async (tab: KeyVault) => {
      await tab.lock()
      await tab.clearAll()
      await tab.setKey("tavily", CANARY_B)
    }],
  ])("doesn't remove keys through an old prompt after another tab %s", async (_case, status, change) => {
    const vault = await openProtectedTab()
    const locked = new KeyVault()
    await locked.initialize()
    await change(vault)
    const before = savedText()

    await expect(locked.clearAll()).rejects.toThrow(/changed in another tab/)
    vi.mocked(get).mockRejectedValueOnce(new Error("read failed"))
    await expect(locked.clearAll()).rejects.toThrow(/couldn't be read/)
    await expect(locked.clearAll()).rejects.toThrow(/changed in another tab/)
    expect(savedText()).toBe(before)

    expect((await locked.initialize()).status).toBe(status)
    await locked.clearAll()
    expect(store.size).toBe(0)
  })

  it.each([
    ["with a passphrase", PASS],
    ["as readable text", null],
  ])("doesn't remove keys that another tab moved out of an old vault %s", async (_case, protectWith) => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const [first, second] = [new KeyVault(), new KeyVault()]
    await first.initialize()
    await second.initialize()
    await first.migrateLegacy(LEGACY_PASS, protectWith)
    const before = savedText()
    await expect(second.clearAll()).rejects.toThrow(/changed in another tab/)
    await expect(second.migrateLegacy(LEGACY_PASS, LEGACY_PASS)).rejects.toThrow(/another tab/i)
    expect(savedText()).toBe(before)
  })

  it.each([
    ["encrypted", PASS, /this tab can't use it/],
    ["as readable text", null, /changed in another tab/],
  ])("doesn't report a removal when an old vault moved to IndexedDB %s", async (_case, protectWith, reason) => {
    localStorageBag.set(
      "assembly:keys_encrypted_v3",
      JSON.stringify(await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A })),
    )
    vi.stubGlobal("indexedDB", undefined)
    const withoutIndexedDb = new KeyVault()
    expect((await withoutIndexedDb.initialize()).status).toBe("legacy")
    vi.stubGlobal("indexedDB", {})
    const other = new KeyVault()
    await other.initialize()
    await other.migrateLegacy(LEGACY_PASS, protectWith)
    await expect(withoutIndexedDb.clearAll()).rejects.toThrow(reason)
    expect((await other.initialize()).keys).toEqual({ groq: CANARY_A })
  })

  it("keeps the keys of an old vault when a tab without IndexedDB saved a new one", async () => {
    store.set("assembly_keys_encrypted_v3", await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A }))
    const vault = new KeyVault()
    await vault.initialize()
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_B }))
    const before = savedText()
    await expect(vault.migrateLegacy(LEGACY_PASS, PASS)).rejects.toThrow(/two different keys for groq\./)
    expect(savedText()).toBe(before)

    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    expect(await vault.migrateLegacy(LEGACY_PASS, PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    expect(fallbackRecords()).toEqual([])
  })

  it.each([
    [2, "assembly_keys_encrypted_v2"],
    [3, "assembly_keys_encrypted_v3"],
  ] as const)("asks for an old v%i vault before it uses keys from a tab that couldn't see it", async (version, name) => {
    store.set(name, await makeLegacyRecord(version, LEGACY_PASS, { groq: CANARY_A, openrouter: "sk-or-CANARY-C3" }))
    vi.stubGlobal("indexedDB", undefined)
    const withoutIndexedDb = new KeyVault()
    await withoutIndexedDb.initialize()
    await withoutIndexedDb.setKey("groq", CANARY_B)
    vi.stubGlobal("indexedDB", {})
    const before = savedText()

    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({
      keys: {},
      status: "legacy",
      warning: expect.stringContaining("also has keys saved as readable text"),
    })
    await expect(vault.removeKey("mistral")).rejects.toBeInstanceOf(VaultLockedError)
    await expect(vault.enableProtection(PASS)).rejects.toBeInstanceOf(VaultLockedError)
    await expect(vault.migrateLegacy(LEGACY_PASS, PASS)).rejects.toThrow(/two different keys for groq\./)
    expect(savedText()).toBe(before)

    // The way out that the message names, at the first try.
    await vault.clearAll()
    expect(store.size + localStorageBag.size).toBe(0)
    expect(vault.getStatus()).toBe("passwordless")
  })

  it("isn't stopped by a damaged old vault", async () => {
    store.set("assembly_keys_encrypted_v3", { v: 3, damaged: true })
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    await vault.enableProtection(PASS)
    expect(await vault.allKeys()).toEqual({ groq: CANARY_A })
  })

  it("doesn't open an encrypted vault in localStorage next to an old one in IndexedDB", async () => {
    store.set("assembly_keys_encrypted_v3", await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A }))
    vi.stubGlobal("indexedDB", undefined)
    const withoutIndexedDb = new KeyVault()
    await withoutIndexedDb.initialize()
    await withoutIndexedDb.setKey("tavily", CANARY_B)
    await withoutIndexedDb.enableProtection(PASS)
    vi.stubGlobal("indexedDB", {})
    const before = savedText()

    const vault = new KeyVault()
    expect((await vault.initialize()).status).toBe("locked")
    const attempt = vault.unlock(PASS)
    await expect(attempt).rejects.toThrow(/older encrypted vault is still saved/)
    await expect(attempt).rejects.toBeInstanceOf(RemoveKeysError)
    expect(savedText()).toBe(before)
    await vault.clearAll()
    expect(store.size + localStorageBag.size).toBe(0)
  })

  it("loads keys that only an old localStorage record has", async () => {
    localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
    expect(await new KeyVault().initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    expect([...store]).toEqual([[KEYS_STORE_KEY, { groq: CANARY_A }]])
    expect(fallbackRecords()).toEqual([])
  })

  it.each([
    ["turning protection off", "loading", (vault: KeyVault) => vault.disableProtection(PASS)],
    ["changing the passphrase", "locked", (vault: KeyVault) => vault.changePassphrase(PASS, NEW_PASS)],
  ])("knows about the new vault when it is locked at the end of %s", async (_case, status, change) => {
    const vault = await openProtectedTab()
    onTransactionWrite.mockImplementationOnce((_key, value) => { void vault.lock(); return value })
    await expect(change(vault)).rejects.toBeInstanceOf(VaultLockedError)
    expect(vault.getStatus()).toBe(status)
    // The prompt is about the vault that is saved now, so it can remove it.
    await vault.clearAll()
    expect(store.size).toBe(0)
  })

  it("doesn't report a removal when another tab already took the locked vault away", async () => {
    const other = await openProtectedTab()
    const locked = new KeyVault()
    await locked.initialize()
    await other.lock()
    await other.clearAll()
    await expect(locked.clearAll()).rejects.toThrow(/changed in another tab/)
    expect(await locked.initialize()).toEqual({ keys: {}, status: "passwordless" })
  })

  it("keeps tabs without IndexedDB away from an encrypted vault there", async () => {
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
    vi.stubGlobal("indexedDB", undefined)
    const tabs = Array.from({ length: 8 }, () => new KeyVault())
    for (const tab of tabs) await tab.initialize()
    const [saving, removing, clearing, reading, using, listing, savingLater, clearingLater] = tabs
    const fresh = new KeyVault()
    vi.stubGlobal("indexedDB", {})
    const other = new KeyVault()
    await other.initialize()
    await other.enableProtection(PASS)
    const before = savedText()

    for (const [tab, action] of [
      [saving, () => saving.setKey("tavily", CANARY_B)],
      [removing, () => removing.removeKey("groq")],
      [clearing, () => clearing.clearAll()],
      [reading, () => reading.initialize()],
      [fresh, () => fresh.initialize()],
      [fresh, () => fresh.clearAll()],
    ] as const) {
      await expect(action()).rejects.toBeInstanceOf(VaultOutOfReachError)
      await expect(tab.allKeys()).rejects.toBeInstanceOf(VaultOutOfReachError)
      await expect(tab.initialize()).rejects.toBeInstanceOf(VaultOutOfReachError)
      expect(tab.getStatus()).toBe("loading")
    }
    expect(savedText()).toBe(before)

    // The note can be there for a moment only, so using a key doesn't let go of it.
    const note = localStorageBag.get(NOTE_LS_KEY)!
    await expect(using.getKey("groq")).rejects.toBeInstanceOf(VaultOutOfReachError)
    await expect(listing.allKeys()).rejects.toBeInstanceOf(VaultOutOfReachError)
    localStorageBag.delete(NOTE_LS_KEY)
    expect(await using.getKey("groq")).toBe(CANARY_A)
    expect(await listing.allKeys()).toEqual({ groq: CANARY_A })
    localStorageBag.set(NOTE_LS_KEY, note)

    // Readable keys in IndexedDB have no note, but the keys these tabs loaded are gone.
    await other.disableProtection(PASS)
    expect(localStorageBag.size).toBe(0)
    await expect(savingLater.setKey("tavily", CANARY_B)).rejects.toThrow(/changed in another tab/)
    await expect(clearingLater.clearAll()).rejects.toThrow(/changed in another tab/)
    expect(await other.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
  })

  it("tells whether a key is still saved without changing what a tab has loaded", async () => {
    const isSaved = (tab: KeyVault, key: string) => tab.whileSaved({ groq: key }, () => undefined)
    const [vault, other] = [new KeyVault(), new KeyVault()]
    const nothingChanged = (tab: KeyVault) => tab.whileSaved({}, () => undefined)
    expect(await isSaved(vault, CANARY_A)).toBe(false)
    await vault.initialize()
    await other.initialize()
    expect(await isSaved(vault, CANARY_A)).toBe(false)
    expect(await nothingChanged(vault)).toBe(true)
    await other.setKey("groq", CANARY_A)
    expect(await isSaved(vault, CANARY_A)).toBe(true)
    expect(await vault.allKeys()).toEqual({})

    await other.enableProtection(PASS)
    expect(await nothingChanged(vault)).toBe(false)
    // An older version saved the key as readable text again, but this tab is in the wrong mode.
    store.set(KEYS_STORE_KEY, { groq: CANARY_A })
    expect(await isSaved(vault, CANARY_A)).toBe(false)
    expect(vault.getStatus()).toBe("passwordless")
    await vault.initialize()
    await vault.unlock(PASS)
    expect(await isSaved(vault, CANARY_A)).toBe(true)

    // Another tab replaces the key, then changes the passphrase, then turns protection off.
    await other.setKey("groq", "gsk-newer-key")
    expect(await isSaved(vault, CANARY_A)).toBe(false)
    expect(await isSaved(vault, "gsk-newer-key")).toBe(true)
    await other.changePassphrase(PASS, NEW_PASS)
    store.set(KEYS_STORE_KEY, { groq: "gsk-newer-key" })
    expect(await isSaved(vault, "gsk-newer-key")).toBe(false)
    await other.disableProtection(NEW_PASS)
    expect(await isSaved(vault, "gsk-newer-key")).toBe(false)
    expect(vault.getStatus()).toBe("unlocked")
    await expect(vault.setKey("tavily", CANARY_B)).rejects.toThrow(/changed in another tab/)

    vi.mocked(get).mockRejectedValueOnce(new Error("read failed"))
    await expect(isSaved(other, "gsk-newer-key")).rejects.toThrow(/couldn't be read/)
    expect(await isSaved(other, "gsk-newer-key")).toBe(true)
    await other.lock()
    await other.clearAll()
    await vault.initialize()
    expect(await isSaved(vault, "gsk-newer-key")).toBe(false)

    // A tab without IndexedDB only looks. It lets go of its keys with the next real read.
    vi.stubGlobal("indexedDB", undefined)
    const withoutIndexedDb = new KeyVault()
    await withoutIndexedDb.initialize()
    await withoutIndexedDb.setKey("groq", CANARY_A)
    expect(await isSaved(withoutIndexedDb, CANARY_A)).toBe(true)
    localStorageBag.set(NOTE_LS_KEY, "true")
    expect(await isSaved(withoutIndexedDb, CANARY_A)).toBe(false)
    expect(withoutIndexedDb.isUnlocked()).toBe(true)
    await expect(withoutIndexedDb.allKeys()).rejects.toBeInstanceOf(VaultOutOfReachError)
  })

  it.each([
    ["IndexedDB", () => { store.set(KEYS_STORE_KEY, { groq: CANARY_A }) }],
    ["localStorage", () => { localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A })) }],
  ])("encrypts nothing from %s while the note for other tabs can't be saved", async (_case, save) => {
    save()
    const vault = new KeyVault()
    await vault.initialize()
    const before = savedText()
    const { setItem } = window.localStorage
    for (const full of [() => { throw new Error("quota exceeded") }, () => undefined]) {
      window.localStorage.setItem = full
      await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on/)
      expect(savedText()).toBe(before)
    }
    window.localStorage.setItem = setItem
    await vault.enableProtection(PASS)
    expect(fallbackRecords()).toEqual([])

    // The note got lost. The keys still open, but nothing new is encrypted without it.
    localStorageBag.clear()
    window.localStorage.setItem = () => { throw new Error("quota exceeded") }
    expect((await vault.initialize()).status).toBe("unlocked")
    await expect(vault.setKey("tavily", CANARY_B)).rejects.toThrow(/Nothing was changed/)
    window.localStorage.setItem = setItem
    await vault.setKey("tavily", CANARY_B)
    expect([...localStorageBag.keys()]).toEqual([NOTE_LS_KEY])
  })

  it("finishes work for a saved key before another tab can replace it", async () => {
    const vault = await openProtectedTab()
    const other = new KeyVault()
    await other.initialize()
    await other.unlock(PASS)
    const order: string[] = []
    const work = vault.whileSaved({ groq: CANARY_A }, async () => {
      order.push("started")
      await new Promise(resolve => setTimeout(resolve, 5))
      order.push("finished")
    })
    const change = other.setKey("groq", "gsk-newer-key").then(() => { order.push("replaced") })
    expect(await work).toBe(true)
    await change
    expect(order).toEqual(["started", "finished", "replaced"])

    const action = vi.fn()
    expect(await vault.whileSaved({ groq: CANARY_A }, action)).toBe(false)
    expect(action).not.toHaveBeenCalled()
    await expect(vault.whileSaved({ groq: "gsk-newer-key" }, () => { throw new Error("no") })).rejects.toThrow("no")
    // With several keys, one that is gone is enough. One more doesn't matter.
    const keys = { groq: "gsk-newer-key", tavily: CANARY_B }
    expect(await vault.whileSaved(keys, action)).toBe(false)
    await other.setKey("tavily", CANARY_B)
    await other.setKey("openrouter", "sk-or-CANARY-C3")
    expect(await vault.whileSaved(keys, action)).toBe(true)
    // A tab that is locked during the look-up does nothing.
    vi.mocked(get).mockImplementationOnce(key => { void vault.lock(); return Promise.resolve(store.get(String(key))) })
    expect(await vault.whileSaved(keys, action)).toBe(false)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it("starts nothing while localStorage can't be read", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    const { getItem } = window.localStorage
    window.localStorage.getItem = () => { throw new Error("blocked") }
    // They still load, but an encrypted vault with newer keys can be in localStorage.
    expect(await vault.initialize()).toMatchObject({ keys: { groq: CANARY_A }, status: "passwordless" })
    const action = vi.fn()
    await expect(vault.whileSaved({ groq: CANARY_A }, action)).rejects.toBeInstanceOf(KeyChangeBlockedError)
    expect(action).not.toHaveBeenCalled()
    window.localStorage.getItem = getItem
    expect(await vault.whileSaved({ groq: CANARY_A }, action)).toBe(true)
    expect(action).toHaveBeenCalledTimes(1)

    // With a passphrase on, an older version can have saved another key there.
    await vault.enableProtection(PASS)
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_B }))
    window.localStorage.getItem = () => { throw new Error("blocked") }
    await expect(vault.whileSaved({ groq: CANARY_A }, action)).rejects.toBeInstanceOf(KeyChangeBlockedError)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it("reports the lock when that happens while a change takes over readable keys", async () => {
    const vault = await openProtectedTab()
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: CANARY_B }))
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce((...args: Parameters<typeof decrypt>) => {
      void vault.lock()
      return decrypt(...args)
    })
    await expect(vault.setKey("openrouter", "sk-or-CANARY-C3")).rejects.toThrow(/was reset while/)
    spy.mockRestore()
    expect(vault.getStatus()).toBe("locked")
    expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })

    // The same a bit earlier, while storage is read.
    vi.mocked(get).mockImplementationOnce(key => {
      void vault.lock()
      return Promise.resolve(store.get(String(key)))
    })
    await expect(vault.setKey("openrouter", "sk-or-CANARY-C3")).rejects.toThrow(/was reset while/)
    expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
  })

  it("puts the note for tabs without IndexedDB right again", async () => {
    // The browser stopped before the encrypted record was saved.
    localStorageBag.set(NOTE_LS_KEY, "true")
    const vault = new KeyVault()
    await vault.initialize()
    expect(localStorageBag.size).toBe(0)
    await vault.setKey("groq", CANARY_A)
    onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
    await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on/)
    expect(localStorageBag.size).toBe(0)

    // It is there before the encrypted record, so a crash in between can't leave a vault without it.
    const noted: boolean[] = []
    onTransactionWrite.mockImplementationOnce((_key, value) => { noted.push(localStorageBag.has(NOTE_LS_KEY)); return value })
    await vault.enableProtection(PASS)
    expect(noted).toEqual([true])
    localStorageBag.clear()
    await vault.initialize()
    onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
    await expect(vault.changePassphrase(PASS, NEW_PASS)).rejects.toThrow(/current passphrase still works/)
    expect([...localStorageBag.keys()]).toEqual([NOTE_LS_KEY])

    // A new passphrase changes the note, so tabs that are open hear about it. A new key doesn't.
    const note = localStorageBag.get(NOTE_LS_KEY)
    await vault.setKey("tavily", CANARY_B)
    expect(localStorageBag.get(NOTE_LS_KEY)).toBe(note)
    await vault.changePassphrase(PASS, NEW_PASS)
    expect(localStorageBag.get(NOTE_LS_KEY)).not.toBe(note)

    await vault.lock()
    await vault.clearAll()
    expect(localStorageBag.size).toBe(0)
  })

  it("tells which locked vault it read, so a page notices when another tab replaced it", async () => {
    const other = await openProtectedTab()
    const vault = new KeyVault()
    await vault.initialize()
    const first = vault.getLockedVault()
    expect(first).toEqual(expect.any(String))
    await other.setKey("tavily", CANARY_B)
    await vault.initialize()
    expect(vault.getLockedVault()).toBe(first)

    await other.changePassphrase(PASS, NEW_PASS)
    await vault.initialize()
    expect(vault.getLockedVault()).not.toBe(first)
    await vault.unlock(NEW_PASS)
    expect(vault.getLockedVault()).toBeUndefined()

    store.clear()
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const legacy = new KeyVault()
    await legacy.initialize()
    expect(legacy.getLockedVault()).toBe("legacy")
  })

  it("doesn't remove a vault from a newer app version through an old prompt", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const legacy = new KeyVault()
    await legacy.initialize()
    store.delete("assembly_keys_encrypted_v2")
    store.set(PROTECTED_STORE_KEY, { v: 6 })
    await expect(legacy.clearAll()).rejects.toThrow(/changed in another tab/)

    store.set(PROTECTED_STORE_KEY, { v: 6, salt: "first" })
    const locked = new KeyVault()
    expect((await locked.initialize()).status).toBe("locked")
    store.set(PROTECTED_STORE_KEY, { v: 6, salt: "second" })
    await expect(locked.clearAll()).rejects.toThrow(/changed in another tab/)
    await locked.initialize()
    await locked.clearAll()
    expect(store.size).toBe(0)
  })

  it.each([
    ["a save", async () => {
      const tab = new KeyVault()
      await tab.initialize()
      await openProtectedTab()
      await expect(tab.setKey("tavily", CANARY_B)).rejects.toThrow(/turned on in another tab/)
      return tab
    }],
    ["clearing the keys", async () => {
      const tab = new KeyVault()
      await tab.initialize()
      await openProtectedTab()
      await expect(tab.clearAll()).rejects.toThrow(/turned on in another tab/)
      return tab
    }],
    ["a save with the old passphrase", async () => {
      const other = await openProtectedTab()
      const tab = new KeyVault()
      await tab.initialize()
      await tab.unlock(PASS)
      await other.changePassphrase(PASS, NEW_PASS)
      await expect(tab.setKey("tavily", CANARY_B)).rejects.toThrow(/changed in another tab/)
      return tab
    }],
    ["moving an old vault", async () => {
      await openProtectedTab()
      const tab = new KeyVault()
      await expect(tab.migrateLegacy(LEGACY_PASS, null)).rejects.toThrow(/already moved these keys/)
      return tab
    }],
  ])("can remove a vault that turned out to be locked during %s", async (_case, findOut) => {
    const tab = await findOut()
    expect(tab.getStatus()).toBe("locked")
    await tab.clearAll()
    expect(store.size).toBe(0)
  })

  it.each([
    ["a version it doesn't know", { v: 6 }],
    ["another key derivation", { kdf: "argon2id" }],
    ["fewer iterations", { iterations: 1000 }],
    ["more iterations than this app uses", { iterations: 4_294_967_295 }],
    ["a missing ciphertext", { ciphertext: undefined }],
  ])("keeps a record with %s and never falls back to readable text", async (_case, change) => {
    await openProtectedTab()
    store.set(PROTECTED_STORE_KEY, { ...(store.get(PROTECTED_STORE_KEY) as object), ...change })
    const before = savedText()
    const vault = new KeyVault()

    expect((await vault.initialize()).status).toBe("locked")
    await expect(vault.unlock(PASS)).rejects.toThrow(/damaged or were saved by a newer version/)
    await expect(vault.setKey("groq", CANARY_B)).rejects.toBeInstanceOf(VaultLockedError)
    expect(savedText()).toBe(before)
  })

  it("rejects ciphertext that was changed", async () => {
    await openProtectedTab()
    const record = store.get(PROTECTED_STORE_KEY) as { ciphertext: string }
    const flipped = record.ciphertext.startsWith("A") ? "B" : "A"
    store.set(PROTECTED_STORE_KEY, { ...record, ciphertext: flipped + record.ciphertext.slice(1) })
    const vault = new KeyVault()
    await vault.initialize()
    await expect(vault.unlock(PASS)).rejects.toThrow(/Incorrect passphrase or damaged vault/)
    expect(vault.getStatus()).toBe("locked")
  })

  it("moves a key saved by an older app version into the encrypted record", async () => {
    const open = await openProtectedTab()
    // An old tab doesn't know the protected record, so it saves a readable one.
    store.set(KEYS_STORE_KEY, { tavily: CANARY_B })
    onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
    await expect(open.initialize()).rejects.toThrow(/They are still readable in this browser/)
    expect(open.getStatus()).toBe("unlocked")
    onTransactionWrite.mockImplementation((_key, value) => value)
    expect(await open.initialize()).toEqual({
      keys: { groq: CANARY_A, tavily: CANARY_B },
      status: "unlocked",
    })
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])

    // An old tab that removed its last key leaves an empty record, which can wait.
    store.set(KEYS_STORE_KEY, {})
    onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
    expect((await open.initialize()).status).toBe("unlocked")
    onTransactionWrite.mockImplementation((_key, value) => value)

    store.set(KEYS_STORE_KEY, { groq: CANARY_A, openrouter: "sk-or-CANARY-C3" })
    const locked = new KeyVault()
    expect((await locked.initialize()).status).toBe("locked")
    expect(await locked.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B, openrouter: "sk-or-CANARY-C3" })
    expect(savedText()).not.toMatch(/CANARY/)
  })

  it.each([
    ["IndexedDB", (keys: object) => void store.set(KEYS_STORE_KEY, keys)],
    ["localStorage", (keys: object) => void localStorageBag.set(READABLE_LS_KEY, JSON.stringify(keys))],
  ])("keeps both keys when an older version saved another one for the same provider in %s", async (_case, save) => {
    const open = await openProtectedTab()
    save({ groq: CANARY_B, tavily: CANARY_B })
    const before = savedText()
    const locked = new KeyVault()
    expect((await locked.initialize()).status).toBe("locked")
    const request = vi.fn()
    for (const action of [
      () => locked.unlock(PASS),
      () => open.initialize(),
      () => open.setKey("tavily", "tvly-newer-key"),
      () => open.removeKey("groq"),
      () => open.changePassphrase(PASS, NEW_PASS),
      () => open.disableProtection(PASS),
      () => open.whileSaved({ groq: CANARY_A }, request),
    ]) await expect(action()).rejects.toThrow(/two different keys for groq\./)
    expect(request).not.toHaveBeenCalled()
    expect(savedText()).toBe(before)
    expect([open.getStatus(), locked.getStatus()]).toEqual(["unlocked", "locked"])

    // The way out that the message names.
    await open.clearAll()
    expect(await open.initialize()).toEqual({ keys: {}, status: "unlocked" })
    expect(savedText()).not.toMatch(/CANARY/)
    await open.setKey("groq", CANARY_B)
    expect(await locked.unlock(PASS)).toEqual({ groq: CANARY_B })
  })

  it.each([
    [2, "assembly_keys_encrypted_v2"],
    [3, "assembly_keys_encrypted_v3"],
  ] as const)("keeps a passphrase on an older encrypted v%i vault", async (version, name) => {
    store.set(name, await makeLegacyRecord(version, LEGACY_PASS, { groq: CANARY_A }))
    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({ keys: {}, status: "legacy" })
    const before = savedText()

    await expect(vault.migrateLegacy("not the right one", LEGACY_PASS)).rejects.toThrow(/Incorrect/)
    onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
    await expect(vault.migrateLegacy(LEGACY_PASS, LEGACY_PASS)).rejects.toThrow(/old vault wasn't changed/)
    expect(savedText()).toBe(before)
    expect(vault.getStatus()).toBe("legacy")

    onTransactionWrite.mockImplementation((_key, value) => value)
    expect(await vault.migrateLegacy(LEGACY_PASS, LEGACY_PASS)).toEqual({ groq: CANARY_A })
    expect(vault.getStatus()).toBe("unlocked")
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    const reloaded = new KeyVault()
    await reloaded.initialize()
    expect(await reloaded.unlock(LEGACY_PASS)).toEqual({ groq: CANARY_A })
  })

  it("stops when older versions saved two different keys for one provider", async () => {
    const open = await openProtectedTab()
    store.set(KEYS_STORE_KEY, { tavily: CANARY_B })
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: "tvly-other-key" }))
    const before = savedText()
    const locked = new KeyVault()
    expect((await locked.initialize()).status).toBe("locked")
    for (const action of [() => open.initialize(), () => open.setKey("groq", "gsk-newer-key"), () => locked.unlock(PASS)]) {
      await expect(action()).rejects.toThrow(/two different keys for tavily/)
    }
    expect(savedText()).toBe(before)

    // The same key in every record is fine.
    store.set(KEYS_STORE_KEY, { groq: CANARY_A, tavily: CANARY_B })
    localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A, tavily: CANARY_B }))
    expect(await locked.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    expect(fallbackRecords()).toEqual([])
  })

  it("asks for a longer passphrase when an old one is too short to keep", async () => {
    await makeLegacyBlob("ninechars", { groq: CANARY_A })
    const vault = new KeyVault()
    await vault.initialize()
    await expect(vault.migrateLegacy("nine char", "nine char")).rejects.toThrow(/Incorrect legacy passphrase/)
    await expect(vault.migrateLegacy("ninechars", "ninechars")).rejects.toBeInstanceOf(WeakPassphraseError)
    expect(store.has("assembly_keys_encrypted_v2")).toBe(true)
    expect(await vault.migrateLegacy("ninechars", PASS)).toEqual({ groq: CANARY_A })
    await vault.lock()
    expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A })
  })

  it("protects the newer keys when another tab already moved the old vault", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()
    await vault.initialize()
    store.set(KEYS_STORE_KEY, { groq: CANARY_B })
    expect(await vault.migrateLegacy(LEGACY_PASS, LEGACY_PASS)).toEqual({ groq: CANARY_B })
    expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])

    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const late = new KeyVault()
    await expect(late.migrateLegacy(LEGACY_PASS, null)).rejects.toThrow(/already moved these keys/)
    expect(late.getStatus()).toBe("locked")
    expect(store.has(KEYS_STORE_KEY)).toBe(false)
  })

  it("never puts keys or passphrases into errors or the console", async () => {
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map(method =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    )
    const vault = await openProtectedTab()
    onTransactionWrite.mockImplementation(() => { throw new Error(`cannot store ${CANARY_B}`) })
    const failures = await Promise.allSettled([
      vault.setKey("tavily", CANARY_B),
      vault.changePassphrase(PASS, NEW_PASS),
      vault.disableProtection(PASS),
      new KeyVault().unlock("not the right one"),
    ])

    expect(failures.map(result => result.status)).toEqual(Array(4).fill("rejected"))
    for (const failure of failures) {
      const shown = String((failure as PromiseRejectedResult).reason)
      for (const secret of [CANARY_A, CANARY_B, PASS, NEW_PASS, "not the right one"]) {
        expect(shown).not.toContain(secret)
      }
    }
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled()
      spy.mockRestore()
    }
  })

  describe("in the localStorage fallback", () => {
    /** A record from an older version, which every change removes. */
    const OLD_LS_KEY = "assembly:keys_encrypted_v3"
    let realSetItem: (key: string, value: string) => void
    beforeEach(() => {
      vi.stubGlobal("indexedDB", undefined)
      realSetItem = window.localStorage.setItem
    })

    it("keeps only ciphertext and needs the passphrase after a refresh", async () => {
      const vault = new KeyVault()
      await vault.initialize()
      await vault.setKey("groq", CANARY_A)
      localStorageBag.set("assembly:keys_encrypted_v3", "{}")
      localStorageBag.set("assembly:keys_v1", JSON.stringify({ groq: CANARY_A }))
      await vault.enableProtection(PASS)
      await vault.setKey("tavily", CANARY_B)
      expect([...localStorageBag.keys()]).toEqual([PROTECTED_LS_KEY])
      expect(savedText()).not.toMatch(/CANARY/)

      const reloaded = new KeyVault()
      expect((await reloaded.initialize()).status).toBe("locked")
      await expect(reloaded.unlock("not the right one")).rejects.toThrow(/Incorrect passphrase/)
      expect(await reloaded.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
      await reloaded.disableProtection(PASS)
      expect([...localStorageBag.keys()]).toEqual([READABLE_LS_KEY])
    })

    it("migrates an encrypted v3 fallback record with its passphrase", async () => {
      localStorageBag.set(
        "assembly:keys_encrypted_v3",
        JSON.stringify(await makeLegacyRecord(3, LEGACY_PASS, { groq: CANARY_A })),
      )
      const vault = new KeyVault()
      expect((await vault.initialize()).status).toBe("legacy")
      expect(await vault.migrateLegacy(LEGACY_PASS, LEGACY_PASS)).toEqual({ groq: CANARY_A })
      expect([...localStorageBag.keys()]).toEqual([PROTECTED_LS_KEY])
    })

    it("removes a locked vault, and a record it can't read", async () => {
      await openProtectedTab()
      const locked = new KeyVault()
      await locked.initialize()
      await locked.clearAll()
      expect(fallbackRecords()).toEqual([])

      localStorageBag.set(READABLE_LS_KEY, "{broken")
      const broken = new KeyVault()
      await expect(broken.initialize()).rejects.toBeInstanceOf(KeyStorageError)
      await broken.clearAll()
      expect(fallbackRecords()).toEqual([])
      expect(broken.getStatus()).toBe("passwordless")
    })

    it("puts everything back when a write or a removal fails", async () => {
      const vault = new KeyVault()
      await vault.initialize()
      await vault.setKey("groq", CANARY_A)
      const readable = savedText()
      window.localStorage.setItem = () => undefined
      await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on/)
      expect(savedText()).toBe(readable)

      window.localStorage.setItem = () => { throw new Error("quota exceeded") }
      await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on/)
      expect(savedText()).toBe(readable)

      window.localStorage.setItem = realSetItem
      const realRemoveItem = window.localStorage.removeItem
      window.localStorage.removeItem = key => {
        if (key === READABLE_LS_KEY) throw new Error("remove blocked")
        realRemoveItem(key)
      }
      await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be turned on/)
      expect(savedText()).toBe(readable)

      window.localStorage.removeItem = realRemoveItem
      await vault.enableProtection(PASS)
      const encrypted = savedText()
      window.localStorage.setItem = () => { throw new Error("quota exceeded") }
      await expect(vault.setKey("tavily", CANARY_B)).rejects.toThrow(/nothing was saved as readable text/)
      expect(savedText()).toBe(encrypted)
    })

    it("puts the current passphrase back even when nothing can be removed", async () => {
      const vault = await openProtectedTab()
      localStorageBag.set(OLD_LS_KEY, "{}")
      const before = savedText()
      window.localStorage.removeItem = () => { throw new Error("remove blocked") }
      await expect(vault.changePassphrase(PASS, NEW_PASS)).rejects.toThrow(/current passphrase still works/)
      expect(savedText()).toBe(before)
      expect(await vault.initialize()).toEqual({ keys: { groq: CANARY_A }, status: "unlocked" })
    })

    it.each([
      ["turning protection on", PASS, (vault: KeyVault) => vault.enableProtection(PASS)],
      ["changing the passphrase", NEW_PASS, (vault: KeyVault) => vault.changePassphrase(PASS, NEW_PASS)],
      ["turning protection off", PASS, (vault: KeyVault) => vault.disableProtection(PASS)],
    ])("says so when %s fails halfway and can't be undone", async (action, opensWith, change) => {
      const vault = await openProtectedTab()
      if (action === "turning protection on") await vault.disableProtection(PASS)
      localStorageBag.set(OLD_LS_KEY, "{}")
      const { removeItem } = window.localStorage
      window.localStorage.removeItem = () => { throw new Error("remove blocked") }
      window.localStorage.setItem = (key, value) => {
        realSetItem(key, value)
        window.localStorage.setItem = () => { throw new Error("quota exceeded") }
      }
      await expect(change(vault)).rejects.toThrow(/couldn't be fully undone, so it may apply anyway/)

      // The keys are still there, and the next unlock cleans up.
      Object.assign(window.localStorage, { setItem: realSetItem, removeItem })
      const reloaded = new KeyVault()
      expect((await reloaded.initialize()).status).toBe("locked")
      expect(await reloaded.unlock(opensWith)).toEqual({ groq: CANARY_A })
      expect(localStorageBag.has(READABLE_LS_KEY)).toBe(false)
    })

    it("never removes the only copy while it undoes a change", async () => {
      const vault = new KeyVault()
      await vault.initialize()
      await vault.setKey("groq", CANARY_A)
      localStorageBag.set(OLD_LS_KEY, "{}")
      const { removeItem } = window.localStorage
      window.localStorage.removeItem = key => {
        if (key === OLD_LS_KEY) throw new Error("remove blocked")
        removeItem(key)
      }
      window.localStorage.setItem = (key, value) => {
        if (key === READABLE_LS_KEY) throw new Error("quota exceeded")
        realSetItem(key, value)
      }
      await expect(vault.enableProtection(PASS)).rejects.toThrow(/couldn't be fully undone/)

      Object.assign(window.localStorage, { setItem: realSetItem, removeItem })
      const reloaded = new KeyVault()
      expect((await reloaded.initialize()).status).toBe("locked")
      expect(await reloaded.unlock(PASS)).toEqual({ groq: CANARY_A })
    })

    it("cleans up at the next unlock when the browser stopped between two steps", async () => {
      await openProtectedTab()
      localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ groq: CANARY_A }))
      const vault = new KeyVault()
      expect((await vault.initialize()).status).toBe("locked")
      expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A })
      expect([...localStorageBag.keys()]).toEqual([PROTECTED_LS_KEY])
      expect(savedText()).not.toMatch(/CANARY/)
    })

    it("moves into IndexedDB with the next unlock once it is available again", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      expect((await vault.initialize()).status).toBe("locked")
      await vault.unlock(PASS)
      expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
      expect(fallbackRecords()).toEqual([])

      // Nothing is left in localStorage that could bring the encrypted keys back.
      window.localStorage.removeItem = () => { throw new Error("blocked") }
      await vault.disableProtection(PASS)
      expect(await new KeyVault().initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    })

    it("doesn't use or remove a copy that stayed in localStorage after the move", async () => {
      const [unlocked, locked] = [await openProtectedTab(), new KeyVault()]
      await locked.initialize()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      window.localStorage.removeItem = () => { throw new Error("blocked") }
      expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A })
      const before = savedText()
      expect(fallbackRecords()).toEqual([PROTECTED_LS_KEY])

      await expect(unlocked.setKey("tavily", CANARY_B)).rejects.toThrow(/this tab can't use it/)
      await expect(locked.clearAll()).rejects.toThrow(/this tab can't use it/)
      expect(savedText()).toBe(before)
    })

    it("says so when clearing leaves the encrypted copy it moved", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
      await vault.unlock(PASS)
      expect(store.size).toBe(0)
      window.localStorage.removeItem = () => { throw new Error("blocked") }
      await expect(vault.clearAll()).rejects.toThrow(/couldn't check or remove old copies/)
      expect(await vault.initialize()).toMatchObject({ keys: {}, status: "unlocked" })
    })

    it("still unlocks when it can't move into IndexedDB yet", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
      expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A })
      expect([...localStorageBag.keys()]).toEqual([PROTECTED_LS_KEY])

      // Turning protection off moves the vault first, or the encrypted copy would win.
      onTransactionWrite.mockImplementation((_key, value) => value)
      const { removeItem } = window.localStorage
      window.localStorage.removeItem = () => { throw new Error("blocked") }
      await expect(vault.disableProtection(PASS)).rejects.toThrow(/until the old copies are gone/)
      expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
      window.localStorage.removeItem = removeItem
      await vault.disableProtection(PASS)
      expect(localStorageBag.size).toBe(0)
      expect(await new KeyVault().initialize()).toEqual({ keys: { groq: CANARY_A }, status: "passwordless" })
    })

    it.each([
      ["the passphrase", NEW_PASS, "locked", (vault: KeyVault) => vault.changePassphrase(PASS, NEW_PASS)],
      ["to readable text", null, "passwordless", (vault: KeyVault) => vault.disableProtection(PASS)],
    ])("moves the vault and changes %s in one go", async (_case, opensWith, status, change) => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
      await vault.unlock(PASS)
      expect(store.size).toBe(0)

      // A tab that is locked during the move keeps the old passphrase.
      onTransactionWrite.mockImplementationOnce((_key, value) => { void vault.lock(); return value })
      await expect(change(vault)).rejects.toBeInstanceOf(VaultLockedError)
      localStorageBag.set(PROTECTED_LS_KEY, JSON.stringify(store.get(PROTECTED_STORE_KEY)))
      store.clear()
      onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
      await vault.unlock(PASS)
      expect(store.size).toBe(0)

      await change(vault)
      expect(fallbackRecords()).toEqual([])
      const reloaded = new KeyVault()
      expect((await reloaded.initialize()).status).toBe(status)
      if (opensWith) await reloaded.unlock(opensWith)
      expect(await reloaded.allKeys()).toEqual({ groq: CANARY_A })
    })

    it("moves nothing in a read that another tab's change started", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
      await vault.unlock(PASS)
      // Every attempt to move sets the note and removes it again, and other tabs hear both.
      const { setItem } = window.localStorage
      const written = vi.fn(setItem)
      window.localStorage.setItem = written
      expect(await vault.initialize({ move: false })).toEqual({ keys: { groq: CANARY_A }, status: "unlocked" })
      expect(written).not.toHaveBeenCalled()
      await vault.initialize()
      expect(written).toHaveBeenCalledTimes(1)

      store.set(KEYS_STORE_KEY, { tavily: CANARY_B })
      expect(await vault.initialize({ move: false })).toEqual({
        keys: { groq: CANARY_A, tavily: CANARY_B },
        status: "unlocked",
        warning: expect.stringContaining("Some keys are still saved as readable text"),
      })
    })

    it("doesn't take an encrypted vault for gone while localStorage can't be read", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const [open, waiting] = [new KeyVault(), new KeyVault()]
      await open.initialize()
      onTransactionWrite.mockImplementation(() => { throw new Error("quota exceeded") })
      await open.unlock(PASS)
      await waiting.initialize()
      // An older version saved a readable key, so IndexedDB isn't empty.
      store.set(KEYS_STORE_KEY, { tavily: CANARY_B })
      const before = savedText()
      const { getItem } = window.localStorage
      window.localStorage.getItem = () => { throw new Error("blocked") }
      for (const action of [
        () => open.initialize(),
        () => open.clearAll(),
        () => waiting.initialize(),
        () => waiting.unlock(PASS),
        () => waiting.clearAll(),
        () => open.whileSaved({ groq: CANARY_A }, () => undefined),
      ]) await expect(action()).rejects.toBeInstanceOf(KeyChangeBlockedError)
      expect([open.getStatus(), waiting.getStatus()]).toEqual(["unlocked", "locked"])
      window.localStorage.getItem = getItem
      expect(savedText()).toBe(before)

      // Both go on where they were once it works again.
      onTransactionWrite.mockImplementation((_key, value) => value)
      const all = { groq: CANARY_A, tavily: CANARY_B }
      expect(await open.initialize()).toEqual({ keys: all, status: "unlocked" })
      expect(await waiting.unlock(PASS)).toEqual(all)
    })

    it("keeps both keys when IndexedDB has another readable one for the same provider", async () => {
      // This key was saved first. A tab without IndexedDB can't see it.
      store.set(KEYS_STORE_KEY, { groq: CANARY_B })
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      expect((await vault.initialize()).status).toBe("locked")
      const before = savedText()
      await expect(vault.unlock(PASS)).rejects.toThrow(/two different keys for groq/)
      expect(savedText()).toBe(before)
      expect(vault.getStatus()).toBe("locked")

      await vault.clearAll()
      expect(store.size + localStorageBag.size).toBe(0)
      expect(vault.getStatus()).toBe("passwordless")
    })

    it("stops an unlocked tab when IndexedDB gets another key for the same provider", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
      await vault.unlock(PASS)
      store.set(KEYS_STORE_KEY, { groq: CANARY_B })
      const before = savedText()
      for (const action of [
        () => vault.initialize(),
        () => vault.setKey("tavily", CANARY_B),
        () => vault.removeKey("groq"),
        () => vault.changePassphrase(PASS, NEW_PASS),
        () => vault.disableProtection(PASS),
        () => vault.whileSaved({ groq: CANARY_A }, () => undefined),
      ]) await expect(action()).rejects.toThrow(/two different keys for groq/)
      expect(savedText()).toBe(before)

      // It goes on once both have the same key.
      store.set(KEYS_STORE_KEY, { groq: CANARY_A })
      expect((await vault.initialize()).keys).toEqual({ groq: CANARY_A })
      expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
      expect(fallbackRecords()).toEqual([])
    })

    it("moves the vault before it is turned off, also next to a readable key in IndexedDB", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
      await vault.unlock(PASS)
      store.set(KEYS_STORE_KEY, { tavily: CANARY_B })
      const { removeItem } = window.localStorage
      window.localStorage.removeItem = name => {
        if (name === PROTECTED_LS_KEY) throw new Error("blocked")
        removeItem(name)
      }
      // The encrypted copy that has to stay would win over readable keys.
      await expect(vault.disableProtection(PASS)).rejects.toThrow(/until the old copies are gone/)
      expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
    })

    it("can clear two different keys from an unlocked tab", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      const vault = new KeyVault()
      await vault.initialize()
      onTransactionWrite.mockImplementationOnce(() => { throw new Error("quota exceeded") })
      await vault.unlock(PASS)
      store.set(KEYS_STORE_KEY, { groq: CANARY_B })
      await vault.clearAll()
      expect(await vault.initialize()).toEqual({ keys: {}, status: "unlocked" })
      expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
      expect(fallbackRecords()).toEqual([])
    })

    it("isn't hidden by readable keys that an older version saves in IndexedDB later", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      store.set(KEYS_STORE_KEY, { tavily: CANARY_B })
      const vault = new KeyVault()
      expect((await vault.initialize()).status).toBe("locked")
      expect(await vault.unlock(PASS)).toEqual({ groq: CANARY_A, tavily: CANARY_B })
      expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
      expect(fallbackRecords()).toEqual([])
    })

    it("takes over readable keys from both stores when it moves, or stops if they differ", async () => {
      await openProtectedTab()
      vi.stubGlobal("indexedDB", {})
      // Older versions saved these, one with IndexedDB and one without.
      store.set(KEYS_STORE_KEY, { tavily: CANARY_B })
      localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ tavily: "tvly-other-key" }))
      const vault = new KeyVault()
      await vault.initialize()
      const before = savedText()
      await expect(vault.unlock(PASS)).rejects.toThrow(/two different keys for tavily\./)
      expect(savedText()).toBe(before)

      localStorageBag.set(READABLE_LS_KEY, JSON.stringify({ openrouter: "sk-or-CANARY-C3" }))
      const all = { groq: CANARY_A, tavily: CANARY_B, openrouter: "sk-or-CANARY-C3" }
      expect(await vault.unlock(PASS)).toEqual(all)
      expect(await vault.initialize()).toEqual({ keys: all, status: "unlocked" })
      expect([...store.keys()]).toEqual([PROTECTED_STORE_KEY])
      expect(fallbackRecords()).toEqual([])
    })
  })
})
