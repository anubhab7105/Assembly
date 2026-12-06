import { get, set, del } from "idb-keyval"

/**
 * Local KeyVault.
 *
 * New credentials are stored in this browser profile's IndexedDB (with a
 * localStorage fallback) and are available without a user-created passphrase.
 * This is local persistence, not encryption at rest: protect the OS account
 * and browser profile. Existing passphrase-encrypted vaults can be unlocked
 * once and migrated into the local store.
 */
export const KEYS_STORE_KEY = "assembly_keys_local_v4"
const LS_FALLBACK_KEY = "assembly:keys_local_v4"
const ENCRYPTED_STORE_KEY = ["assembly", "keys", "encrypted", "v3"].join("_")
const ENCRYPTED_LS_FALLBACK_KEY = "assembly:keys_encrypted_v3"
const LEGACY_PLAINTEXT_KEY = "assembly_keys_v1"
const LEGACY_LS_KEY = "assembly:keys_v1"
const LEGACY_ENCRYPTED_KEY = "assembly_keys_encrypted_v2"
const LEGACY_BLOBS = [LEGACY_ENCRYPTED_KEY, "assembly_keys_encrypted", "assembly_master_key"]
const LEGACY_KDF_ITERATIONS = 210_000
const CURRENT_KDF_ITERATIONS = 600_000
const CURRENT_FORMAT_VERSION = 3
const VAULT_WRITE_LOCK = "assembly-key-vault-write"

type EncryptedRecord = {
  v: number
  kdf: "PBKDF2-SHA-256"
  iterations: number
  salt: string
  iv: string
  ciphertext: string
}

type LegacyEncryptedRecord = {
  v: number
  salt: string
  iv: string
  ciphertext: string
}

export class KeyStorageError extends Error {
  constructor(message = "Couldn't update saved keys on this device. Local browser storage is unavailable or the change could not be verified.") {
    super(message)
    this.name = "KeyStorageError"
  }
}

export class VaultLockedError extends Error {
  constructor(message = "Existing encrypted keys must be migrated before they can be used.") {
    super(message)
    this.name = "VaultLockedError"
  }
}

function isKeysRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  return Object.entries(value as Record<string, unknown>).every(
    ([key, item]) => typeof key === "string" && typeof item === "string",
  )
}

function isEncryptedRecord(value: unknown): value is EncryptedRecord {
  if (typeof value !== "object" || value === null) return false
  const record = value as Partial<EncryptedRecord>
  return record.v === CURRENT_FORMAT_VERSION
    && record.kdf === "PBKDF2-SHA-256"
    && typeof record.iterations === "number"
    && record.iterations >= CURRENT_KDF_ITERATIONS
    && typeof record.salt === "string"
    && typeof record.iv === "string"
    && typeof record.ciphertext === "string"
}

function isLegacyEncryptedRecord(value: unknown): value is LegacyEncryptedRecord {
  if (typeof value !== "object" || value === null) return false
  const record = value as Partial<LegacyEncryptedRecord>
  return record.v === 2
    && typeof record.salt === "string"
    && typeof record.iv === "string"
    && typeof record.ciphertext === "string"
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

async function deriveLegacyKey(
  passphrase: string,
  salt: Uint8Array,
  iterations = CURRENT_KDF_ITERATIONS,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  )
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  )
}

async function decryptLegacyRecord(
  record: EncryptedRecord | LegacyEncryptedRecord,
  passphrase: string,
): Promise<Record<string, string>> {
  const iterations = "iterations" in record ? record.iterations : LEGACY_KDF_ITERATIONS
  const key = await deriveLegacyKey(passphrase, fromBase64(record.salt), iterations)
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(record.iv) as BufferSource },
    key,
    fromBase64(record.ciphertext) as BufferSource,
  )
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext))
  if (!isKeysRecord(parsed)) throw new Error("Invalid legacy vault payload")
  return { ...parsed }
}

async function withVaultWriteLock<T>(work: () => Promise<T>): Promise<T> {
  const lockManager = typeof navigator === "undefined" ? undefined : navigator.locks
  if (!lockManager) {
    throw new KeyStorageError(
      "This browser cannot safely coordinate saved-key updates across tabs. Use a current browser with Web Locks support.",
    )
  }
  return lockManager.request(VAULT_WRITE_LOCK, { mode: "exclusive" }, work)
}

export interface KeyVaultInitialization {
  keys: Record<string, string>
  requiresLegacyUnlock: boolean
}

export class KeyVault {
  private cache: Record<string, string> = {}
  private loaded = false
  private lifecycleGeneration = 0
  private unlockGeneration = 0
  private writeChain: Promise<void> = Promise.resolve()
  private primaryStoreAvailable = typeof indexedDB !== "undefined"

  private async readStoredKeys(): Promise<unknown> {
    try {
      if (this.primaryStoreAvailable) {
        const stored = await get<unknown>(KEYS_STORE_KEY)
        if (stored !== undefined) return stored
      }
      if (typeof window === "undefined") return undefined
      const raw = window.localStorage.getItem(LS_FALLBACK_KEY)
      return raw ? JSON.parse(raw) as unknown : undefined
    } catch {
      throw new KeyStorageError()
    }
  }

  private async writeStoredKeys(
    keys: Record<string, string>,
    preserveExisting = false,
  ): Promise<Record<string, string>> {
    let keysToWrite = { ...keys }
    if (preserveExisting) {
      // Migration can race another tab that already wrote and edited the new
      // local store. The caller holds the shared Web Lock while this is read.
      const existing = await this.readStoredKeys()
      if (existing !== undefined) {
        if (!isKeysRecord(existing)) {
          throw new KeyStorageError("The saved local key data is invalid. Existing data was left untouched.")
        }
        keysToWrite = { ...existing }
      }
    }

    try {
      if (this.primaryStoreAvailable) {
        await set(KEYS_STORE_KEY, keysToWrite)
      } else {
        if (typeof window === "undefined") throw new Error("No browser storage")
        window.localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(keysToWrite))
      }
    } catch {
      throw new KeyStorageError()
    }

    const verified = await this.readStoredKeys()
    if (!isKeysRecord(verified) || JSON.stringify(verified) !== JSON.stringify(keysToWrite)) {
      throw new KeyStorageError(
        "Local storage did not retain the saved keys. The previous data was left untouched.",
      )
    }
    return { ...keysToWrite }
  }

  private async readCurrentEncrypted(): Promise<unknown> {
    try {
      if (this.primaryStoreAvailable) {
        const stored = await get<unknown>(ENCRYPTED_STORE_KEY)
        if (stored !== undefined) return stored
      }
      if (typeof window === "undefined") return undefined
      const raw = window.localStorage.getItem(ENCRYPTED_LS_FALLBACK_KEY)
      return raw ? JSON.parse(raw) as unknown : undefined
    } catch {
      throw new KeyStorageError()
    }
  }

  private async readLegacyEncrypted(): Promise<LegacyEncryptedRecord | undefined> {
    if (!this.primaryStoreAvailable) return undefined
    for (const key of LEGACY_BLOBS) {
      try {
        const value = await get<unknown>(key)
        if (isLegacyEncryptedRecord(value)) return value
      } catch {
        throw new KeyStorageError()
      }
    }
    return undefined
  }

  private async readLegacyPlaintext(): Promise<unknown> {
    if (this.primaryStoreAvailable) {
      try { return await get<unknown>(LEGACY_PLAINTEXT_KEY) } catch { throw new KeyStorageError() }
    }
    try {
      if (typeof window === "undefined") return undefined
      const raw = window.localStorage.getItem(LEGACY_LS_KEY)
      return raw ? JSON.parse(raw) as unknown : undefined
    } catch {
      throw new KeyStorageError()
    }
  }

  private async removeLegacyPlaintext(): Promise<void> {
    if (this.primaryStoreAvailable) {
      try { await del(LEGACY_PLAINTEXT_KEY) } catch {
        throw new KeyStorageError("The local key store was saved, but an old plaintext copy could not be removed.")
      }
    }
    try {
      if (typeof window !== "undefined") window.localStorage.removeItem(LEGACY_LS_KEY)
    } catch {
      throw new KeyStorageError("The local key store was saved, but an old localStorage copy could not be removed.")
    }
  }

  private async clearLegacyEncryptedBlobs(bestEffort = false): Promise<void> {
    if (this.primaryStoreAvailable) {
      for (const key of [ENCRYPTED_STORE_KEY, ...LEGACY_BLOBS]) {
        try {
          await del(key)
        } catch {
          if (!bestEffort) {
            throw new KeyStorageError(`Couldn't remove legacy credential record ${key}. Some saved credentials may remain on this device.`)
          }
        }
      }
    }
    try {
      if (typeof window !== "undefined") {
        window.localStorage.removeItem(ENCRYPTED_LS_FALLBACK_KEY)
        window.localStorage.removeItem("assembly_remember_keys")
      }
    } catch {
      if (!bestEffort) {
        throw new KeyStorageError("Couldn't remove legacy encrypted browser storage. Some saved credentials may remain on this device.")
      }
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(work, work)
    this.writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  private assertUnlockGeneration(generation: number): void {
    if (generation !== this.unlockGeneration) {
      throw new VaultLockedError("The local key store was reset while loading saved keys. Try again.")
    }
  }

  private assertLifecycleGeneration(generation: number): void {
    if (generation !== this.lifecycleGeneration || !this.isUnlocked()) {
      throw new VaultLockedError("The local key store was reset while this operation was pending. Try again.")
    }
  }

  private async readLatestKeys(): Promise<Record<string, string>> {
    const stored = await this.readStoredKeys()
    if (stored === undefined) return {}
    if (!isKeysRecord(stored)) {
      throw new KeyStorageError("The saved local key data is invalid. Existing data was left untouched.")
    }
    return { ...stored }
  }

  async initialize(): Promise<KeyVaultInitialization> {
    const generation = ++this.unlockGeneration
    return withVaultWriteLock(async () => {
      const stored = await this.readStoredKeys()
      this.assertUnlockGeneration(generation)
      if (stored !== undefined) {
        if (!isKeysRecord(stored)) {
          throw new KeyStorageError("The saved local key data is invalid. Existing data was left untouched.")
        }
        this.cache = { ...stored }
        this.loaded = true
        return { keys: { ...stored }, requiresLegacyUnlock: false }
      }

      const encrypted = await this.readCurrentEncrypted()
      this.assertUnlockGeneration(generation)
      const legacyEncrypted = await this.readLegacyEncrypted()
      this.assertUnlockGeneration(generation)
      if (encrypted !== undefined || legacyEncrypted !== undefined) {
        this.cache = {}
        this.loaded = false
        return { keys: {}, requiresLegacyUnlock: true }
      }

      const legacyPlaintext = await this.readLegacyPlaintext()
      this.assertUnlockGeneration(generation)
      if (legacyPlaintext !== undefined) {
        if (!isKeysRecord(legacyPlaintext)) {
          throw new KeyStorageError("The saved legacy key data is invalid. Existing data was left untouched.")
        }
        const keys = { ...legacyPlaintext }
        await this.writeStoredKeys(keys)
        this.assertUnlockGeneration(generation)
        await this.removeLegacyPlaintext()
        this.assertUnlockGeneration(generation)
        this.cache = keys
        this.loaded = true
        return { keys: { ...keys }, requiresLegacyUnlock: false }
      }

      this.cache = {}
      this.loaded = true
      return { keys: {}, requiresLegacyUnlock: false }
    })
  }

  async hasPersisted(): Promise<boolean> {
    if ((await this.readStoredKeys()) !== undefined) return true
    if ((await this.readCurrentEncrypted()) !== undefined) return true
    if ((await this.readLegacyPlaintext()) !== undefined) return true
    return this.hasLegacyEncrypted()
  }

  isUnlocked(): boolean {
    return this.loaded
  }

  /**
   * One-time migration for existing passphrase-encrypted vaults.
   * New vaults never require or create a passphrase.
   */
  async unlock(passphrase: string): Promise<Record<string, string>> {
    const generation = ++this.unlockGeneration
    const assertCurrent = () => this.assertUnlockGeneration(generation)

    return withVaultWriteLock(async () => {
      if (!passphrase || passphrase.length < 8) {
        throw new Error("The existing vault passphrase must contain at least 8 characters.")
      }

      const encrypted = await this.readCurrentEncrypted()
      assertCurrent()
      let keys: Record<string, string>
      if (isEncryptedRecord(encrypted)) {
        try {
          keys = await decryptLegacyRecord(encrypted, passphrase)
        } catch {
          assertCurrent()
          throw new Error("Incorrect passphrase or damaged vault. No saved data was changed.")
        }
      } else {
        const legacy = await this.readLegacyEncrypted()
        assertCurrent()
        if (!legacy) {
          throw new Error("No passphrase-protected legacy vault was found.")
        }
        try {
          keys = await decryptLegacyRecord(legacy, passphrase)
        } catch {
          assertCurrent()
          throw new Error("Incorrect legacy passphrase or damaged vault. Nothing was deleted.")
        }
      }

      assertCurrent()
      const migratedKeys = await this.writeStoredKeys(keys, true)
      assertCurrent()
      await this.removeLegacyPlaintext().catch(() => undefined)
      await this.clearLegacyEncryptedBlobs(true)
      assertCurrent()
      this.cache = { ...migratedKeys }
      this.loaded = true
      return { ...migratedKeys }
    })
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) throw new VaultLockedError()
  }

  async setKey(provider: string, key: string): Promise<void> {
    const id = (provider || "").trim()
    const secret = (key || "").trim()
    if (!id) throw new Error("Unknown provider. Nothing was saved.")
    if (!secret) throw new Error("Empty key. Nothing was saved.")
    const generation = this.lifecycleGeneration
    await this.ensureLoaded()

    await this.enqueue(() => withVaultWriteLock(async () => {
      this.assertLifecycleGeneration(generation)
      const latest = await this.readLatestKeys()
      this.assertLifecycleGeneration(generation)
      const next = { ...latest, [id]: secret }
      await this.writeStoredKeys(next)
      this.assertLifecycleGeneration(generation)
      this.cache = next
    }))
  }

  async removeKey(provider: string): Promise<void> {
    const id = (provider || "").trim()
    if (!id) return
    const generation = ++this.lifecycleGeneration
    await this.ensureLoaded()

    await this.enqueue(() => withVaultWriteLock(async () => {
      this.assertLifecycleGeneration(generation)
      const latest = await this.readLatestKeys()
      this.assertLifecycleGeneration(generation)
      // Remove stale encrypted copies before committing the deletion. If
      // cleanup fails, the current local record (including this key) is kept.
      await this.clearLegacyEncryptedBlobs()
      this.assertLifecycleGeneration(generation)
      if (!(id in latest)) {
        this.cache = latest
        return
      }
      const next = { ...latest }
      delete next[id]
      await this.writeStoredKeys(next)
      this.assertLifecycleGeneration(generation)
      this.cache = next
    }))
  }

  async getKey(provider: string): Promise<string | null> {
    await this.ensureLoaded()
    return this.cache[provider] ?? null
  }

  async allKeys(): Promise<Record<string, string>> {
    await this.ensureLoaded()
    return { ...this.cache }
  }

  async lock(): Promise<void> {
    this.lifecycleGeneration += 1
    this.unlockGeneration += 1
    this.cache = {}
    this.loaded = false
  }

  async clearAll(): Promise<void> {
    this.lifecycleGeneration += 1
    this.unlockGeneration += 1
    await this.enqueue(() => withVaultWriteLock(async () => {
      try {
        if (this.primaryStoreAvailable) {
          await del(KEYS_STORE_KEY)
          await del(LEGACY_PLAINTEXT_KEY)
        }
        if (typeof window !== "undefined") {
          window.localStorage.removeItem(LS_FALLBACK_KEY)
          window.localStorage.removeItem(LEGACY_LS_KEY)
        }
        await this.clearLegacyEncryptedBlobs()
      } catch (error) {
        if (error instanceof KeyStorageError) throw error
        throw new KeyStorageError()
      }
      this.cache = {}
      this.loaded = true
    }))
  }

  async hasLegacyEncrypted(): Promise<boolean> {
    try {
      if ((await this.readCurrentEncrypted()) !== undefined) return true
      return (await this.readLegacyEncrypted()) !== undefined
    } catch {
      return false
    }
  }
}

export const globalVault = new KeyVault()
