/** Local KeyVault persistence and legacy-migration regression tests. */
import { describe, it, expect, vi, beforeEach } from "vitest"

const store = new Map<string, unknown>()
vi.mock("idb-keyval", () => ({
  get: vi.fn((key: string) => Promise.resolve(store.get(key))),
  set: vi.fn((key: string, value: unknown) => { store.set(key, value); return Promise.resolve() }),
  del: vi.fn((key: string) => { store.delete(key); return Promise.resolve() }),
}))

import { del, get, set } from "idb-keyval"
import { KeyVault, KeyStorageError, VaultLockedError, KEYS_STORE_KEY } from "./key-vault"

const CANARY_A = "gsk-CANARY-VAULT-A1"
const CANARY_B = "tvly-CANARY-VAULT-B2"
const LEGACY_PASS = "old correct horse battery staple"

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

async function makeLegacyBlob(passphrase: string, keys: Record<string, string>) {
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
    { name: "PBKDF2", salt, iterations: 210_000, hash: "SHA-256" },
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
  await set("assembly_keys_encrypted_v2", {
    v: 2,
    salt: b64(salt),
    iv: b64(iv),
    ciphertext: b64(ciphertext),
  })
}

describe("KeyVault local persistence", () => {
  beforeEach(() => {
    store.clear()
    lockQueue = Promise.resolve()
    installWebLocks()
    installLocalStorage()
    vi.stubGlobal("indexedDB", {})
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

  it("initializes without a passphrase and persists keys locally across reloads", async () => {
    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({ keys: {}, requiresLegacyUnlock: false })
    expect(vault.isUnlocked()).toBe(true)

    await vault.setKey("groq", CANARY_A)
    await vault.setKey("tavily", CANARY_B)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A, tavily: CANARY_B })

    const reloaded = new KeyVault()
    expect(await reloaded.initialize()).toEqual({
      keys: { groq: CANARY_A, tavily: CANARY_B },
      requiresLegacyUnlock: false,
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
      requiresLegacyUnlock: false,
    })
  })

  it("automatically migrates legacy plaintext records into the current local store", async () => {
    await set("assembly_keys_v1", { groq: CANARY_A })
    const vault = new KeyVault()

    expect(await vault.hasPersisted()).toBe(true)
    expect(await vault.initialize()).toEqual({
      keys: { groq: CANARY_A },
      requiresLegacyUnlock: false,
    })
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(store.has("assembly_keys_v1")).toBe(false)
  })

  it("requires the old passphrase only to migrate an existing encrypted v2 vault", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()

    expect(await vault.initialize()).toEqual({ keys: {}, requiresLegacyUnlock: true })
    expect(vault.isUnlocked()).toBe(false)
    await expect(vault.unlock("incorrect passphrase")).rejects.toThrow(/Incorrect legacy passphrase/)
    expect(await vault.hasLegacyEncrypted()).toBe(true)

    expect(await vault.unlock(LEGACY_PASS)).toEqual({ groq: CANARY_A })
    expect(vault.isUnlocked()).toBe(true)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
    expect(await vault.hasLegacyEncrypted()).toBe(false)
  })

  it("preserves a newer local record when another tab already completed migration", async () => {
    await makeLegacyBlob(LEGACY_PASS, { groq: CANARY_A })
    const vault = new KeyVault()
    expect(await vault.initialize()).toEqual({ keys: {}, requiresLegacyUnlock: true })

    const newerRecord = { groq: CANARY_B, openrouter: "sk-or-CANARY-NEWER-C3" }
    store.set(KEYS_STORE_KEY, newerRecord)

    await expect(vault.unlock(LEGACY_PASS)).resolves.toEqual(newerRecord)
    expect(store.get(KEYS_STORE_KEY)).toEqual(newerRecord)
    expect(await vault.allKeys()).toEqual(newerRecord)
    expect(await vault.hasLegacyEncrypted()).toBe(false)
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
      requiresLegacyUnlock: false,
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
      requiresLegacyUnlock: false,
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

  it("preserves the previous local record when an IndexedDB write fails", async () => {
    const vault = new KeyVault()
    await vault.initialize()
    await vault.setKey("groq", CANARY_A)
    vi.mocked(set).mockRejectedValue(new Error("IndexedDB write failed"))

    await expect(vault.setKey("tavily", CANARY_B)).rejects.toBeInstanceOf(KeyStorageError)
    expect(store.get(KEYS_STORE_KEY)).toEqual({ groq: CANARY_A })
  })
})
