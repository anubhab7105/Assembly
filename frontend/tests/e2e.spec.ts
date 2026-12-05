import { test, expect } from "@playwright/test"

const CANARY_KEY = "sk-CANARY-123456789-TEST-KEY"
const VAULT_PASSPHRASE = "assembly-e2e-vault-passphrase-2026"

async function unlockVault(page: import("@playwright/test").Page) {
  const setup = page.getByTestId("vault-setup-prompt")
  const unlock = page.getByTestId("unlock-prompt")
  if (await page.getByTestId("lock-vault").isVisible().catch(() => false)) return
  await expect(setup.or(unlock)).toBeVisible({ timeout: 10000 })
  if (await setup.isVisible().catch(() => false)) {
    await setup.getByTestId("vault-setup-passphrase").fill(VAULT_PASSPHRASE)
    await setup.getByTestId("vault-setup-submit").click()
    await expect(setup).toBeHidden({ timeout: 10000 })
    return
  }
  await unlock.getByTestId("unlock-passphrase").fill(VAULT_PASSPHRASE)
  await unlock.getByTestId("unlock-submit").click()
  await expect(unlock).toBeHidden({ timeout: 10000 })
}


test.describe("Assembly End-to-End flow (stateless)", () => {
  let consoleLogs: string[] = []

  test.beforeEach(async ({ page }) => {
    consoleLogs = []
    page.on("console", msg => {
      consoleLogs.push(msg.text())
    })

    await page.route("**/api/catalog", async route => {
      await route.fulfill({
        json: {
          providers: [
            { id: "gemini", enabled: true, limits_ready: true, limits_issue: null, key_url: "", models: [{ id: "gemini-3.8-flash", family: "gemini", roles: ["solver", "critic"], scope: "model" }] },
            { id: "groq", enabled: true, limits_ready: true, limits_issue: null, key_url: "", models: [{ id: "openai/gpt-oss-20b", family: "gpt-oss", roles: ["solver", "critic"], scope: "model" }] },
            { id: "openrouter", enabled: true, limits_ready: true, limits_issue: null, key_url: "", models: [{ id: "google/gemma-4-26b-a4b-it:free", family: "gemma", roles: ["solver", "critic"], scope: "account" }] },
          ],
          families: ["gemini", "gpt-oss", "gemma"],
        },
      })
    })
    await page.route("**/api/keys/test", async route => {
      const body = route.request().postDataJSON() as { provider?: string } | null
      const provider = body?.provider ?? "groq"
      const modelsByProvider: Record<string, string[]> = {
        gemini: ["gemini-3.8-flash"],
        groq: ["openai/gpt-oss-20b"],
        openrouter: ["google/gemma-4-26b-a4b-it:free"],
      }
      const availableModels = modelsByProvider[provider] ?? []
      await route.fulfill({
        json: {
          provider,
          valid: true,
          rate_limited: false,
          available_models: availableModels,
          verification: {
            checked_at: new Date().toISOString(),
            provider_enabled: true,
            model_catalog_checked: true,
            models: availableModels.map((id) => ({ id, available: true })),
            observed_quotas: [],
            unverified_fields: [],
            quota_metadata_ready: true,
            quota_metadata_issue: null,
            note: "E2E fixture: provider key and model availability verified.",
          },
        },
      })
    })
    await page.route("**/api/preflight", async route => {
      await route.fulfill({ json: { feasible: true, explanation: "fits" } })
    })
    await page.route("**/api/run", async route => {
      const body = [
        `data: ${JSON.stringify({ event_type: "team.ready", execution_id: "run-1", seq: 1, data: { roles: [] }, timestamp: new Date().toISOString() })}`,
        `data: ${JSON.stringify({ event_type: "execution.completed", execution_id: "run-1", seq: 2, data: { status: "completed", answer: "Mock answer", sources: [], confidence_label: "Moderate", consensus_score: 0.9, agent_count: 2, providers_used: ["groq"], tokens_used: 10, debate_rounds: 1, elapsed_seconds: 1 } })}`,
        `data: ${JSON.stringify({ event_type: "run.finished", run_id: "run-1", status: "completed", usage: [{ provider: "run", model: "", count: 1, tokens: 10 }] })}`,
      ].join("\n\n")
      await route.fulfill({ contentType: "text/event-stream", body: body + "\n\n" })
    })
  })

  test("restores a saved dark theme from the document head without a hydration flash", async ({ page }) => {
    await page.addInitScript(() => {
      const toggles: boolean[] = []
      Object.defineProperty(window, "__assemblyThemeToggles", {
        value: toggles,
        configurable: true,
      })
      const nativeToggle = DOMTokenList.prototype.toggle
      DOMTokenList.prototype.toggle = function (token, force) {
        if (this === document.documentElement.classList && token === "dark") {
          toggles.push(force === undefined ? !this.contains(token) : force)
        }
        return nativeToggle.call(this, token, force)
      }
      window.localStorage.setItem("assembly:theme", "dark")
    })

    await page.goto("/")
    await expect(page.locator("html")).toHaveClass(/dark/)
    await expect(page.locator("head #assembly-theme-bootstrap")).toHaveAttribute("src", "/theme-bootstrap.js")
    // The landing page is dark-only, so it exposes no theme control at all.
    await expect(page.getByRole("button", { name: /Switch to (light|dark) mode/ })).toHaveCount(0)

    const themeToggles = await page.evaluate(() =>
      (window as unknown as { __assemblyThemeToggles: boolean[] }).__assemblyThemeToggles,
    )
    expect(themeToggles.length).toBeGreaterThan(0)
    expect(themeToggles.every(Boolean)).toBe(true)
  })

  test("uses the system dark preference before hydration when no theme is saved", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" })
    await page.goto("/")
    await expect(page.locator("html")).toHaveClass(/dark/)
    await expect(page.locator("head #assembly-theme-bootstrap")).toHaveCount(1)
  })

  test("landing page explains the research workflow and stays dark in a light system theme", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" })
    await page.goto("/")
    await expect(page.getByRole("heading", { name: /Let intelligence|What happens|convene many minds/i })).toBeVisible()
    const setupLink = page.getByRole("region", { name: "About Assembly Multi-Agent" })
      .getByRole("link", { name: "Set up the local workspace" })
    await expect(setupLink).toBeVisible()
    await expect(setupLink).toHaveAttribute("href", "/get-started")

    // Dark-only: the landing has no theme control and keeps its dark palette
    // even when the operating system asks for light.
    await expect(page.getByRole("button", { name: /Switch to (light|dark) mode/ })).toHaveCount(0)
    await expect(page.locator(".cin-landing")).toHaveCSS("color-scheme", "dark")

    // The floating site header reveals when the user scrolls down
    const scroller = page.locator(".assembly-app-shell .overflow-y-auto").or(page.locator(".overflow-y-auto")).first()
    await scroller.evaluate((el) => el.scrollTo({ top: 200 }))
    const cta = page.getByRole("link", { name: "Start an investigation" }).first()
    await expect(cta).toBeVisible({ timeout: 5000 })
    await cta.click()
    await expect(page).toHaveURL(/\/get-started$/)
    await expect(page.getByRole("heading", { name: /Run Assembly locally/i })).toBeVisible()
  })

  test("the public setup guide explains how to run the workspace locally", async ({ page }) => {
    await page.goto("/get-started")
    await expect(page.getByRole("heading", { name: /Run Assembly locally/i })).toBeVisible()
    await expect(page.getByText("git clone https://github.com/anubhab7105/Assembly.git")).toBeVisible()
    await expect(page.getByText("./start_assembly.sh")).toBeVisible()
    await expect(page.getByText(".\\start_assembly.bat")).toBeVisible()
    await expect(page.getByRole("link", { name: /Open the Assembly repository/i })).toHaveAttribute("href", "https://github.com/anubhab7105/Assembly")
  })

  test("New Investigation opens the composer, not the landing page", async ({ page }) => {
    await page.goto("/executions")
    await page.getByRole("button", { name: /New chat/i }).click()
    await expect(page).toHaveURL(/\/chat$/)
    await expect(page.locator("#research-question")).toBeVisible()
  })

  test("1. Setup flow with test keys and verify zero leakage", async ({ page }) => {
    await page.goto("/settings")
    await unlockVault(page)

    const geminiCard = page.getByTestId("provider-card-gemini")
    await geminiCard.locator('input[type="password"]').fill(CANARY_KEY)
    await geminiCard.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
    await expect(geminiCard.getByText("Valid")).toBeVisible({ timeout: 10000 }).catch(() => {})

    for (const log of consoleLogs) {
      expect(log).not.toContain(CANARY_KEY)
    }
    const lsKeys = await page.evaluate(() => JSON.stringify(window.localStorage))
    expect(lsKeys).not.toContain(CANARY_KEY)
  })

  test("2. Model picker drives a stateless run", async ({ page }) => {
    // Keys first: the picker counts keyed providers only (N-05).
    await page.goto("/settings")
    await unlockVault(page)
    for (const provider of ["groq", "openrouter"]) {
      const card = page.getByTestId(`provider-card-${provider}`)
      await card.locator('input[type="password"]').fill(CANARY_KEY)
      await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
      await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, {
        timeout: 10000,
      })
    }

    // Stay in the same document so the in-memory unlocked vault remains active.
    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect(page).toHaveURL(/\/chat/)

    // Advanced model controls are intentionally tucked into a dialog.
    await page.getByRole("button", { name: /Open model and role settings/i }).click()
    await expect(page.getByRole("dialog")).toBeVisible()
    // Catalog-backed picker renders checkboxes grouped by provider/family.
    await expect(page.getByTestId("model-picker")).toBeVisible()
    await expect(page.getByTestId("picker-gate-chip")).toContainText("2 families ready")
    const picker = page.getByTestId("model-picker")
    await picker.locator("label").filter({ hasText: "openai/gpt-oss-20b" }).click()
    await picker.locator("label").filter({ hasText: "google/gemma-4-26b-a4b-it:free" }).click()
    await expect(page.getByTestId("picker-gate-chip")).toContainText("2 families")

    // Optional per-role pin.
    await page.getByRole("button", { name: /Apply pin/i }).click()
    await page.getByRole("button", { name: /Done/i }).click()

    await page.locator("#research-question").fill("Will quantum computing win?")
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect(page).toHaveURL(/\/executions\?id=local-.+/)
    await expect(page.getByRole("heading", { name: /Research Team/i })).toBeVisible()
    // N-04: chip carries the capped server label, not a default.
    await expect(page.getByText("Confidence: Moderate")).toBeVisible()
    // N-07: frozen post-run summary instead of forming-state.
    await expect(page.getByTestId("run-summary-strip")).toContainText("2 agents")
  })

  test("rechecks availability after a cached quota cooldown block", async ({ page }) => {
    let preflightAttempts = 0
    await page.route("**/api/preflight", async route => {
      preflightAttempts += 1
      if (preflightAttempts === 1) {
        await route.fulfill({
          json: {
            feasible: false,
            explanation: "Provider quota cooldowns leave fewer than two usable model families.",
            diversity: {
              level: "BLOCKED",
              families_ready: ["gpt-oss"],
              families_count: 1,
              providers_count: 1,
              roles_ready: ["critic", "solver"],
              reasons: ["Provider quota cooldowns leave fewer than two usable model families."],
            },
          },
        })
        return
      }
      await route.fulfill({ json: { feasible: true, explanation: "Capacity recovered." } })
    })

    await page.goto("/settings")
    await unlockVault(page)
    for (const provider of ["groq", "openrouter"]) {
      const card = page.getByTestId(`provider-card-${provider}`)
      await card.locator('input[type="password"]').fill(CANARY_KEY)
      await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
      await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, {
        timeout: 10000,
      })
    }

    // Keep the same document so the unlocked vault remains available.
    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe("/chat")
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready")

    await page.locator("#research-question").fill("Can the capacity check recover after a quota cooldown?")
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect(page.getByText(/Not feasible: Provider quota cooldowns/i)).toBeVisible()
    await expect(page.getByTestId("retry-preflight")).toBeVisible()

    await page.getByTestId("retry-preflight").click()
    await expect(page.getByTestId("retry-preflight")).toHaveCount(0)
    await expect(page.getByRole("button", { name: /Start run/i })).toBeEnabled()
    await page.getByRole("button", { name: /Start run/i }).click()

    await expect.poll(() => new URL(page.url()).searchParams.get("id")).toMatch(/^local-/)
    expect(preflightAttempts).toBe(2)
  })

  test("3. History export/import round-trips without server storage", async ({ page }) => {
    await page.goto("/chat")

    // The workspace sidebar exports the local run history as JSON. A cold dev
    // compile can lag the first paint, so allow for that.
    await expect(page.getByRole("button", { name: "Export" })).toBeVisible({ timeout: 15000 })

    // Import lives with the full history list, not in the composer.
    await page.goto("/history")
    await expect(page.getByLabel("Import Assembly history JSON")).toHaveCount(1)
    await expect(page.getByRole("button", { name: /^Import/ }).first()).toBeVisible()
  })


  test("supported attachments show a removable chip before a run", async ({ page }) => {
    await page.goto("/chat")

    await page.locator('input[aria-label="Choose investigation attachments"]').setInputFiles({
      name: "analysis-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Context for the next investigation."),
    })

    await expect(page.locator('[aria-label="Selected attachments"]')).toContainText("analysis-notes.txt")
    await expect(page.locator('[aria-label="Selected attachments"]')).toContainText("1 KB")
    const remove = page.getByRole("button", { name: "Remove analysis-notes.txt" })
    await expect(remove).toBeVisible()
    await remove.click()
    await expect(page.locator('[aria-label="Selected attachments"]')).toHaveCount(0)
  })

  test("unsupported attachment types produce a clear validation error", async ({ page }) => {
    await page.goto("/chat")

    await page.locator('input[aria-label="Choose investigation attachments"]').setInputFiles({
      name: "scan.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.7 not supported by v1"),
    })

    await expect(page.locator("#question-status")).toContainText("unsupported type")
    await expect(page.locator('[aria-label="Selected attachments"]')).toHaveCount(0)
  })

  test("each application route exposes exactly one primary main landmark", async ({ page }) => {
    for (const route of ["/", "/chat", "/settings", "/executions"]) {
      await page.goto(route)

      await expect(page.getByRole("main")).toHaveCount(1)
      await expect(page.locator("#main-content")).toHaveJSProperty("tagName", "MAIN")
    }
  })

  test("announces offline status politely and removes it after reconnecting", async ({
    page,
    context,
  }) => {
    const offlineMessage = "You are currently offline. Some features may not work."
    const offlineStatus = page.getByRole("status")
    const offlineBanner = page.getByTestId("offline-banner")

    await page.goto("/")
    await expect(offlineStatus).toBeEmpty()
    await expect(offlineBanner).toHaveCount(0)

    await context.setOffline(true)
    try {
      await expect(offlineStatus).toHaveText(offlineMessage)
      await expect(offlineStatus).toHaveAttribute("aria-live", "polite")
      await expect(offlineBanner).toHaveText(offlineMessage)
      await expect(offlineBanner).toBeVisible()
      await expect(page.getByRole("alert").filter({ hasText: offlineMessage })).toHaveCount(0)
    } finally {
      await context.setOffline(false)
    }

    await expect(offlineStatus).toBeEmpty()
    await expect(offlineBanner).toHaveCount(0)
  })

  test("mobile navigation traps focus, closes on Escape, and restores its trigger", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto("/settings")

    // The modal makes the page background inert, so use a DOM locator
    // to inspect the trigger's expanded state while the dialog is open.
    const trigger = page.locator('button[aria-label="Open menu"]')
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).not.toHaveAttribute("aria-controls")
    await trigger.click()

    const dialog = page.getByRole("dialog", { name: "Navigation menu" })
    await expect(dialog).toBeVisible()
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(trigger).toHaveAttribute("aria-controls", "mobile-menu")
    await expect(dialog.locator("#mobile-menu")).toHaveCount(1)
    await expect.poll(() =>
      dialog.locator("#mobile-menu").evaluate((menu) => menu.contains(document.activeElement)),
    ).toBe(true)

    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press("Tab")
      await expect(dialog.locator(":focus")).toBeVisible()
    }

    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await expect(trigger).toBeFocused()
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).not.toHaveAttribute("aria-controls")
  })

  test("catalog retry refreshes saved-key model readiness", async ({ page }) => {
    let catalogUnavailable = false
    await page.route("**/api/catalog", async (route) => {
      if (catalogUnavailable) {
        await route.fulfill({ status: 503, json: { detail: "Temporary catalog failure" } })
        return
      }
      await route.fallback()
    })

    await page.goto("/settings")
    await unlockVault(page)
    for (const provider of ["groq", "openrouter"]) {
      const card = page.getByTestId(`provider-card-${provider}`)
      await card.locator('input[type="password"]').fill(CANARY_KEY)
      await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
      await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, {
        timeout: 10000,
      })
    }

    catalogUnavailable = true
    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect(page.getByTestId("server-unreachable-banner")).toBeVisible()
    // Keep the mock unavailable until the UI has exposed Retry, so concurrent
    // focus/visibility refreshes cannot consume a one-shot failure first.
    catalogUnavailable = false
    await page.getByTestId("server-unreachable-banner").getByRole("button", { name: "Retry" }).click()

    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready", {
      timeout: 15000,
    })
    await expect(page.getByTestId("server-unreachable-banner")).toHaveCount(0)
  })

  test("blocks launch when a selected model loses verified availability", async ({ page }) => {
    await page.clock.install()
    let keyTestRequests = 0
    let rateLimitedProvider: string | null = null
    let unavailableProvider: string | null = null
    const modelsByProvider: Record<string, string[]> = {
      gemini: ["gemini-3.8-flash"],
      groq: ["openai/gpt-oss-20b"],
      openrouter: ["google/gemma-4-26b-a4b-it:free"],
    }
    await page.route("**/api/keys/test", async (route) => {
      keyTestRequests += 1
      const body = route.request().postDataJSON() as { provider?: string } | null
      const provider = body?.provider ?? "groq"
      if (provider === rateLimitedProvider) {
        await route.fulfill({
          json: {
            provider,
            valid: true,
            rate_limited: true,
            message: "Too many test attempts; wait and retry.",
          },
        })
        return
      }
      const availableModels = provider === unavailableProvider ? [] : modelsByProvider[provider] ?? []
      const allProviderModels = modelsByProvider[provider] ?? []
      await route.fulfill({
        json: {
          provider,
          valid: true,
          rate_limited: false,
          available_models: availableModels,
          verification: {
            checked_at: new Date().toISOString(),
            provider_enabled: true,
            model_catalog_checked: true,
            models: allProviderModels.map((id) => ({
              id,
              available: availableModels.includes(id),
            })),
            observed_quotas: [],
            unverified_fields: [],
            quota_metadata_ready: true,
            quota_metadata_issue: null,
            note: "E2E fixture: provider key and model availability verified.",
          },
        },
      })
    })

    await page.goto("/settings")
    await unlockVault(page)
    for (const provider of ["gemini", "groq", "openrouter"]) {
      const card = page.getByTestId(`provider-card-${provider}`)
      await card.locator('input[type="password"]').fill(CANARY_KEY)
      await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
      await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, {
        timeout: 10000,
      })
    }

    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect(page.getByTestId("diversity-chip")).toContainText("3 families ready", {
      timeout: 15000,
    })
    // Keep the launch control enabled by content so the availability gate is
    // the only reason it becomes disabled during this scenario.
    await page.locator("#research-question").fill(
      "Can the picker recover when a selected model becomes unavailable?",
    )
    await page.getByRole("button", { name: /Open model and role settings/i }).click()
    const picker = page.getByTestId("model-picker")
    for (const modelId of Object.values(modelsByProvider).flat()) {
      await picker.locator("label").filter({ hasText: modelId }).click()
    }
    await expect(page.getByTestId("diversity-chip")).toContainText("3 families ready")

    const requestsBeforeFocus = keyTestRequests
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    })
    await page.clock.fastForward(300)
    expect(keyTestRequests).toBe(requestsBeforeFocus)

    // A visible-tab focus/visibility burst should make one provider-check pass.
    // A rate-limited answer must retain the last verified state for the same key.
    rateLimitedProvider = "groq"
    await page.clock.fastForward(60_001)
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    })
    await page.clock.fastForward(300)
    await expect.poll(() => keyTestRequests).toBe(requestsBeforeFocus + 3)
    await expect(page.getByTestId("diversity-chip")).toContainText("3 families ready")

    unavailableProvider = "gemini"
    // Trigger midway through the throttle interval. The refresh must be
    // deferred, not discarded, and retain Groq's positive result when Groq
    // returns a transient rate-limit response in that same pass.
    await page.clock.fastForward(30_000)
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    })
    await page.clock.fastForward(300)
    expect(keyTestRequests).toBe(requestsBeforeFocus + 3)
    await page.clock.fastForward(30_000)
    await expect.poll(() => keyTestRequests).toBe(requestsBeforeFocus + 6)
    await expect(page.getByTestId("diversity-chip")).toContainText(
      /Selected model "gemini-3\.8-flash" is not verified as available/,
      { timeout: 15000 },
    )
    const groqModel = picker.getByRole("checkbox", { name: /openai\/gpt-oss-20b/ })
    await expect(groqModel).toBeChecked()
    await expect(groqModel).toBeEnabled()
    await page.getByRole("button", { name: /Done/i }).click()
    await expect(page.getByRole("button", { name: /Start run/i })).toBeDisabled()

    // A stale selected checkbox remains actionable so the user can remove it.
    await page.getByRole("button", { name: /Open model and role settings/i }).click()
    await picker.locator("label").filter({ hasText: "gemini-3.8-flash" }).click()
    await page.getByRole("button", { name: /Done/i }).click()
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready")
    await expect(groqModel).toBeChecked()
    await expect(page.getByRole("button", { name: /Start run/i })).toBeEnabled()
  })

  test("blocks an unavailable role pin in Auto mode and allows removing it", async ({ page }) => {
    await page.clock.install()
    let unavailableProvider: string | null = null
    const modelsByProvider: Record<string, string[]> = {
      gemini: ["gemini-3.8-flash"],
      groq: ["openai/gpt-oss-20b"],
      openrouter: ["google/gemma-4-26b-a4b-it:free"],
    }
    await page.route("**/api/keys/test", async (route) => {
      const body = route.request().postDataJSON() as { provider?: string } | null
      const provider = body?.provider ?? "groq"
      const allModels = modelsByProvider[provider] ?? []
      const available = provider === unavailableProvider ? [] : allModels
      await route.fulfill({
        json: {
          provider, valid: true, rate_limited: false, available_models: available,
          verification: {
            checked_at: new Date().toISOString(), provider_enabled: true,
            model_catalog_checked: true,
            models: allModels.map((id) => ({ id, available: available.includes(id) })),
            observed_quotas: [], unverified_fields: [], quota_metadata_ready: true,
            quota_metadata_issue: null, note: "E2E fixture: provider key and model availability verified.",
          },
        },
      })
    })

    await page.goto("/settings")
    await unlockVault(page)
    for (const provider of ["gemini", "groq", "openrouter"]) {
      const card = page.getByTestId(`provider-card-${provider}`)
      await card.locator('input[type="password"]').fill(CANARY_KEY)
      await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
      await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, { timeout: 10000 })
    }

    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect(page.getByTestId("diversity-chip")).toContainText("3 families ready", { timeout: 15000 })
    await page.locator("#research-question").fill("Can Auto mode block an unavailable pinned model?")
    await page.getByRole("button", { name: /Open model and role settings/i }).click()
    const picker = page.getByTestId("model-picker")
    const pinSelect = picker.getByRole("combobox", { name: "Pin model" })
    await pinSelect.selectOption("gemini-3.8-flash")
    await picker.getByRole("button", { name: "Apply pin" }).click()
    await page.getByRole("button", { name: /Done/i }).click()
    await expect(page.getByRole("button", { name: /Start run/i })).toBeEnabled()

    unavailableProvider = "gemini"
    await page.clock.fastForward(60_001)
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    })
    await page.clock.fastForward(300)
    await expect(page.getByTestId("diversity-chip")).toContainText(
      /Pinned model "gemini-3\.8-flash" for role "critic" is not verified as available/,
      { timeout: 15000 },
    )
    await expect(page.getByRole("button", { name: /Start run/i })).toBeDisabled()

    await page.getByRole("button", { name: /Open model and role settings/i }).click()
    const updatedPin = page.getByTestId("model-picker").getByRole("combobox", { name: "Pin model" })
    await updatedPin.selectOption("")
    await page.getByTestId("model-picker").getByRole("button", { name: "Apply pin" }).click()
    await page.getByRole("button", { name: /Done/i }).click()
    await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready")
    await expect(page.getByRole("button", { name: /Start run/i })).toBeEnabled()
  })

  test("chat loads directly without blocking privacy modal dialogs", async ({ page }) => {
    await page.goto("/chat")
    const dialog = page.getByRole("dialog", { name: "Privacy notice" })
    await expect(dialog).toBeHidden()
    await expect(page.locator("#research-question")).toBeAttached()
  })
})
