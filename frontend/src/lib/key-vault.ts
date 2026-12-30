import { createStore, del, get, promisifyRequest, set } from "idb-keyval"

/**
 * Local KeyVault.
 *
 * By default, credentials are saved as readable text in this browser profile's
 * IndexedDB (with a localStorage fallback) and need no passphrase. This is local
 * persistence, not encryption at rest: protect the OS account and browser
 * profile.
 *
 * With passphrase protection turned on, this code saves ciphertext only. A tab
 * that still runs an older version can add a readable record. The next unlock
 * encrypts its keys, unless the vault has another key for the same provider: then
 * nothing changes, and the user has to sort it out. The passphrase is never saved.
 * The key derived from it and the decrypted values stay in this tab's memory until
 * the tab is locked, refreshed or closed. A script running on the page can still
 * read them during that time.
 *
 * Encrypted vaults from older versions are unlocked once and saved again in the
 * mode the user picks.
 */
export const KEYS_STORE_KEY = "assembly_keys_local_v4"
const LS_FALLBACK_KEY = "assembly:keys_local_v4"
export const PROTECTED_STORE_KEY = ["assembly", "keys", "protected", "v5"].join("_")
const PROTECTED_LS_FALLBACK_KEY = "assembly:keys_protected_v5"
const ENCRYPTED_STORE_KEY = ["assembly", "keys", "encrypted", "v3"].join("_")
const ENCRYPTED_LS_FALLBACK_KEY = "assembly:keys_encrypted_v3"
/**
 * In localStorage while the encrypted keys are in IndexedDB. A tab without IndexedDB
 * can't see them there, so this note tells it not to load, save or remove any. It holds
 * the salt of the vault. A new passphrase changes that, so open tabs hear about it.
 */
const VAULT_NOTE_LS_KEY = "assembly:keys_in_indexeddb"
const LEGACY_PLAINTEXT_KEY = "assembly_keys_v1"
const LEGACY_LS_KEY = "assembly:keys_v1"
const LEGACY_ENCRYPTED_KEY = "assembly_keys_encrypted_v2"
const LEGACY_BLOBS = [LEGACY_ENCRYPTED_KEY, "assembly_keys_encrypted", "assembly_master_key"]
const LEGACY_KDF_ITERATIONS = 210_000
const CURRENT_KDF_ITERATIONS = 600_000
const LEGACY_FORMAT_VERSION = 3
const PROTECTED_FORMAT_VERSION = 5
export const MIN_PASSPHRASE_LENGTH = 12
const UNICODE_FORM = "NFKC"
const VAULT_WRITE_LOCK = "assembly-key-vault-write"
const CHANGED_ELSEWHERE = "Your saved keys were changed in another tab. Nothing was changed here."
const PROTECTED_ELSEWHERE = "Passphrase protection was turned on in another tab. Unlock your keys to continue."
const LEFTOVER_COPY = "Assembly couldn't check or remove old copies of the keys in localStorage. They can be readable text. Clearing this site's data removes them, and also your saved keys and history."
const READABLE_COPY = "Some keys are still saved as readable text in this browser. The next unlock or change encrypts them, unless there are two different keys for one provider."
const OTHER_KEYS = "This browser also has keys saved as readable text. Unlocking joins them with the older ones. Removing the saved keys removes both."
const OLD_VAULT_LEFT = "An older encrypted vault is still saved in IndexedDB, next to these keys. Nothing was changed. Remove all saved keys in Settings and add the right ones again."
const UNREADABLE = "localStorage can't be read, so Assembly can't tell whether other keys are saved there. Saved keys can't be used or changed until that works."

/** Every record that can hold credentials. Switching modes leaves exactly one. */
const VAULT_STORE_KEYS = [
  KEYS_STORE_KEY,
  PROTECTED_STORE_KEY,
  ENCRYPTED_STORE_KEY,
  LEGACY_PLAINTEXT_KEY,
  ...LEGACY_BLOBS,
]
const VAULT_LS_KEYS = [
  LS_FALLBACK_KEY,
  PROTECTED_LS_FALLBACK_KEY,
  ENCRYPTED_LS_FALLBACK_KEY,
  LEGACY_LS_KEY,
]

/** The default idb-keyval database, for a write that needs its own transaction. */
const vaultStore = createStore("keyval-store", "keyval")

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

/** What an unlocked tab keeps in memory. The CryptoKey can't be exported. */
type VaultSession = {
  key: CryptoKey
  salt: string
}

type StoredVault = {
  encrypted: unknown
  readable: unknown
  /** The readable record in localStorage, next to an encrypted vault. */
  unmerged?: unknown
  /** localStorage has keys that IndexedDB still has to take over. */
  inFallback: boolean
  /** localStorage couldn't be read, so an encrypted vault there can't be ruled out. */
  unsure?: boolean
  /**
   * The keys are in localStorage, and IndexedDB has an old vault that no tab has moved yet.
   * The tab that saved these keys couldn't see it.
   */
  unmoved?: boolean
  /** A read that removes nothing found old copies next to the encrypted vault, or couldn't check. */
  leftover?: boolean
}

/** A vault record in localStorage: its name and its text. */
type FallbackCopy = readonly [name: string, text: string]

export class KeyStorageError extends Error {
  constructor(message = "Couldn't update saved keys on this device. Local browser storage is unavailable or the change could not be verified.") {
    super(message)
    this.name = "KeyStorageError"
  }
}

/** The saved keys can't be changed right now, and the message says why. */
export class KeyChangeBlockedError extends KeyStorageError {
  constructor(message: string) {
    super(message)
    this.name = "KeyChangeBlockedError"
  }
}

/** Only removing all saved keys helps. Settings shows how when it gets this error. */
export class RemoveKeysError extends KeyChangeBlockedError {
  constructor(message: string) {
    super(message)
    this.name = "RemoveKeysError"
  }
}

/** Two records have different keys for the same provider, so joining them would lose one. */
export class TwoKeysError extends RemoveKeysError {
  constructor(providers: string[]) {
    super(`There are two different keys for ${providers.join(", ")}. Assembly can't tell which one is right, so it kept both and changed nothing. Remove all saved keys in Settings and add the right ones again.`)
    this.name = "TwoKeysError"
  }
}

/** The keys are encrypted in IndexedDB, but this tab can't use that. */
export class VaultOutOfReachError extends KeyChangeBlockedError {
  constructor() {
    super("Your saved keys are encrypted in IndexedDB, and this tab can't use it. Nothing was changed. Open Assembly in a new tab, or allow IndexedDB for this site. If neither helps, clearing this site's data removes the keys and your history.")
    this.name = "VaultOutOfReachError"
  }
}

/** A change in localStorage failed, and putting the old values back failed as well. */
export class UndoFailedError extends KeyStorageError {
  constructor() {
    super("The change failed and couldn't be fully undone, so it may apply anyway. Reload the page to check. A new passphrase may already be in use, and a readable copy of your keys may be left in localStorage.")
    this.name = "UndoFailedError"
  }
}

export class VaultLockedError extends Error {
  constructor(message = "Your saved keys are locked. Unlock them to continue.") {
    super(message)
    this.name = "VaultLockedError"
  }
}

export class WeakPassphraseError extends Error {
  constructor() {
    super(`Use a passphrase with at least ${MIN_PASSPHRASE_LENGTH} characters. Nothing was changed.`)
    this.name = "WeakPassphraseError"
  }
}

function isKeysRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  return Object.entries(value as Record<string, unknown>).every(
    ([key, item]) => typeof key === "string" && typeof item === "string",
  )
}

function parseKeys(stored: unknown): Record<string, string> {
  if (!isKeysRecord(stored)) {
    throw new KeyStorageError("The saved local key data is invalid. Existing data was left untouched.")
  }
  return { ...stored }
}

function isEncryptedRecord(value: unknown, version: number): value is EncryptedRecord {
  if (typeof value !== "object" || value === null) return false
  const record = value as Partial<EncryptedRecord>
  return record.v === version
    && record.kdf === "PBKDF2-SHA-256"
    && record.iterations === CURRENT_KDF_ITERATIONS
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

function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

async function deriveKey(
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
    ["encrypt", "decrypt"],
  )
}

async function decryptRecord(
  record: EncryptedRecord | LegacyEncryptedRecord,
  key: CryptoKey,
): Promise<Record<string, string>> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(record.iv) as BufferSource },
    key,
    fromBase64(record.ciphertext) as BufferSource,
  )
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext))
  if (!isKeysRecord(parsed)) throw new Error("Invalid vault payload")
  return { ...parsed }
}

async function decryptLegacyRecord(
  record: EncryptedRecord | LegacyEncryptedRecord,
  passphrase: string,
): Promise<Record<string, string>> {
  const iterations = "iterations" in record ? record.iterations : LEGACY_KDF_ITERATIONS
  return decryptRecord(record, await deriveKey(passphrase, fromBase64(record.salt), iterations))
}

/**
 * Derives the key of a protected vault. The same passphrase can reach us in
 * different Unicode forms, for example typed and pasted, so it is normalized.
 */
async function startSession(passphrase: string, salt: Uint8Array): Promise<VaultSession> {
  return { key: await deriveKey(passphrase.normalize(UNICODE_FORM), salt), salt: toBase64(salt) }
}

/** Tells encrypted vaults apart, because every new passphrase gets a new salt. */
function vaultSalt(record: unknown): string | undefined {
  const salt = (record as Partial<EncryptedRecord> | null | undefined)?.salt
  return typeof salt === "string" ? salt : undefined
}

/** Starts a session for a new passphrase. The salt is new, so the derived key is too. */
async function createSession(passphrase: string): Promise<VaultSession> {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) throw new WeakPassphraseError()
  return startSession(passphrase, crypto.getRandomValues(new Uint8Array(16)))
}

/** Encrypts with a fresh IV and decrypts the result once before anything is stored. */
async function encryptKeys(
  keys: Record<string, string>,
  session: VaultSession,
): Promise<EncryptedRecord> {
  const plaintext = JSON.stringify(keys)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    session.key,
    new TextEncoder().encode(plaintext),
  )
  const record: EncryptedRecord = {
    v: PROTECTED_FORMAT_VERSION,
    kdf: "PBKDF2-SHA-256",
    iterations: CURRENT_KDF_ITERATIONS,
    salt: session.salt,
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
  }
  const check = await decryptRecord(record, session.key).catch(() => null)
  if (JSON.stringify(check) !== plaintext) {
    throw new KeyStorageError("The keys could not be encrypted. Nothing was changed.")
  }
  return record
}

function readFallback(key: string): unknown {
  if (typeof window === "undefined") return undefined
  const raw = window.localStorage.getItem(key)
  return raw ? JSON.parse(raw) as unknown : undefined
}

/** For records that IndexedDB doesn't depend on, so a blocked localStorage is no error. */
function peekFallback(key: string): unknown {
  try { return readFallback(key) } catch { return undefined }
}

function fallbackCopies(except?: string): FallbackCopy[] {
  return VAULT_LS_KEYS.flatMap((name): FallbackCopy[] => {
    const text = name === except ? null : window.localStorage.getItem(name)
    return text === null ? [] : [[name, text]]
  })
}

function clearFallback(except?: string): void {
  for (const [name] of fallbackCopies(except)) window.localStorage.removeItem(name)
}

/**
 * The copies in localStorage, or null if it can't be read. With `removable`, also null if
 * it has copies but removes nothing. That is tried with a record that is never there.
 */
function findCopies(removable: boolean): FallbackCopy[] | null {
  try {
    const copies = fallbackCopies()
    if (removable && copies.length > 0) window.localStorage.removeItem("assembly:keys_none")
    return copies
  } catch {
    return null
  }
}

function readVaultNote(): string | null {
  const note = peekFallback(VAULT_NOTE_LS_KEY)
  return note === undefined ? null : String(note)
}

/** Returns whether that worked. A read tries again, a change that encrypts keys fails without the note. */
function setVaultNote(note: string | null): boolean {
  try {
    if (readVaultNote() === note) return true
    if (note === null) window.localStorage.removeItem(VAULT_NOTE_LS_KEY)
    else window.localStorage.setItem(VAULT_NOTE_LS_KEY, JSON.stringify(note))
  } catch { /* The comparison sees it. */ }
  return readVaultNote() === note
}

/**
 * Puts localStorage back after a failed change and returns whether that worked.
 * One failed step doesn't stop the others. What the change added goes last, and
 * only once the old values are back, because it can be the only copy by then.
 */
function restoreFallback(before: ReadonlyArray<readonly [string, string | null]>): boolean {
  const restore = ([key, value]: readonly [string, string | null]) => {
    try {
      if (value === null) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, value)
    } catch { /* The comparison sees it. */ }
    return window.localStorage.getItem(key) === value
  }
  try {
    const old = before.filter(([, value]) => value !== null).map(restore)
    if (old.includes(false)) return false
    return !before.filter(([, value]) => value === null).map(restore).includes(false)
  } catch {
    return false
  }
}

function keysOrNone(value: unknown): Record<string, string> {
  return isKeysRecord(value) ? value : {}
}

/**
 * Joins the keys of several records. Nothing says for sure which record is newer, so two
 * different keys for one provider are an error, and every record stays as it is.
 */
function joinKeys(...records: Record<string, string>[]): Record<string, string> {
  const joined = new Map<string, string>()
  const twice = new Set<string>()
  for (const [provider, key] of records.flatMap(record => Object.entries(record))) {
    if ((joined.get(provider) ?? key) !== key) twice.add(provider)
    joined.set(provider, key)
  }
  if (twice.size > 0) throw new TwoKeysError([...twice])
  return Object.fromEntries(joined)
}

/** The readable keys in localStorage. A damaged record has none, but if it can't be read, that is an error. */
function readFallbackKeys(): Record<string, string> {
  let text: string | null
  try {
    text = window.localStorage.getItem(LS_FALLBACK_KEY)
  } catch {
    throw new KeyChangeBlockedError(UNREADABLE)
  }
  try { return keysOrNone(text && JSON.parse(text)) } catch { return {} }
}

/** Adds the keys that only localStorage has, for a change that removes that record. */
function addFallbackKeys(keys: Record<string, string>): Record<string, string> {
  return joinKeys(keys, readFallbackKeys())
}

/** Adds the readable records that were found next to the encrypted one. */
function addReadableKeys(
  keys: Record<string, string>,
  { readable, unmerged, unmoved }: StoredVault,
): Record<string, string> {
  if (unmoved) throw new RemoveKeysError(OLD_VAULT_LEFT)
  return joinKeys(keys, keysOrNone(readable), keysOrNone(unmerged))
}

function hasReadableKeys({ readable, unmerged }: StoredVault): boolean {
  return [readable, unmerged].some(record => Object.keys(keysOrNone(record)).length > 0)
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

/**
 * - `loading`: no keys are loaded. `initialize()` hasn't finished, or this tab let go of them.
 * - `passwordless`: keys are loaded and saved as readable text.
 * - `unlocked`: keys are loaded and saved encrypted.
 * - `locked`: keys are saved encrypted and this tab needs the passphrase.
 * - `legacy`: an older encrypted vault needs its passphrase and a choice of mode.
 */
export type VaultStatus = "loading" | "passwordless" | "unlocked" | "locked" | "legacy"

export interface KeyVaultInitialization {
  keys: Record<string, string>
  status: VaultStatus
  /** Set while a readable or old copy of the keys is still there, or localStorage can't be read. */
  warning?: string
}

export class KeyVault {
  private cache: Record<string, string> = {}
  private loaded = false
  private session: VaultSession | null = null
  private unloadedStatus: "loading" | "locked" | "legacy" = "loading"
  private lockedSalt: string | undefined
  /** Old copies that had to stay in localStorage. Empty if it couldn't be read. */
  private oldCopies: FallbackCopy[] | null = null
  /** Whether the last `initialize()` was read-only. Then `whileSaved()` removes no old copies either. */
  private readOnly = false
  private lifecycleGeneration = 0
  private unlockGeneration = 0
  private writeChain: Promise<void> = Promise.resolve()
  private primaryStoreAvailable = typeof indexedDB !== "undefined"

  private load(keys: Record<string, string>, session: VaultSession | null): void {
    this.cache = { ...keys }
    this.session = session
    this.loaded = true
    this.lockedSalt = undefined
  }

  private unload(status: "loading" | "locked" | "legacy", salt?: string): void {
    this.cache = {}
    this.session = null
    this.loaded = false
    this.unloadedStatus = status
    this.lockedSalt = salt
  }

  /**
   * Loads what was just saved. If the user locked this tab in the meantime, it stays
   * closed, but it no longer waits for the vault from before the change.
   */
  private loadSaved(keys: Record<string, string>, session: VaultSession | null, assertCurrent: () => void): void {
    try {
      assertCurrent()
    } catch (error) {
      this.unload(session ? "locked" : "loading", session?.salt)
      throw error
    }
    this.load(keys, session)
  }

  /**
   * Removes these copies from localStorage and remembers the ones that had to stay, to try
   * again later. By then, a tab without IndexedDB can have saved newer keys under the same
   * name, so a copy is only removed while its text is still the same.
   */
  private removeCopies(copies: FallbackCopy[]): boolean {
    const left = copies.filter(([name, text]) => {
      try {
        if (window.localStorage.getItem(name) === text) window.localStorage.removeItem(name)
        return false
      } catch {
        return true
      }
    })
    this.oldCopies = left.length > 0 ? left : null
    return left.length === 0
  }

  /** Removes every vault record from localStorage except one. */
  private clearOldCopies(except: string): boolean {
    try {
      return this.removeCopies(fallbackCopies(except))
    } catch {
      this.oldCopies ??= []
      return false
    }
  }

  /** Set while an old copy of the keys is left in localStorage. */
  getWarning(): string | undefined {
    return this.oldCopies ? LEFTOVER_COPY : undefined
  }

  private isInReach(): boolean {
    return this.primaryStoreAvailable || readVaultNote() === null
  }

  /** A tab that can't see the vault lets go of its keys too, because they may be old. */
  private assertInReach(): void {
    if (this.isInReach()) return
    this.unload("loading")
    throw new VaultOutOfReachError()
  }

  /**
   * Reads the encrypted and the readable record. The localStorage fallback counts
   * when IndexedDB has neither. It also counts next to one of them: an encrypted
   * vault from a time without IndexedDB must not be hidden by a readable record, and
   * readable keys next to an encrypted vault stay until the next unlock has encrypted
   * them. An older version can leave both behind.
   */
  private async readVault({ readOnly = false } = {}): Promise<StoredVault> {
    this.assertInReach()
    try {
      if (this.primaryStoreAvailable) {
        const primary = await get<unknown>(PROTECTED_STORE_KEY)
        const readable = await get<unknown>(KEYS_STORE_KEY)
        setVaultNote(primary === undefined ? null : vaultSalt(primary) ?? "unknown")
        let encrypted = primary
        let unsure = false
        if (primary === undefined && readable !== undefined) {
          try { encrypted = readFallback(PROTECTED_LS_FALLBACK_KEY) } catch { unsure = true }
        }
        if (encrypted !== undefined) {
          if (primary !== undefined && !readOnly) this.clearOldCopies(LS_FALLBACK_KEY)
          const unmerged = peekFallback(LS_FALLBACK_KEY)
          const leftover = primary !== undefined && readOnly
            && (findCopies(false)?.some(([name]) => name !== LS_FALLBACK_KEY) ?? true)
          return { encrypted, readable, unmerged, inFallback: primary === undefined || unmerged !== undefined, leftover }
        }
        if (readable !== undefined) {
          // Only copies that this tab left behind in this mode are old. Others can be
          // keys that a tab without IndexedDB has saved since.
          if (this.getStatus() !== "passwordless") this.oldCopies = null
          else if (this.oldCopies && !unsure && !readOnly) this.removeCopies(this.oldCopies)
          return { encrypted, readable, inFallback: false, unsure }
        }
      }
      return {
        encrypted: readFallback(PROTECTED_LS_FALLBACK_KEY),
        readable: readFallback(LS_FALLBACK_KEY),
        inFallback: this.primaryStoreAvailable,
        unmoved: this.primaryStoreAvailable
          && (isEncryptedRecord(await get<unknown>(ENCRYPTED_STORE_KEY), LEGACY_FORMAT_VERSION)
            || await this.readLegacyEncrypted() !== undefined),
      }
    } catch {
      throw new KeyStorageError("Your saved keys couldn't be read. Local browser storage is unavailable or damaged.")
    }
  }

  private async writeStoredKeys(keys: Record<string, string>): Promise<void> {
    let moved: FallbackCopy[] = []
    try {
      if (this.primaryStoreAvailable) {
        // If only localStorage had keys, `keys` starts from them. Its copy is old after this,
        // and it must not bring back a key that was removed or replaced here.
        if (await get<unknown>(KEYS_STORE_KEY) === undefined) {
          moved = fallbackCopies().filter(([name]) => name === LS_FALLBACK_KEY)
        }
        await set(KEYS_STORE_KEY, keys)
      } else {
        if (typeof window === "undefined") throw new Error("No browser storage")
        window.localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(keys))
      }
    } catch {
      throw new KeyStorageError()
    }

    const { readable } = await this.readVault()
    if (!isKeysRecord(readable) || JSON.stringify(readable) !== JSON.stringify(keys)) {
      throw new KeyStorageError(
        "Local storage did not retain the saved keys. The previous data was left untouched.",
      )
    }
    if (moved.length > 0) this.removeCopies([...(this.oldCopies ?? []), ...moved])
  }

  /**
   * Takes a provider out of the readable record in localStorage, if IndexedDB has its own.
   * A tab without IndexedDB can have saved a key for it there, and turning protection on
   * would take that key over.
   */
  private async dropFromFallback(provider: string): Promise<void> {
    if (this.session || !this.primaryStoreAvailable) return
    if (await get<unknown>(KEYS_STORE_KEY) === undefined) return
    const { [provider]: key, ...others } = readFallbackKeys()
    if (key === undefined) return
    if (Object.keys(others).length > 0) window.localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(others))
    else window.localStorage.removeItem(LS_FALLBACK_KEY)
  }

  /**
   * Saves `record` and removes every other vault record. In IndexedDB this is one
   * transaction that reads the new record back before it deletes the others, so a
   * failure or a crash leaves the old state or the new one, never a mix. Copies in
   * localStorage stay until it is done.
   */
  private async replaceVault(
    storeKey: string,
    fallbackKey: string,
    record: object,
    failure: string,
  ): Promise<void> {
    const serialized = JSON.stringify(record)
    try {
      if (this.primaryStoreAvailable) {
        const { inFallback } = await this.readVault()
        // The next unlock would read an old copy again and undo the change.
        const copies = findCopies(!inFallback)
        if (!copies) throw new KeyStorageError(`${failure} ${LEFTOVER_COPY}`)
        const oldNote = readVaultNote()
        const note = storeKey === PROTECTED_STORE_KEY ? vaultSalt(record) ?? "unknown" : null
        // The note comes first. After a crash, a copy that is still in localStorage
        // must not count for a tab without IndexedDB.
        if (note !== null && !setVaultNote(note)) throw new KeyStorageError(failure)
        await vaultStore("readwrite", store => {
          // An exception inside these handlers aborts the transaction as well.
          store.put(record, storeKey).onsuccess = () => {
            const saved = store.get(storeKey)
            saved.onsuccess = () => {
              if (JSON.stringify(saved.result) !== serialized) {
                store.transaction.abort()
                return
              }
              for (const key of VAULT_STORE_KEYS) {
                if (key !== storeKey) store.delete(key)
              }
            }
          }
          return promisifyRequest(store.transaction)
        }).catch(error => {
          setVaultNote(oldNote)
          throw error
        })
        setVaultNote(note)
        // The change counts even if a copy has to stay. `initialize()` warns about it.
        this.removeCopies(copies)
        return
      }
      // Read first: blocked storage fails here, before anything has changed.
      const before = VAULT_LS_KEYS.map(key => [key, window.localStorage.getItem(key)] as const)
      try {
        window.localStorage.setItem(fallbackKey, serialized)
        if (window.localStorage.getItem(fallbackKey) !== serialized) throw new Error("Not saved")
        clearFallback(fallbackKey)
      } catch (error) {
        // localStorage has no transactions, so put the old values back.
        if (!restoreFallback(before)) throw new UndoFailedError()
        throw error
      }
    } catch (error) {
      if (error instanceof KeyStorageError) throw error
      throw new KeyStorageError(failure)
    }
  }

  private async writeProtected(
    keys: Record<string, string>,
    session: VaultSession,
    failure = "The encrypted keys couldn't be saved. Nothing was changed, and nothing was saved as readable text.",
  ): Promise<void> {
    const record = await encryptKeys(keys, session)
    await this.replaceVault(PROTECTED_STORE_KEY, PROTECTED_LS_FALLBACK_KEY, record, failure)
  }

  private async readEncryptedV3(): Promise<unknown> {
    try {
      if (this.primaryStoreAvailable) {
        const stored = await get<unknown>(ENCRYPTED_STORE_KEY)
        if (stored !== undefined) return stored
      }
      return readFallback(ENCRYPTED_LS_FALLBACK_KEY)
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

  private async hasOldVault(): Promise<boolean> {
    return (await this.readEncryptedV3()) !== undefined || (await this.readLegacyEncrypted()) !== undefined
  }

  private async readLegacyPlaintext(): Promise<unknown> {
    try {
      const stored = this.primaryStoreAvailable ? await get<unknown>(LEGACY_PLAINTEXT_KEY) : undefined
      return stored === undefined ? readFallback(LEGACY_LS_KEY) : stored
    } catch {
      throw new KeyStorageError()
    }
  }

  private async clearLegacyEncryptedBlobs(): Promise<void> {
    if (this.primaryStoreAvailable) {
      for (const key of [ENCRYPTED_STORE_KEY, ...LEGACY_BLOBS]) {
        try {
          await del(key)
        } catch {
          throw new KeyStorageError(`Couldn't remove legacy credential record ${key}. Some saved credentials may remain on this device.`)
        }
      }
    }
    try {
      if (typeof window !== "undefined") {
        window.localStorage.removeItem(ENCRYPTED_LS_FALLBACK_KEY)
        window.localStorage.removeItem("assembly_remember_keys")
      }
    } catch {
      throw new KeyStorageError("Couldn't remove legacy encrypted browser storage. Some saved credentials may remain on this device.")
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

  /** Decrypts the vault with the key this tab holds. It no longer fits if another tab changed it. */
  private async decryptVault(vault: StoredVault, session: VaultSession): Promise<Record<string, string>> {
    const { encrypted } = vault
    const keys = isEncryptedRecord(encrypted, PROTECTED_FORMAT_VERSION)
      ? await decryptRecord(encrypted, session.key).catch(() => null)
      : null
    if (!keys) {
      this.unload(encrypted === undefined ? "loading" : "locked", vaultSalt(encrypted))
      throw new VaultLockedError(CHANGED_ELSEWHERE)
    }
    return addReadableKeys(keys, vault)
  }

  /** Decrypts the vault with a passphrase. */
  private async openVault(
    passphrase: string,
  ): Promise<{ keys: Record<string, string>; session: VaultSession; vault: StoredVault }> {
    const vault = await this.readVault()
    const { encrypted } = vault
    if (vault.unsure) throw new KeyChangeBlockedError(UNREADABLE)
    if (encrypted === undefined) {
      this.unload("loading")
      throw new VaultLockedError(CHANGED_ELSEWHERE)
    }
    if (!isEncryptedRecord(encrypted, PROTECTED_FORMAT_VERSION)) {
      throw new KeyStorageError("The encrypted keys are damaged or were saved by a newer version of Assembly. Nothing was changed.")
    }
    let session: VaultSession
    let keys: Record<string, string>
    try {
      session = await startSession(passphrase, fromBase64(encrypted.salt))
      keys = await decryptRecord(encrypted, session.key)
    } catch {
      throw new Error("Incorrect passphrase or damaged vault. No saved data was changed.")
    }
    return { keys: addReadableKeys(keys, vault), session, vault }
  }

  /**
   * Without IndexedDB, this tab can't see readable keys that another tab moved there.
   * It only notices that the ones it loaded are gone from localStorage.
   */
  private assertKeysStillHere(readable: unknown): void {
    if (this.primaryStoreAvailable || readable !== undefined || Object.keys(this.cache).length === 0) return
    this.unload("loading")
    throw new VaultLockedError(CHANGED_ELSEWHERE)
  }

  /**
   * Moves what only localStorage has into the encrypted vault in IndexedDB, before a change.
   * If the copy there can't be removed, the change stops: the next unlock would read the
   * copy again and undo it.
   */
  private async takeOverFallback(keys: Record<string, string>, session: VaultSession): Promise<void> {
    await this.writeProtected(keys, session)
    if (this.oldCopies) throw new KeyChangeBlockedError(`${LEFTOVER_COPY} Saved keys can't be changed until the old copies are gone.`)
  }

  /** The latest saved keys, if the vault is still in the mode this tab loaded. */
  private async readLatestKeys(): Promise<Record<string, string>> {
    const { session } = this
    const vault = await this.readVault()
    const { encrypted, readable } = vault
    if (vault.unsure) throw new KeyChangeBlockedError(UNREADABLE)
    if (session) {
      const keys = await this.decryptVault(vault, session)
      if (vault.inFallback) await this.takeOverFallback(keys, session)
      return keys
    }
    if (encrypted !== undefined) {
      this.unload("locked", vaultSalt(encrypted))
      throw new VaultLockedError(PROTECTED_ELSEWHERE)
    }
    this.assertKeysStillHere(readable)
    return readable === undefined ? {} : parseKeys(readable)
  }

  private async writeLatestKeys(keys: Record<string, string>): Promise<void> {
    if (this.session) await this.writeProtected(keys, this.session)
    else await this.writeStoredKeys(keys)
  }

  /**
   * Loads decrypted keys into this tab. A readable record next to them is encrypted
   * first, and a vault in localStorage moves to IndexedDB if that is available.
   */
  private async loadProtected(
    keys: Record<string, string>,
    session: VaultSession,
    vault: StoredVault,
    assertCurrent: () => void,
    move = true,
  ): Promise<Record<string, string>> {
    assertCurrent()
    if (move && (vault.readable !== undefined || vault.inFallback)) {
      try {
        await this.writeProtected(
          keys,
          session,
          "Some keys are saved as readable text and couldn't be encrypted. They are still readable in this browser. Try again.",
        )
      } catch (error) {
        // Without readable keys this is only the move, and that can wait.
        if (hasReadableKeys(vault)) throw error
      }
      assertCurrent()
    }
    this.load(keys, session)
    return { ...keys }
  }

  /**
   * Reads the saved keys into this tab. It can be called again at any time: an
   * unlocked vault stays unlocked, and changes from other tabs are picked up.
   *
   * With `move` off, it doesn't encrypt readable keys or move a vault to IndexedDB. That is
   * for a read that another tab's change started: if both tabs tried to move a vault that
   * IndexedDB refuses, each attempt would start the next one in the other tab.
   *
   * With `readOnly` on, no saved key is moved, rewritten or removed. Keys from an older
   * version stay where they are and count as `legacy`, readable or not. The desktop app
   * uses this until it has the OS keyring (issue #93).
   */
  async initialize({ move: mayMove = true, readOnly = false } = {}): Promise<KeyVaultInitialization> {
    const move = mayMove && !readOnly
    this.readOnly = readOnly
    const generation = this.unlockGeneration
    const assertCurrent = () => this.assertUnlockGeneration(generation)

    return withVaultWriteLock(async () => {
      const vault = await this.readVault({ readOnly })
      const { encrypted, readable } = vault
      assertCurrent()
      if (encrypted !== undefined) {
        const leftoverWarning = () => vault.leftover ? LEFTOVER_COPY : this.getWarning()
        const session = this.session
        if (session) {
          try {
            const latest = await this.decryptVault(vault, session)
            const keys = await this.loadProtected(latest, session, vault, assertCurrent, move)
            const warning = !move && hasReadableKeys(vault) ? READABLE_COPY : leftoverWarning()
            return { keys, status: "unlocked", warning }
          } catch (error) {
            if (!(error instanceof VaultLockedError)) throw error
          }
        }
        this.unload("locked", vaultSalt(encrypted))
        const warning = hasReadableKeys(vault) ? READABLE_COPY : leftoverWarning()
        return { keys: {}, status: "locked", warning }
      }
      // This tab knows about an encrypted vault, but it can't be read now.
      if (vault.unsure && ["unlocked", "locked"].includes(this.getStatus())) throw new KeyChangeBlockedError(UNREADABLE)
      // An old vault that waits in IndexedDB comes first. Moving it joins these keys with its own.
      if (readable !== undefined && !vault.unmoved) {
        const stored = parseKeys(readable)
        this.load(stored, null)
        return { keys: stored, status: "passwordless", warning: vault.unsure ? UNREADABLE : this.getWarning() }
      }

      const hasOldVault = await this.hasOldVault()
      assertCurrent()
      if (hasOldVault) {
        this.unload("legacy")
        return { keys: {}, status: "legacy", warning: hasReadableKeys(vault) ? OTHER_KEYS : undefined }
      }

      const legacyPlaintext = await this.readLegacyPlaintext()
      assertCurrent()
      if (legacyPlaintext !== undefined && readOnly) {
        this.unload("legacy")
        return { keys: {}, status: "legacy" }
      }
      if (legacyPlaintext !== undefined) {
        if (!isKeysRecord(legacyPlaintext)) {
          throw new KeyStorageError("The saved legacy key data is invalid. Existing data was left untouched.")
        }
        const keys = { ...legacyPlaintext }
        await this.replaceVault(
          KEYS_STORE_KEY,
          LS_FALLBACK_KEY,
          keys,
          "The keys saved by an older version couldn't be moved. They weren't changed.",
        )
        this.loadSaved(keys, null, assertCurrent)
        return { keys, status: "passwordless", warning: this.getWarning() }
      }

      this.load({}, null)
      return { keys: {}, status: "passwordless" }
    })
  }

  isUnlocked(): boolean {
    return this.loaded
  }

  getStatus(): VaultStatus {
    if (!this.loaded) return this.unloadedStatus
    return this.session ? "unlocked" : "passwordless"
  }

  /**
   * Names the locked vault this tab last read. A page keeps it with its unlock
   * prompt, because another tab can replace the vault while the prompt is open.
   */
  getLockedVault(): string | undefined {
    return this.getStatus() === "legacy" ? "legacy" : this.lockedSalt
  }

  /** Unlocks a protected vault in this tab only. */
  async unlock(passphrase: string): Promise<Record<string, string>> {
    const generation = this.unlockGeneration
    const assertCurrent = () => this.assertUnlockGeneration(generation)

    return withVaultWriteLock(async () => {
      const { keys, session, vault } = await this.openVault(passphrase)
      return this.loadProtected(keys, session, vault, assertCurrent)
    })
  }

  /**
   * Runs a change of mode or passphrase after any pending key updates. Only
   * `lock()` and `clearAll()` cancel it.
   */
  private async changeProtection(
    work: (assertCurrent: () => void) => Promise<void>,
  ): Promise<void> {
    const generation = this.unlockGeneration
    const assertCurrent = () => this.assertUnlockGeneration(generation)
    await this.ensureLoaded()
    await this.enqueue(() => withVaultWriteLock(() => work(assertCurrent)))
  }

  /**
   * Encrypts the saved keys with a new passphrase and removes the readable copies. That
   * includes keys that only localStorage has, from a tab without IndexedDB.
   */
  async enableProtection(passphrase: string): Promise<void> {
    await this.changeProtection(async assertCurrent => {
      if (this.session) throw new Error("Passphrase protection is already on.")
      const keys = addFallbackKeys(await this.readLatestKeys())
      const session = await createSession(passphrase)
      assertCurrent()
      await this.writeProtected(
        keys,
        session,
        "Passphrase protection couldn't be turned on. Your keys are still saved as readable text.",
      )
      this.loadSaved(keys, session, assertCurrent)
    })
  }

  async changePassphrase(current: string, next: string): Promise<void> {
    await this.changeProtection(async assertCurrent => {
      const { keys, session: currentSession, vault } = await this.openVault(current)
      const session = await createSession(next)
      assertCurrent()
      if (vault.inFallback) {
        await this.takeOverFallback(keys, currentSession)
        assertCurrent()
      }
      await this.writeProtected(
        keys,
        session,
        "The passphrase couldn't be changed. Your current passphrase still works.",
      )
      this.loadSaved(keys, session, assertCurrent)
    })
  }

  /** Saves the keys as readable text again. */
  async disableProtection(passphrase: string): Promise<void> {
    const failure = "Passphrase protection couldn't be turned off. Your keys are still encrypted."
    await this.changeProtection(async assertCurrent => {
      const { keys, session, vault } = await this.openVault(passphrase)
      assertCurrent()
      if (vault.inFallback) {
        await this.takeOverFallback(keys, session)
        assertCurrent()
      }
      await this.replaceVault(KEYS_STORE_KEY, LS_FALLBACK_KEY, keys, failure)
      this.loadSaved(keys, null, assertCurrent)
    })
  }

  /**
   * One-time step for vaults encrypted by an older version. Afterwards the keys
   * are encrypted with `protectWith`, or readable text when it is null.
   */
  async migrateLegacy(
    passphrase: string,
    protectWith: string | null,
  ): Promise<Record<string, string>> {
    const generation = this.unlockGeneration
    const assertCurrent = () => this.assertUnlockGeneration(generation)

    return withVaultWriteLock(async () => {
      if (!passphrase || passphrase.length < 8) {
        throw new Error("The existing vault passphrase must contain at least 8 characters.")
      }

      const { encrypted: alreadyMoved, readable, inFallback } = await this.readVault()
      assertCurrent()
      if (alreadyMoved !== undefined) {
        this.unload("locked", vaultSalt(alreadyMoved))
        throw new VaultLockedError("Another tab already moved these keys. Unlock them with their passphrase.")
      }

      const encrypted = await this.readEncryptedV3()
      assertCurrent()
      let keys: Record<string, string>
      if (isEncryptedRecord(encrypted, LEGACY_FORMAT_VERSION)) {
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
          if (readable === undefined) throw new Error("No passphrase-protected legacy vault was found.")
          this.unload("loading")
          throw new VaultLockedError(CHANGED_ELSEWHERE)
        }
        try {
          keys = await decryptLegacyRecord(legacy, passphrase)
        } catch {
          assertCurrent()
          throw new Error("Incorrect legacy passphrase or damaged vault. Nothing was deleted.")
        }
      }
      assertCurrent()
      // Another tab may have moved the old vault already. Then the keys it saved replace the
      // old ones. A record in localStorage is from a tab without IndexedDB, which couldn't
      // see the old vault.
      if (readable !== undefined) {
        const saved = parseKeys(readable)
        keys = inFallback ? joinKeys(keys, saved) : addFallbackKeys(saved)
      }

      if (protectWith !== null) {
        const session = await createSession(protectWith)
        assertCurrent()
        await this.writeProtected(
          keys,
          session,
          "Your keys couldn't be saved with a passphrase. The old vault wasn't changed.",
        )
        this.loadSaved(keys, session, assertCurrent)
        return { ...keys }
      }

      await this.replaceVault(
        KEYS_STORE_KEY,
        LS_FALLBACK_KEY,
        keys,
        "Your keys couldn't be saved without a passphrase. The old vault wasn't changed.",
      )
      this.loadSaved(keys, null, assertCurrent)
      return { ...keys }
    })
  }

  /** This runs outside the lock, so a note may be gone again soon. Only a read lets go of the keys. */
  private async ensureLoaded(): Promise<void> {
    if (!this.isInReach()) throw new VaultOutOfReachError()
    if (!this.loaded) throw new VaultLockedError()
  }

  async setKey(provider: string, key: string): Promise<void> {
    const id = (provider || "").trim()
    const secret = (key || "").trim()
    if (!id) throw new Error("Unknown provider. Nothing was saved.")
    if (!secret) throw new Error("Empty key. Nothing was saved.")
    const generation = this.lifecycleGeneration
    const wasProtected = this.session !== null
    await this.ensureLoaded()

    await this.enqueue(() => withVaultWriteLock(async () => {
      this.assertLifecycleGeneration(generation)
      // This tab may have learned in the meantime that protection was turned off.
      if (wasProtected && !this.session) {
        throw new VaultLockedError("Passphrase protection was turned off in the meantime. The key wasn't saved. Try again.")
      }
      const latest = await this.readLatestKeys()
      this.assertLifecycleGeneration(generation)
      const next = { ...latest, [id]: secret }
      await this.writeLatestKeys(next)
      // An old copy that has to stay for now is removed as a whole later. If this fails,
      // turning protection on finds two different keys and stops.
      if (!this.oldCopies) await this.dropFromFallback(id).catch(() => undefined)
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
      await this.dropFromFallback(id).catch(() => { throw new KeyStorageError() })
      this.assertLifecycleGeneration(generation)
      if (!(id in latest)) {
        this.cache = latest
        return
      }
      const next = { ...latest }
      delete next[id]
      await this.writeLatestKeys(next)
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

  /**
   * Reads storage to see whether each of these keys is still saved, because another tab may
   * have replaced or removed one. If so, `action` runs before any tab can change that. What
   * this tab has loaded stays as it is. Returns false if one of them isn't saved, if this tab
   * is locked, or if another tab changed the mode or the passphrase. Throws if storage can't
   * be read, or if there are two different keys for one provider next to an encrypted vault.
   */
  async whileSaved(keys: Record<string, string>, action: () => void | Promise<void>): Promise<boolean> {
    return withVaultWriteLock(async () => {
      if (!this.loaded || !this.isInReach()) return false
      const saved = await this.lookUpKeys()
      // The user can lock this tab during the look-up.
      if (!this.loaded || !saved) return false
      if (Object.entries(keys).some(([provider, key]) => saved[provider] !== key)) return false
      await action()
      return true
    })
  }

  /** The saved keys, or null if they aren't in the mode or don't fit the passphrase this tab has loaded. */
  private async lookUpKeys(): Promise<Record<string, string> | null> {
    const session = this.session
    const vault = await this.readVault({ readOnly: this.readOnly })
    const { encrypted, readable } = vault
    // The keys still load then, but localStorage may have an encrypted vault or another key.
    if (vault.unsure || !findCopies(false)) throw new KeyChangeBlockedError(UNREADABLE)
    if (!session) {
      if (encrypted !== undefined) return null
      return readable === undefined ? {} : parseKeys(readable)
    }
    if (!isEncryptedRecord(encrypted, PROTECTED_FORMAT_VERSION)) return null
    const keys = await decryptRecord(encrypted, session.key).catch(() => null)
    return keys && addReadableKeys(keys, vault)
  }

  /** Drops the keys and the derived key from this tab. Other tabs aren't affected. */
  async lock(): Promise<void> {
    this.lifecycleGeneration += 1
    this.unlockGeneration += 1
    if (this.loaded) this.unload(this.session ? "locked" : "loading", this.session?.salt)
  }

  /**
   * Removes every saved key. An unlocked vault stays protected, so the next key
   * isn't saved as readable text. A locked one can be removed without its
   * passphrase, unless another tab replaced or removed it since this tab last read it.
   */
  async clearAll(): Promise<void> {
    this.lifecycleGeneration += 1
    const generation = ++this.unlockGeneration
    const { loaded, session, unloadedStatus, lockedSalt } = this
    await this.enqueue(() => withVaultWriteLock(async () => {
      this.assertInReach()
      if (session) {
        const { encrypted, unsure } = await this.readVault()
        if (unsure) throw new KeyChangeBlockedError(UNREADABLE)
        await this.decryptVault({ encrypted, readable: undefined, inFallback: false }, session)
        // Readable keys in localStorage go first, or the next unlock brings them back.
        if (this.primaryStoreAvailable && !this.clearOldCopies(PROTECTED_LS_FALLBACK_KEY)) throw new KeyStorageError()
        await this.writeProtected({}, session, "The saved keys couldn't be cleared. Some of them may still be saved.")
        if (generation === this.unlockGeneration) this.load({}, session)
        // The vault was only in localStorage until now, and the old keys are still there.
        if (this.oldCopies) throw new KeyStorageError(LEFTOVER_COPY)
        return
      }
      // A record that can't be read must not stop its own removal. A tab that
      // showed the keys or an unlock prompt has to know first that another tab
      // didn't put something else there.
      const prompted = !loaded && unloadedStatus !== "loading"
      const { encrypted, readable, unsure, unmoved } = await this.readVault().catch((error): StoredVault => {
        if (loaded || prompted) throw error
        return { encrypted: undefined, readable: undefined, inFallback: false }
      })
      if (prompted && unsure) throw new KeyChangeBlockedError(UNREADABLE)
      if (loaded && encrypted !== undefined) {
        this.unload("locked", vaultSalt(encrypted))
        throw new VaultLockedError(PROTECTED_ELSEWHERE)
      }
      if (loaded) this.assertKeysStillHere(readable)
      if (prompted) {
        const replaced = unloadedStatus === "legacy"
          ? encrypted !== undefined || (readable !== undefined && !unmoved) || !(await this.hasOldVault() || await this.readLegacyPlaintext() !== undefined)
          : encrypted === undefined || vaultSalt(encrypted) !== lockedSalt
        if (replaced) throw new VaultLockedError(CHANGED_ELSEWHERE)
      }
      try {
        // localStorage goes first and IndexedDB in one transaction, so a failure
        // can't leave an older copy that comes back.
        clearFallback()
        window.localStorage.removeItem("assembly_remember_keys")
        if (this.primaryStoreAvailable) {
          await vaultStore("readwrite", store => {
            for (const key of VAULT_STORE_KEYS) store.delete(key)
            return promisifyRequest(store.transaction)
          })
          setVaultNote(null)
        }
      } catch {
        throw new KeyStorageError()
      }
      this.load({}, null)
    }))
  }
}

export const globalVault = new KeyVault()

/**
 * Calls `onChange` when another tab changes a key record in localStorage or the note about
 * encrypted keys in IndexedDB. Returns a function that stops it.
 */
export function watchSavedKeys(onChange: () => void): () => void {
  const onStorage = ({ key }: StorageEvent) => {
    if (key === null || key === VAULT_NOTE_LS_KEY || VAULT_LS_KEYS.includes(key)) onChange()
  }
  window.addEventListener("storage", onStorage)
  return () => window.removeEventListener("storage", onStorage)
}
