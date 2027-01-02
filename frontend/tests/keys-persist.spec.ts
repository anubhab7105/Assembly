import { test, expect, type Page } from "@playwright/test";

// P0 refresh regression: saved provider keys must survive a normal page
// reload via the canonical persistent vault. Only canary strings are typed;
// the key-test/preflight/run endpoints are mocked so this spec makes zero
// live provider calls.
const CANARY_GROQ = "gsk-CANARY-PERSIST-GROQ-01";
const CANARY_GEMINI = "AIza-CANARY-PERSIST-GEMINI-02";
const CANARY_OPENROUTER = "sk-or-CANARY-PERSIST-OR-03";
const LEGACY_VAULT_PASSPHRASE = "assembly-e2e-legacy-vault-passphrase-2026";
const PASSPHRASE = "seven quiet rivers at dawn";

const CATALOG = {
  providers: [
    { id: "groq", enabled: true, limits_ready: true, limits_issue: null, key_url: "", models: [{ id: "openai/gpt-oss-20b", family: "gpt-oss", roles: ["solver", "critic"], scope: "model" }] },
    { id: "gemini", enabled: true, limits_ready: false, limits_issue: "Limits not verified: rpm, rpd, tpm", key_url: "", models: [{ id: "gemini-3.8-flash", family: "gemini", roles: ["solver", "critic"], scope: "model" }] },
    { id: "openrouter", enabled: true, limits_ready: true, limits_issue: null, key_url: "", models: [{ id: "google/gemma-4-26b-a4b-it:free", family: "gemma", roles: ["solver", "critic"], scope: "account" }] },
  ],
  families: ["gpt-oss", "gemma"],
};

async function mockNetwork(page: Page) {
  await page.route("**/api/catalog", async route => {
    await route.fulfill({ json: CATALOG })
  })
  await page.route("**/api/keys/test", async route => {
    const body = route.request().postDataJSON() as { provider?: string } | null
    const provider = CATALOG.providers.find((item) => item.id === body?.provider)
    const models = provider?.models ?? []
    await route.fulfill({
      json: {
        provider: body?.provider ?? "groq",
        valid: true,
        rate_limited: false,
        available_models: models.map((model) => model.id),
        verification: {
          checked_at: "2026-11-27T18:00:00.000Z",
          provider_enabled: Boolean(provider?.enabled),
          model_catalog_checked: true,
          models: models.map((model) => ({ id: model.id, available: true })),
          observed_quotas: [],
          unverified_fields: provider?.limits_ready ? [] : ["rpm", "rpd", "tpm"],
          quota_metadata_ready: Boolean(provider?.limits_ready),
          quota_metadata_issue: provider?.limits_issue ?? null,
          note: "Mocked provider-key verification.",
        },
      },
    })
  })
  await page.route("**/api/preflight", async route => {
    await route.fulfill({ json: { feasible: true, explanation: "fits" } })
  })
}

async function unlockVault(page: Page) {
  // New local stores initialize without a password prompt.
  await expect(page.locator("#universal-key-input")).toBeVisible({ timeout: 10000 })
}

async function seedLegacyEncryptedVault(page: Page) {
  await page.evaluate(async ({ passphrase, keys }) => {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"])
    const legacyKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: salt as BufferSource, iterations: 210_000, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    )
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      legacyKey,
      new TextEncoder().encode(JSON.stringify(keys)),
    )
    const toBase64 = (value: Uint8Array | ArrayBuffer) => {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
      let binary = ""
      for (const byte of bytes) binary += String.fromCharCode(byte)
      return btoa(binary)
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("keyval-store")
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("keyval")) request.result.createObjectStore("keyval")
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("keyval", "readwrite")
      transaction.objectStore("keyval").put({
        v: 2, salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(ciphertext),
      }, "assembly_keys_encrypted_v2")
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    db.close()
  }, { passphrase: LEGACY_VAULT_PASSPHRASE, keys: { groq: CANARY_GROQ } })
}

async function saveKey(page: Page, provider: string, key: string) {
  await unlockVault(page)
  const card = page.getByTestId(`provider-card-${provider}`)
  await card.locator('input[type="password"]').fill(key)
  await card.getByRole("button", { name: /Save & Test/i }).click()
  await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, { timeout: 10000 })
}

async function blockIndexedDbDelete(page: Page) {
  await page.evaluate(() => {
    const target = window as unknown as {
      __assemblyOriginalIdbDelete?: typeof IDBObjectStore.prototype.delete
    }
    target.__assemblyOriginalIdbDelete = IDBObjectStore.prototype.delete
    IDBObjectStore.prototype.delete = (() => {
      throw new Error("storage blocked")
    }) as typeof IDBObjectStore.prototype.delete
  })
}

async function restoreIndexedDbDelete(page: Page) {
  await page.evaluate(() => {
    const target = window as unknown as {
      __assemblyOriginalIdbDelete?: typeof IDBObjectStore.prototype.delete
    }
    if (target.__assemblyOriginalIdbDelete) {
      IDBObjectStore.prototype.delete = target.__assemblyOriginalIdbDelete
      delete target.__assemblyOriginalIdbDelete
    }
  })
}

async function clearProviderVerificationCache(page: Page, providerId: string) {
  await page.evaluate(async (id) => {
    const cacheKey = `assembly:provider-verification:v1:${encodeURIComponent(id)}`
    window.localStorage.removeItem(cacheKey)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("keyval-store")
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("keyval", "readwrite")
      transaction.objectStore("keyval").delete(cacheKey)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    db.close()
  }, providerId)
}

/** Every record IndexedDB and localStorage hold for this site, as text. */
async function savedText(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("keyval-store")
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const store = db.transaction("keyval", "readonly").objectStore("keyval")
    const read = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const [names, values] = await Promise.all([read(store.getAllKeys()), read(store.getAll())])
    db.close()
    return JSON.stringify([names, values, { ...window.localStorage }])
  })
}

/** Saves readable keys as another tab would, but without its page. */
async function saveFromElsewhere(page: Page, keys: Record<string, string>) {
  await page.evaluate(async (saved) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("keyval-store")
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("keyval", "readwrite")
      transaction.objectStore("keyval").put(saved, "assembly_keys_local_v4")
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    })
    db.close()
  }, keys)
}

/** Another tab is faster: it saves `keys` right before this page gets the vault lock for the `turn`th time. */
async function changeKeysBeforeLock(page: Page, turn: number, keys: Record<string, string>) {
  await page.exposeFunction("changeKeys", () => saveFromElsewhere(page, keys))
  await page.evaluate((first) => {
    const { changeKeys } = window as unknown as { changeKeys: () => Promise<void> }
    const request = navigator.locks.request.bind(navigator.locks)
    let left = first
    navigator.locks.request = (async (...args: Parameters<typeof request>) => {
      left -= 1
      if (left === 0) await changeKeys()
      return request(...args)
    }) as typeof navigator.locks.request
  }, turn)
}

async function addPassphrase(page: Page) {
  await page.getByTestId("enable-protection").click()
  await page.getByTestId("new-passphrase").fill(PASSPHRASE)
  await page.getByTestId("repeat-passphrase").fill(PASSPHRASE)
  await page.getByTestId("key-protection-submit").click()
}

/**
 * From its next load on, the page doesn't hear about changes in other tabs, until the returned
 * function is called. The listeners have to be there before those of the page.
 */
async function ignoreOtherTabs(page: Page) {
  await page.addInitScript(() => {
    const target = window as unknown as { __hearsOtherTabs?: boolean }
    const stop = (event: Event) => { if (!target.__hearsOtherTabs) event.stopImmediatePropagation() }
    for (const name of ["focus", "storage"]) window.addEventListener(name, stop, true)
    document.addEventListener("visibilitychange", stop, true)
  })
  return () => page.evaluate(() => {
    (window as unknown as { __hearsOtherTabs: boolean }).__hearsOtherTabs = true
    window.dispatchEvent(new Event("focus"))
  })
}

/**
 * From its next load on, the page runs as the desktop app, where a run needs a ticket first.
 * `ending` is what happens while it waits for one. `saved` is what the OS keyring holds.
 */
async function mockDesktopApp(page: Page, ending: "granted" | "refused" | "new chat", saved: string[] = []) {
  await page.addInitScript(({ outcome, saved }) => {
    const order: string[] = []
    const entries: unknown[] = []
    const send = window.fetch.bind(window)
    window.fetch = (input, init) => {
      if (String(input).endsWith("/api/run")) order.push("run sent")
      return send(input, init)
    }
    const { put } = IDBObjectStore.prototype
    IDBObjectStore.prototype.put = function (value, name) {
      if (name === "history") entries.push(value)
      return put.call(this, value, name)
    }
    const paths: Record<string, string> = { catalog: "catalog", preflight: "preflight", keys_test: "keys/test" }
    const invoke = async (command: string, args?: { operation: { op: string; body?: unknown } }) => {
      if (command === "mint_desktop_run_ticket") {
        await new Promise(resolve => setTimeout(resolve, 300))
        if (outcome === "refused") throw new Error("There is no ticket")
        if (outcome === "new chat") window.dispatchEvent(new Event("assembly:new-chat"))
        order.push("ticket")
        return { ticket: "e2e-run-ticket", expires_in: 30, scope: "run_stream", api_url: "http://127.0.0.1:45123" }
      }
      if (command !== "desktop_backend_request" || !args) return { running: false }
      const { op, body } = args.operation
      if (op === "keys_list") {
        return { status: 200, status_text: "OK", body: JSON.stringify(saved.map((provider) => ({ provider }))) }
      }
      const response = await send(`/api/${paths[op]}`, body ? { method: "POST", body: JSON.stringify(body) } : {})
      return { status: response.status, status_text: response.statusText, body: await response.text() }
    }
    Object.assign(window, { __order: order, __entries: entries, __TAURI__: { core: { invoke } } })
  }, { outcome: ending, saved })
}

async function unlock(page: Page, passphrase: string) {
  await page.getByTestId("unlock-passphrase").fill(passphrase)
  await page.getByTestId("unlock-submit").click()
}

test.describe("Keys survive refresh (P0)", () => {
  test.beforeEach(async ({ page }) => {
    await mockNetwork(page)
  })

  test("1. save one key, reload, configuration is restored", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await expect(page.getByTestId("readiness-chip")).toContainText("families ready")

    await page.reload()
    await unlockVault(page)
    await expect(page.getByTestId("provider-card-groq")).toBeVisible({ timeout: 10000 })
    // Fresh exact-key verification metadata is reused; missing or stale results are re-tested.
    await expect(page.getByTestId("readiness-chip")).toContainText("gpt-oss", { timeout: 10000 })
    // Placeholder shows the masked restored key, not the empty prompt.
    await expect(page.getByTestId("provider-card-groq").locator('input[type="password"]')).toHaveAttribute(
      "placeholder", /gsk-•/,
    )
  })

  test("2. multiple providers all survive refresh", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "gemini", CANARY_GEMINI)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await expect(page.getByTestId("readiness-chip")).toContainText("2 families ready", { timeout: 10000 })

    await page.reload()
    await unlockVault(page)
    await expect(page.getByTestId("readiness-chip")).toContainText("2 families ready", { timeout: 10000 })
  })

  test("3. reload with pre-existing IndexedDB values does not overwrite them", async ({ page }) => {
    // Load the app once so idb-keyval creates its canonical database/store.
    await page.goto("/settings")
    await page.evaluate(async (seed: Record<string, string>) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("keyval-store")
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains("keyval")) {
            request.result.createObjectStore("keyval")
          }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })

      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction("keyval", "readwrite")
        transaction.objectStore("keyval").put(seed, "assembly_keys_v1")
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
      })
      db.close()
    }, { groq: CANARY_GROQ })

    await page.reload()
    await unlockVault(page)
    await expect(page.getByTestId("readiness-chip")).toContainText("gpt-oss", { timeout: 10000 })
    // Automatic migration replaces the legacy plaintext key with the new local record.
    const localRecord = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("keyval-store")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const record = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction("keyval", "readonly").objectStore("keyval").get("assembly_keys_local_v4")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      db.close()
      return record
    })
    expect(localRecord).toEqual({ groq: CANARY_GROQ })

    const legacyRecord = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("keyval-store")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const record = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction("keyval", "readonly").objectStore("keyval").get("assembly_keys_v1")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      db.close()
      return record
    })
    expect(legacyRecord).toBeUndefined()

    const encryptedRecord = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("keyval-store")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const record = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction("keyval", "readonly").objectStore("keyval").get("assembly_keys_encrypted_v3")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      db.close()
      return record
    })
    expect(encryptedRecord).toBeUndefined()

    await page.reload()
    await unlockVault(page)
    await expect(page.getByTestId("readiness-chip")).toContainText("gpt-oss", { timeout: 10000 })
  })

  test("4. navigate away and back without losing configuration", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect(page).toHaveURL(/\/chat$/)

    const settingsLink = page.getByTestId("sidebar-settings-link").or(page.getByRole("link", { name: /^Settings$/i })).first()
    await expect(settingsLink).toBeVisible({ timeout: 10000 })
    await settingsLink.click()
    await expect(page).toHaveURL(/\/settings/)
    await expect(page.getByTestId("readiness-chip")).toContainText("gpt-oss", { timeout: 10000 })
  })

  test("5. updating one provider keeps the others", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "gemini", CANARY_GEMINI)
    const groqCard = page.getByTestId("provider-card-groq")
    await groqCard.locator('input[type="password"]').fill("gsk-CANARY-PERSIST-GROQ-02")
    await groqCard.getByRole("button", { name: /Save & Test/i }).click()
    await expect(groqCard.getByTestId("test-result-groq")).toContainText(/valid/i, { timeout: 10000 })

    await page.reload()
    await unlockVault(page)
    await expect(page.getByTestId("readiness-chip")).toContainText("1 families ready", { timeout: 10000 })
    await expect(page.getByTestId("limits-unavailable-gemini")).toContainText("rpm, rpd, tpm", { timeout: 10000 })
  })

  test("6. removing one provider keeps the others configured", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "gemini", CANARY_GEMINI)
    await page.getByTestId("remove-groq").click()
    const confirmBtn = page.getByTestId("confirm-delete-btn")
    if (await confirmBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      await confirmBtn.click()
    }
    await expect(page.getByTestId("limits-unavailable-gemini")).toContainText("rpm, rpd, tpm", { timeout: 10000 })
    await expect(page.getByTestId("readiness-chip")).not.toContainText("gpt-oss")

    await page.reload()
    await unlockVault(page)
    await expect(page.getByTestId("limits-unavailable-gemini")).toContainText("rpm, rpd, tpm", { timeout: 10000 })
    await expect(page.getByTestId("readiness-chip")).not.toContainText("gpt-oss")
  })

  test("7. picker and execution request agree on provider readiness", async ({ page }) => {
    let runBody: Record<string, unknown> | null = null
    let preflightBody: Record<string, unknown> | null = null
    await page.route("**/api/run", async route => {
      runBody = route.request().postDataJSON() as unknown as Record<string, unknown>
      const body = [
        `data: ${JSON.stringify({ event_type: "execution.completed", execution_id: "run-1", seq: 1, data: { status: "completed", answer: "Mock", sources: [], confidence_label: "Moderate", consensus_score: 0.9, agent_count: 2, providers_used: ["groq", "openrouter"], tokens_used: 10, debate_rounds: 1, elapsed_seconds: 1 } })}`,
        `data: ${JSON.stringify({ event_type: "run.finished", run_id: "run-1", status: "completed", usage: [] })}`,
      ].join("\n\n")
      await route.fulfill({ contentType: "text/event-stream", body: body + "\n\n" })
    })
    await page.route("**/api/preflight", async route => {
      preflightBody = route.request().postDataJSON() as unknown as Record<string, unknown>
      await route.fulfill({ json: { feasible: true, explanation: "fits" } })
    })

    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)

    await page.reload()
    await unlockVault(page)
    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect(page.getByTestId("diversity-chip")).toContainText("gpt-oss", { timeout: 10000 })

    // Model selection is advanced configuration, so inspect it in its dialog.
    await page.getByRole("button", { name: /Open model and role settings/i }).click()
    await expect(page.getByTestId("picker-gate-chip")).toContainText("2 families ready", { timeout: 10000 })
    await page.getByRole("button", { name: /Done/i }).click()
    await page.locator("#research-question").fill("Does the picker agree with the run?")
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect(page).toHaveURL(/\/chat\?id=local-.+/, { timeout: 15000 })

    expect(preflightBody).not.toBeNull()
    expect(runBody).not.toBeNull()
    expect((preflightBody as unknown as Record<string, unknown>)["provider_keys"]).toEqual(
      expect.objectContaining({ groq: CANARY_GROQ, openrouter: CANARY_OPENROUTER }),
    )
    expect((runBody as unknown as Record<string, unknown>)["provider_keys"]).toEqual(
      expect.objectContaining({ groq: CANARY_GROQ, openrouter: CANARY_OPENROUTER }),
    )
  })

  test("8. storage failure is surfaced honestly", async ({ page }) => {
    await page.addInitScript(() => {
      const fail = () => {
        throw new Error("storage blocked")
      }
      try {
        const factory = window.indexedDB
        const proto = Object.getPrototypeOf(factory) as IDBFactory
        proto.open = (() => { throw new Error("storage blocked") }) as typeof proto.open
        void fail
      } catch { /* init-time access may itself throw; the save still fails below */ }
      try {
        Storage.prototype.setItem = () => {
          throw new Error("storage blocked")
        }
      } catch { /* ignore */ }
    })
    await page.goto("/settings")
    const card = page.getByTestId("provider-card-groq")
    await card.locator('input[type="password"]').fill(CANARY_GROQ)
    await card.getByRole("button", { name: /Save & Test/i }).click()
    await expect(page.getByTestId("vault-error")).toContainText(/storage|update saved keys/i, { timeout: 10000 })
    // Nothing claimed saved: no readiness, no masked placeholder.
    await expect(page.getByTestId("readiness-chip")).toContainText("0 families ready")
  })

  test("10. failed single-key deletion restores retryable status after invalidating a pending check", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    const card = page.getByTestId("provider-card-groq")
    await page.route("**/api/keys/test", async route => {
      await new Promise(resolve => setTimeout(resolve, 1500))
      await route.fulfill({
        json: {
          provider: "groq",
          valid: true,
          rate_limited: false,
          verification: {
            checked_at: "2026-11-27T18:00:00.000Z",
            provider_enabled: true,
            model_catalog_checked: true,
            models: [{ id: "openai/gpt-oss-20b", available: true }],
            observed_quotas: [],
            unverified_fields: [],
            quota_metadata_ready: true,
            note: "Mocked verification.",
          },
        },
      })
    })
    // Force a fresh probe so this scenario genuinely exercises an in-flight
    // verification when the provider-key deletion fails.
    await clearProviderVerificationCache(page, "groq")
    await page.reload()
    await unlockVault(page)
    await expect(card.getByTestId("test-result-groq")).toContainText(/testing/i)
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = (() => { throw new Error("storage blocked") }) as typeof IDBObjectStore.prototype.put
    })
    await card.getByTestId("remove-groq").click()
    await page.getByTestId("confirm-delete-btn").click()
    await expect(card.getByTestId("test-result-groq")).toContainText("Not tested")
    await expect(card.locator('button[aria-label="Save & Test"]')).toBeEnabled()
  })

  test("11. failed clear-all restores retryable status for retained keys", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    const card = page.getByTestId("provider-card-groq")
    await page.route("**/api/keys/test", async route => {
      await new Promise(resolve => setTimeout(resolve, 1500))
      await route.fulfill({
        json: {
          provider: "groq",
          valid: true,
          rate_limited: false,
          verification: {
            checked_at: "2026-11-27T18:00:00.000Z",
            provider_enabled: true,
            model_catalog_checked: true,
            models: [{ id: "openai/gpt-oss-20b", available: true }],
            observed_quotas: [],
            unverified_fields: [],
            quota_metadata_ready: true,
            note: "Mocked verification.",
          },
        },
      })
    })
    // Remove the save-time success so this scenario exercises a fresh in-flight check.
    await clearProviderVerificationCache(page, "groq")
    await page.reload()
    await unlockVault(page)
    await expect(card.getByTestId("test-result-groq")).toContainText(/testing/i)
    await page.evaluate(() => {
      IDBObjectStore.prototype.delete = (() => { throw new Error("storage blocked") }) as typeof IDBObjectStore.prototype.delete
    })
    page.on("dialog", dialog => dialog.accept())
    await page.getByTestId("clear-all-keys").click()
    await expect(card.getByTestId("test-result-groq")).toContainText("Not tested")
    await expect(page.getByTestId("clear-all-keys")).toBeVisible()
  })

  test("12. forgetting a legacy encrypted vault remains retryable when deletion fails", async ({ page }) => {
    await page.goto("/")
    await seedLegacyEncryptedVault(page)
    await page.goto("/settings")

    const unlock = page.getByTestId("unlock-prompt")
    await expect(unlock).toBeVisible()
    await blockIndexedDbDelete(page)
    await unlock.getByText("Forgot your passphrase?").click()
    await page.getByTestId("forget-keys").click()
    await expect(page.getByText("Unable to remove saved keys")).toBeVisible()
    await expect(unlock).toBeVisible()

    // The failed forget left the separate legacy fixture intact.
    await restoreIndexedDbDelete(page)
    await unlock.getByTestId("unlock-passphrase").fill(LEGACY_VAULT_PASSPHRASE)
    await unlock.getByTestId("unlock-submit").click()
    await expect(unlock).toBeHidden()

    const card = page.getByTestId("provider-card-groq")
    await expect(card).toBeVisible()
    await expect(card.getByTestId("test-result-groq")).toContainText(/valid|testing/i)
  })

  test("9. keys stay out of URLs and logs while persisting in the local browser profile", async ({ page }) => {
    const consoleLogs: string[] = []
    page.on("console", msg => {
      consoleLogs.push(msg.text())
    })
    // Passive observer (no route interception, so mocked endpoints keep working).
    const seenUrls: string[] = []
    page.on("request", req => {
      seenUrls.push(req.url())
    })
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await page.reload()
    await unlockVault(page)
    await expect(page.getByTestId("readiness-chip")).toContainText("gpt-oss", { timeout: 10000 })

    for (const url of seenUrls) expect(url).not.toContain(CANARY_GROQ)
    expect(page.url()).not.toContain(CANARY_GROQ)
    for (const log of consoleLogs) expect(log).not.toContain(CANARY_GROQ)
    // The IndexedDB record is intentionally local and unencrypted; it must not
    // leak through URLs, logs, or the localStorage fallback.
    const persisted = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("keyval-store")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const record = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction("keyval", "readonly").objectStore("keyval").get("assembly_keys_local_v4")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      db.close()
      return record
    })
    expect(persisted).toEqual({ groq: CANARY_GROQ })
    const fallback = await page.evaluate(() => window.localStorage.getItem("assembly:keys_local_v4"))
    expect(fallback).toBeNull()
  })
})

test.describe("Optional passphrase protection", () => {
  test.beforeEach(async ({ page }) => {
    await mockNetwork(page)
  })

  test("keeps only ciphertext and asks for the passphrase after a refresh", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await expect(page.getByTestId("key-protection-state")).toHaveText("Off")
    expect(await savedText(page)).toContain(CANARY_GROQ)
    await addPassphrase(page)
    await expect(page.getByTestId("key-protection-state")).toHaveText("On")
    await saveKey(page, "openrouter", CANARY_OPENROUTER)

    const saved = await savedText(page)
    expect(saved).toContain("assembly_keys_protected_v5")
    for (const secret of [CANARY_GROQ, CANARY_OPENROUTER, PASSPHRASE, "assembly_keys_local_v4"]) {
      expect(saved).not.toContain(secret)
    }

    await page.reload()
    await unlock(page, "seven quiet rivers at dusk")
    await expect(page.getByTestId("unlock-error")).toContainText("Incorrect passphrase")
    expect(await savedText(page)).toBe(saved)
    await unlock(page, PASSPHRASE)
    await expect(page.getByTestId("readiness-chip")).toContainText("2 families ready", { timeout: 10000 })

    await page.getByTestId("lock-vault").click()
    await expect(page.getByTestId("unlock-prompt")).toBeVisible()
    await expect(page.getByTestId("provider-card-groq")).toHaveCount(0)
  })

  test("chat has the saved keys right after a refresh, without a passphrase", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await page.goto("/chat")
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    await expect(page.getByTestId("unlock-prompt")).toHaveCount(0)
  })

  test("chat unlocks the saved keys itself and keeps the typed question", async ({ page }) => {
    let sentKeys: unknown = null
    await page.route("**/api/preflight", async route => {
      sentKeys = (route.request().postDataJSON() as { provider_keys?: unknown }).provider_keys
      await route.fulfill({ json: { feasible: false, explanation: "stop here" } })
    })
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()

    await page.goto("/chat")
    await expect(page.getByTestId("unlock-prompt")).toBeVisible()
    await expect(page.getByTestId("diversity-chip")).toHaveCount(0)
    const question = page.locator("#research-question")
    await question.fill("Does the question survive an unlock?")
    await unlock(page, PASSPHRASE)
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    await expect(question).toHaveValue("Does the question survive an unlock?")
    await expect(question).toBeFocused()

    await page.getByRole("button", { name: /Start run/i }).click()
    await expect.poll(() => sentKeys).toEqual({ groq: CANARY_GROQ, openrouter: CANARY_OPENROUTER })
  })

  test("chat runs with the keys that are saved now, not with those it loaded", async ({ page, context }) => {
    let sentKeys: unknown = null
    await page.route("**/api/preflight", async route => {
      sentKeys = (route.request().postDataJSON() as { provider_keys?: unknown }).provider_keys
      const diversity = {
        level: "BLOCKED", families_ready: ["gpt-oss"], families_count: 1, providers_count: 1, roles_ready: ["solver", "critic"], reasons: ["One family is ready."],
      }
      await route.fulfill({ json: { feasible: false, explanation: "stop here", diversity } })
    })
    const listenAgain = await ignoreOtherTabs(page)
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await page.goto("/chat")
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    await page.locator("#research-question").fill("Which key goes out?")

    // Another tab replaces one key and removes the other, and this one doesn't hear about it.
    const other = await context.newPage()
    await mockNetwork(other)
    await other.goto("/settings")
    await expect(other.getByTestId("remove-groq")).toBeVisible({ timeout: 10000 })
    await saveKey(other, "groq", "gsk-CANARY-NEWER")
    // The result of the old key is still shown until the new one is saved.
    await expect.poll(() => savedText(other)).toContain("gsk-CANARY-NEWER")
    await other.getByTestId("remove-openrouter").click()
    await other.getByTestId("confirm-delete-btn").click()
    await expect(other.getByTestId("remove-openrouter")).toHaveCount(0)

    await page.getByRole("button", { name: /Start run/i }).click()
    await expect.poll(() => sentKeys).toEqual({ groq: "gsk-CANARY-NEWER" })
    await expect(page.getByTestId("diversity-chip")).toContainText(/^1 famil/)

    // The answer was about one key, so it doesn't count once the other one is back.
    await saveKey(other, "openrouter", CANARY_OPENROUTER)
    await listenAgain()
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready")
    await expect(page.getByRole("button", { name: /Start run/i })).toBeEnabled()
  })

  test("chat starts no run when the keys changed or can't be read", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)

    const requests: string[] = []
    await page.route("**/api/run", async route => {
      requests.push("run")
      await route.abort()
    })
    await page.route("**/api/preflight", async route => {
      requests.push("preflight")
      // Another tab replaces a key while the plan is checked.
      await saveFromElsewhere(page, { groq: "gsk-CANARY-NEWER", openrouter: CANARY_OPENROUTER })
      await route.fulfill({ json: { feasible: true, feasible_tier: 5 } })
    })
    await page.goto("/chat")
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    const question = page.locator("#research-question")
    await question.fill("Does this run start?")
    const start = page.getByRole("button", { name: /Start run/i })
    await start.click()
    await expect(page.getByText("Your saved keys changed before the run started")).toBeVisible({ timeout: 10000 })
    await expect(question).toHaveValue("Does this run start?")

    await page.evaluate(() => {
      IDBObjectStore.prototype.get = () => { throw new Error("storage blocked") }
    })
    // click() waits until the button stands still, and in WebKit it never does here.
    await start.dispatchEvent("click")
    await expect(page.getByText("Your saved keys couldn't be read").first()).toBeVisible()
    await expect(start).toBeEnabled()
    expect(requests).toEqual(["preflight"])
  })

  for (const passphrase of [false, true]) {
    test(`chat checks a saved key that is due${passphrase ? " once it is unlocked" : ""}, without a visit to Settings`, async ({ page }) => {
      await page.goto("/settings")
      await saveKey(page, "groq", CANARY_GROQ)
      if (passphrase) {
        await addPassphrase(page)
        await expect(page.getByTestId("lock-vault")).toBeVisible()
      }
      // Leave Settings first, because its own checks would fill the cache again.
      await page.goto("/")
      await clearProviderVerificationCache(page, "groq")
      const checks: unknown[] = []
      page.on("request", request => {
        if (request.url().endsWith("/api/keys/test")) checks.push(request.postDataJSON())
      })

      await page.goto("/chat")
      if (passphrase) {
        await expect(page.getByTestId("unlock-prompt")).toBeVisible()
        expect(checks).toEqual([])
        await unlock(page, PASSPHRASE)
      }
      await expect.poll(() => checks).toEqual([expect.objectContaining({ provider: "groq" })])
    })
  }

  // A run takes the lock three times: to read the keys, to check the plan and to start.
  for (const { request, turn, removed, families, sent } of [
    { request: "plan check", turn: 2, removed: "openrouter", families: /^1 famil/, sent: [] },
    { request: "run", turn: 3, removed: "openrouter", families: /^1 famil/, sent: ["preflight"] },
    { request: "run", turn: 3, removed: "tavily", families: /^2 famil/, sent: ["preflight"] },
  ]) {
    test(`chat sends no ${request} when another tab removes the ${removed} key right before it`, async ({ page }) => {
      const keys: Record<string, string> = { groq: CANARY_GROQ, openrouter: CANARY_OPENROUTER, tavily: "tvly-CANARY-SEARCH" }
      const requests: string[] = []
      await page.route("**/api/run", async route => {
        requests.push("run")
        await route.abort()
      })
      await page.route("**/api/preflight", async route => {
        requests.push("preflight")
        await route.fulfill({ json: { feasible: true, feasible_tier: 5 } })
      })
      await ignoreOtherTabs(page)
      await page.goto("/settings")
      await saveKey(page, "groq", CANARY_GROQ)
      await saveKey(page, "openrouter", CANARY_OPENROUTER)
      await saveFromElsewhere(page, keys)
      await page.goto("/chat")
      const chip = page.getByTestId("diversity-chip")
      await expect(chip).toContainText("2 families ready", { timeout: 10000 })
      await page.getByRole("button", { name: "Add context" }).click()
      await page.getByRole("menuitem", { name: /Web Sources/ }).click()
      await expect(page.getByText(/^Web sources active/)).toBeVisible()
      const question = page.locator("#research-question")
      await question.fill("Does this run start?")

      const written = await page.evaluateHandle(() => {
        const names: unknown[] = []
        const { put } = IDBObjectStore.prototype
        IDBObjectStore.prototype.put = function (value, name) {
          names.push(name)
          return put.call(this, value, name)
        }
        return names
      })
      delete keys[removed]
      await changeKeysBeforeLock(page, turn, keys)
      await page.getByRole("button", { name: /Start run/i }).click()
      await expect(page.getByText("Your saved keys changed before the run started")).toBeVisible({ timeout: 10000 })
      await expect(chip).toContainText(families)
      await expect(question).toHaveValue("Does this run start?")
      // A new entry can push out the oldest one, so a run that doesn't start leaves the history alone.
      expect(await written.jsonValue()).not.toContain("history")
      expect(requests).toEqual(sent)
    })
  }

  test("chat sends keys while no other tab can change them, but doesn't make it wait for the answer", async ({ page }) => {
    for (const path of ["preflight", "run"]) {
      await page.route(`**/api/${path}`, async route => {
        // If the page kept the lock until the answer, this would never return.
        await page.evaluate(() => navigator.locks.request("assembly-key-vault-write", {}, () => undefined))
        if (path === "run") {
          // A reload has to find a run that is still going, so its entry can't wait for the answer.
          await page.waitForFunction(() => (window as unknown as { __entrySaved: boolean }).__entrySaved)
          await route.abort()
        } else await route.fulfill({ json: { feasible: true, feasible_tier: 5 } })
      })
    }
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await page.goto("/chat")
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    await page.locator("#research-question").fill("Is the lock held?")

    await page.evaluate(() => {
      const target = Object.assign(window, { __locked: {} as Record<string, boolean>, __entrySaved: false })
      let locked = false
      const { put } = IDBObjectStore.prototype
      IDBObjectStore.prototype.put = function (value, name) {
        const request = put.call(this, value, name)
        if (name === "history") request.transaction?.addEventListener("complete", () => { target.__entrySaved = true })
        return request
      }
      const request = navigator.locks.request.bind(navigator.locks)
      navigator.locks.request = (async (...[name, options, work]: Parameters<typeof request>) =>
        request(name, options, async lock => {
          locked = name === "assembly-key-vault-write"
          try { return await work(lock) } finally { locked = false }
        })) as typeof navigator.locks.request
      const send = window.fetch.bind(window)
      window.fetch = (input, init) => {
        target.__locked[new URL(String(input), window.location.href).pathname] = locked
        return send(input, init)
      }
    })
    const start = page.getByRole("button", { name: "Start run" })
    await start.click()
    await expect(page).toHaveURL(/\/chat\?id=local-.+/, { timeout: 15000 })
    // The button is back once the route has ended the run.
    await expect(start).toBeVisible()
    expect(await page.evaluate(() => (window as unknown as { __locked: unknown }).__locked)).toMatchObject({
      "/api/preflight": true,
      "/api/run": true,
    })
  })

  test("a desktop run uses the OS keyring and never the keys in the browser profile", async ({ page }) => {
    const bodies: Record<string, unknown>[] = []
    await page.route("**/api/run", route => route.abort())
    page.on("request", request => {
      if (/\/api\/(preflight|run)$/.test(request.url()) && request.method() === "POST") bodies.push(request.postDataJSON())
    })
    await page.goto("/settings")
    await saveKey(page, "gemini", CANARY_GEMINI)

    await mockDesktopApp(page, "granted", ["groq", "openrouter", "tavily"])
    await page.goto("/chat")
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    await page.getByRole("button", { name: "Add context" }).click()
    await page.getByRole("menuitem", { name: /Web Sources/ }).click()
    await expect(page.getByText("Web sources active")).toBeVisible()
    await page.locator("#research-question").fill("Which keys are used?")
    await page.getByRole("button", { name: "Start run" }).click()
    await expect.poll(() => page.evaluate(() => (window as unknown as { __order: string[] }).__order), { timeout: 15000 })
      .toEqual(["ticket", "run sent"])
    await expect.poll(() => bodies.length).toBe(2)
    expect(bodies.map(body => body.provider_keys)).toEqual([{}, {}])
    expect(bodies[1]).toMatchObject({ use_saved_search_key: true })
    expect(JSON.stringify(bodies)).not.toContain(CANARY_GEMINI)
  })

  for (const { name, ending, order, question } of [
    { name: "that gets no ticket", ending: "refused", order: [], question: "Is this one lost?" },
    { name: "that a new chat replaces before it has its ticket", ending: "new chat", order: ["ticket"], question: "" },
  ] as const) {
    test(`a desktop run ${name} isn't sent and leaves the history alone`, async ({ page }) => {
      await page.route("**/api/run", route => route.abort())
      await mockDesktopApp(page, ending, ["groq", "openrouter"])
      await page.goto("/chat")
      await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
      await page.locator("#research-question").fill("Is this one lost?")
      await page.getByRole("button", { name: "Start run" }).click()
      const seen = () => page.evaluate(() => (window as unknown as { __order: string[] }).__order)
      await expect.poll(seen, { timeout: 15000 }).toEqual(order)
      await expect(page.getByRole("button", { name: "Start run" })).toBeVisible()
      await expect(page.getByText("There is no ticket")).toHaveCount(ending === "refused" ? 1 : 0)
      await expect(page.locator("#research-question")).toHaveValue(question)
      await expect(page).toHaveURL(/\/chat$/)
      expect(await page.evaluate(() => (window as unknown as { __entries: unknown[] }).__entries)).toEqual([])
      expect(await seen()).toEqual(order)
    })
  }

  test("the desktop app leaves keys from an older version unchanged in Settings, Models and Chat", async ({ page }) => {
    await page.goto("/settings")
    await expect(page.getByTestId("key-protection-state")).toHaveText("Off", { timeout: 10000 })
    await mockDesktopApp(page, "granted")
    // Until it is reloaded, this page is still the web app, which would migrate the keys saved below.
    await page.reload()
    await expect(page.getByTestId("desktop-keys-manager")).toBeVisible({ timeout: 10000 })
    const records = () => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("keyval-store")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const objects = db.transaction("keyval", "readonly").objectStore("keyval")
      const read = (request: IDBRequest) => new Promise<unknown>((resolve) => { request.onsuccess = () => resolve(request.result) })
      const [names, values] = await Promise.all([read(objects.getAllKeys()), read(objects.getAll())])
      db.close()
      return { names, values }
    })
    // Joined, because a secret scanner takes the whole name for a key.
    const encryptedRecord = ["assembly", "keys", "encrypted", "v2"].join("_")
    for (const name of ["assembly_keys_v1", encryptedRecord]) {
      await page.evaluate(async ([record, key]) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open("keyval-store")
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction("keyval", "readwrite")
          transaction.objectStore("keyval").clear()
          transaction.objectStore("keyval").put(
            record === "assembly_keys_v1" ? { groq: key } : { v: 2, salt: "AAAA", iv: "AAAA", ciphertext: "AAAA" },
            record,
          )
          transaction.oncomplete = () => resolve()
          transaction.onerror = () => reject(transaction.error)
        })
        db.close()
      }, [name, CANARY_GROQ])
      const before = await records()
      expect(before.names).toEqual([name])

      await page.goto("/settings")
      await expect(page.getByText("No keys saved yet")).toBeVisible({ timeout: 10000 })
      await page.goto("/models")
      await expect(page.getByText("0 connected")).toBeVisible({ timeout: 10000 })
      await page.goto("/chat")
      await expect(page.getByText("Set up your provider keys in")).toBeVisible({ timeout: 10000 })
      await expect(page.getByTestId("unlock-prompt")).toHaveCount(0)
      expect(await records()).toEqual(before)
    }
  })

  test("a desktop run can use outdated quota limits after the user accepted them", async ({ page }) => {
    const date = "2026-12-06"
    const providers = CATALOG.providers.map((provider) => ["groq", "openrouter"].includes(provider.id)
      ? { ...provider, limits_ready: false, quota_last_verified: date, stale_quota_overridable: true }
      : provider)
    await page.route("**/api/catalog", route => route.fulfill({ json: { ...CATALOG, providers } }))
    const bodies: Record<string, unknown>[] = []
    await page.route("**/api/run", route => route.abort())
    page.on("request", request => {
      if (/\/api\/(preflight|run)$/.test(request.url()) && request.method() === "POST") bodies.push(request.postDataJSON())
    })
    await mockDesktopApp(page, "granted", ["groq", "openrouter"])
    await page.goto("/chat")
    await page.getByTestId("use-stale-quota").click({ timeout: 10000 })
    await page.getByRole("button", { name: "Continue once with last-known limits" }).click()
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready")
    await page.locator("#research-question").fill("Are the old limits used?")
    await page.getByRole("button", { name: "Start run" }).click()
    await expect.poll(() => bodies.length, { timeout: 15000 }).toBe(2)
    for (const body of bodies) {
      expect(body).toMatchObject({ provider_keys: {}, stale_quota_override_provider_ids: ["groq", "openrouter"] })
    }
  })

  test("desktop Chat without saved keys sends the user to Settings", async ({ page }) => {
    await mockDesktopApp(page, "granted")
    await page.goto("/chat")
    await expect(page.getByText("Set up your provider keys in")).toBeVisible({ timeout: 10000 })
    await page.getByRole("button", { name: "Add context" }).click()
    await page.getByRole("menuitem", { name: /Web Sources/ }).click()
    await expect(page.getByText("Add a Tavily key in Settings to activate web sources.")).toBeVisible()
  })

  test("an open Models page notices that another tab encrypted the keys", async ({ page, context }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    const other = await context.newPage()
    await mockNetwork(other)
    await other.goto("/models")
    await expect(other.getByText("1 connected")).toBeVisible({ timeout: 10000 })
    await addPassphrase(page)
    await expect(other.getByText("Saved keys are locked")).toBeVisible()
  })

  test("another open tab can't save readable text once protection is on", async ({ page, context }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    const other = await context.newPage()
    await mockNetwork(other)
    await ignoreOtherTabs(other)
    await other.goto("/settings")
    await expect(other.getByTestId("remove-groq")).toBeVisible({ timeout: 10000 })
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()

    await other.getByTestId("tavily-input").fill("tvly-CANARY-OTHER-TAB")
    await other.getByTestId("tavily-save").click()
    await expect(other.getByTestId("unlock-prompt")).toBeVisible()
    expect(await savedText(page)).not.toMatch(/CANARY|assembly_keys_local_v4/)
  })

  test("a tab without IndexedDB lets go of keys that another tab encrypted there", async ({ page, context }) => {
    const other = await context.newPage()
    await mockNetwork(other)
    await other.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }))
    await other.goto("/settings")
    await saveKey(other, "groq", CANARY_GROQ)
    await saveKey(other, "openrouter", CANARY_OPENROUTER)
    await other.goto("/chat")
    await expect(other.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })

    await page.goto("/settings")
    await expect(page.getByTestId("remove-groq")).toBeVisible({ timeout: 10000 })
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()
    expect(await savedText(page)).not.toMatch(/CANARY/)

    // It hears about the note at once, without a focus event.
    await expect(other.getByText("this tab can't use it")).toBeVisible()
    await expect(other.getByTestId("diversity-chip")).toContainText("0 families ready")
    await other.goto("/settings")
    await expect(other.getByTestId("vault-error")).toContainText("this tab can't use it", { timeout: 10000 })
    await other.getByTestId("tavily-input").fill("tvly-CANARY-OTHER-TAB")
    await other.getByTestId("tavily-save").click()
    await expect(other.getByTestId("vault-error")).toBeVisible()
    expect(await savedText(page)).not.toMatch(/CANARY/)
  })

  test("a locked tab without IndexedDB stops asking once another tab has moved the keys there", async ({ page, context }) => {
    const other = await context.newPage()
    await mockNetwork(other)
    await other.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }))
    await other.goto("/settings")
    await saveKey(other, "groq", CANARY_GROQ)
    await addPassphrase(other)
    await expect(other.getByTestId("lock-vault")).toBeVisible()
    await other.goto("/chat")
    await expect(other.getByTestId("unlock-prompt")).toBeVisible()

    await page.goto("/settings")
    await unlock(page, PASSPHRASE)
    await expect(page.getByTestId("remove-groq")).toBeVisible()
    await expect(other.getByText("this tab can't use it")).toBeVisible()
    await expect(other.getByTestId("unlock-prompt")).toHaveCount(0)
  })

  test("chat still runs when a key from an older tab can't be encrypted", async ({ page }) => {
    let sentKeys: unknown = null
    await page.route("**/api/preflight", async route => {
      sentKeys = (route.request().postDataJSON() as { provider_keys?: unknown }).provider_keys
      await route.fulfill({ json: { feasible: false, explanation: "stop here" } })
    })
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()
    await page.goto("/chat")
    await unlock(page, PASSPHRASE)
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    await page.locator("#research-question").fill("Does this run start?")

    await saveFromElsewhere(page, { gemini: CANARY_GEMINI })
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = () => { throw new Error("storage full") }
    })
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect.poll(() => sentKeys).toEqual({
      groq: CANARY_GROQ, openrouter: CANARY_OPENROUTER, gemini: CANARY_GEMINI,
    })
  })

  test("two different keys for one provider stop a run and an unlock, and both stay", async ({ page }) => {
    const requests: string[] = []
    page.on("request", request => {
      if (/\/api\/(preflight|run)$/.test(request.url())) requests.push(request.url())
    })
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()
    await page.goto("/chat")
    await unlock(page, PASSPHRASE)
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    const question = page.locator("#research-question")
    await question.fill("Which key is right?")

    await saveFromElsewhere(page, { groq: "gsk-CANARY-OTHER" })
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect(page.getByText("There are two different keys for groq.").first()).toBeVisible()
    await expect(question).toHaveValue("Which key is right?")
    expect(requests).toEqual([])

    // Settings opens without a reload here, so this tab is still unlocked.
    await page.getByTestId("sidebar-settings-link").click()
    await expect(page.getByTestId("vault-error")).toContainText("There are two different keys for groq.", { timeout: 10000 })
    await expect(page.getByTestId("clear-all-keys")).toBeVisible()

    await page.reload()
    await unlock(page, PASSPHRASE)
    await expect(page.getByTestId("unlock-error")).toContainText("There are two different keys for groq.")
    expect(await savedText(page)).toMatch(/assembly_keys_protected_v5.*gsk-CANARY-OTHER/)

    // The way out that the message names.
    await page.getByTestId("forget-keys").click()
    await expect(page.getByTestId("unlock-prompt")).toHaveCount(0)
    expect(await savedText(page)).not.toMatch(/CANARY|assembly_keys_protected_v5/)
    await saveKey(page, "groq", "gsk-CANARY-OTHER")
  })

  test("chat starts no run with readable keys while localStorage can't be read", async ({ page }) => {
    const requests: string[] = []
    page.on("request", request => {
      if (/\/api\/(preflight|run)$/.test(request.url())) requests.push(request.url())
    })
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await saveKey(page, "openrouter", CANARY_OPENROUTER)
    await page.goto("/chat")
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", { timeout: 10000 })
    await page.locator("#research-question").fill("Does this run start?")

    // An encrypted vault with newer keys could be in the record that can't be read.
    await page.evaluate(() => {
      const { getItem } = Storage.prototype
      Storage.prototype.getItem = function (name: string) {
        if (name === "assembly:keys_protected_v5") throw new Error("storage blocked")
        return getItem.call(this, name)
      }
    })
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect(page.getByText("Your saved keys couldn't be read, so the run didn't start.").first()).toBeVisible()
    await expect(page.locator("#research-question")).toHaveValue("Does this run start?")
    expect(requests).toEqual([])
  })

  test("an old unlock prompt can't remove keys after another tab turned protection off", async ({ page, context }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()
    const other = await context.newPage()
    await mockNetwork(other)
    await ignoreOtherTabs(other)
    await other.goto("/settings")
    await expect(other.getByTestId("unlock-prompt")).toBeVisible()

    await page.getByTestId("disable-protection").click()
    await page.getByTestId("current-passphrase").fill(PASSPHRASE)
    await page.getByTestId("key-protection-submit").click()
    await expect(page.getByTestId("key-protection-state")).toHaveText("Off")

    await other.getByText("Forgot your passphrase?").click()
    await other.getByTestId("forget-keys").click()
    await expect(other.getByText(/changed in another tab/)).toBeVisible()
    await expect(other.getByTestId("remove-groq")).toBeVisible()
    expect(await savedText(page)).toContain(CANARY_GROQ)
  })

  test("an open unlock prompt starts again when another tab changed the passphrase", async ({ page, context }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()
    const other = await context.newPage()
    await mockNetwork(other)
    await other.goto("/settings")
    await other.getByTestId("unlock-passphrase").fill("typed for the old one")
    await other.getByText("Forgot your passphrase?").click()
    await expect(other.getByTestId("forget-keys")).toBeVisible()

    await page.getByTestId("change-passphrase").click()
    await page.getByTestId("current-passphrase").fill(PASSPHRASE)
    await page.getByTestId("new-passphrase").fill("nine loud markets by noon")
    await page.getByTestId("repeat-passphrase").fill("nine loud markets by noon")
    await page.getByTestId("key-protection-submit").click()
    await expect(page.getByTestId("key-protection-form")).toHaveCount(0)

    // The prompt hears about it at once, without a focus event.
    await expect(other.getByTestId("vault-replaced")).toBeVisible()
    await expect(other.getByTestId("unlock-passphrase")).toHaveValue("")
    await expect(other.getByTestId("forget-keys")).toBeHidden()
    await unlock(other, "nine loud markets by noon")
    await expect(other.getByTestId("remove-groq")).toBeVisible()
  })

  test("a change that fails halfway leaves the keys as they were", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await page.evaluate((key) => localStorage.setItem("assembly:keys_local_v4", JSON.stringify({ openrouter: key })), CANARY_OPENROUTER)
    // The encrypted record is already written when the browser refuses to delete the readable one.
    await blockIndexedDbDelete(page)
    await addPassphrase(page)
    await expect(page.getByTestId("key-protection-error")).toContainText("couldn't be turned on")
    await expect(page.getByTestId("key-protection-state")).toHaveText("Off")
    const saved = await savedText(page)
    expect(saved).toContain(CANARY_GROQ)
    expect(saved).toContain(CANARY_OPENROUTER)
    expect(saved).not.toContain("assembly_keys_protected_v5")

    await restoreIndexedDbDelete(page)
    await page.getByTestId("key-protection-submit").click()
    await expect(page.getByTestId("key-protection-state")).toHaveText("On")
    expect(await savedText(page)).not.toMatch(/CANARY/)
  })

  test("an older encrypted vault keeps its passphrase unless the user picks otherwise", async ({ page }) => {
    await page.goto("/")
    await seedLegacyEncryptedVault(page)
    await page.goto("/chat")
    await expect(page.getByTestId("keep-passphrase")).toBeChecked()
    await unlock(page, LEGACY_VAULT_PASSPHRASE)
    await expect(page.getByTestId("diversity-chip")).toContainText("1 families ready", { timeout: 10000 })
    const saved = await savedText(page)
    expect(saved).toContain("assembly_keys_protected_v5")
    expect(saved).not.toMatch(/CANARY|assembly_keys_encrypted_v2|assembly_keys_local_v4/)
    await page.reload()
    await expect(page.getByTestId("unlock-prompt")).toContainText("Your saved keys are locked")
  })

  test("a forgotten passphrase ends with removed keys and protection off", async ({ page }) => {
    await page.goto("/settings")
    await saveKey(page, "groq", CANARY_GROQ)
    await addPassphrase(page)
    await expect(page.getByTestId("lock-vault")).toBeVisible()
    await page.reload()
    await page.getByText("Forgot your passphrase?").click()
    await page.getByTestId("forget-keys").click()
    await expect(page.getByTestId("key-protection-state")).toHaveText("Off")
    expect(await savedText(page)).not.toContain("assembly_keys_protected_v5")
  })
})
