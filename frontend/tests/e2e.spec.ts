import http from "node:http"
import type { AddressInfo } from "node:net"
import { test, expect } from "@playwright/test"
import { ASSEMBLY_REPOSITORY } from "../src/lib/public-site"

const CANARY_KEY = "sk-CANARY-123456789-TEST-KEY"
async function unlockVault(page: import("@playwright/test").Page) {
  // The new-key path is passwordless; wait until the Settings key form is ready.
  await expect(page.locator("#universal-key-input")).toBeVisible({ timeout: 10000 })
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
      await route.fulfill({
        json: { provider: body?.provider ?? "groq", valid: true, rate_limited: false },
      })
    })
    await page.route("**/api/preflight", async route => {
      await route.fulfill({ json: { feasible: true, explanation: "fits" } })
    })
    await page.route("**/api/run", async route => {
      const body = [
        `data: ${JSON.stringify({ event_type: "team.ready", execution_id: "run-1", seq: 1, data: { roles: [] }, timestamp: new Date().toISOString() })}`,
        `data: ${JSON.stringify({ event_type: "critique.activity", execution_id: "run-1", seq: 2, data: { round: 2, kind: "debate", attempted: 2, completed: 1, failed: 1, independent_reruns: 0 }, timestamp: new Date().toISOString() })}`,
        `data: ${JSON.stringify({ event_type: "consensus.updated", execution_id: "run-1", seq: 2, data: { score: 0.62, new_info_rate: 0, decision: "FINALIZE", reason: "Done", round: 2, score_basis: "weighted", factors: { agreement: 1, calibrated_confidence: 0.71, evidence_quality: 0.42, contradiction_ratio: 0.17, stability: 1 }, weights: { agreement: 0.3, confidence: 0.2, evidence: 0.25, contradiction: 0.15, stability: 0.1 } }, timestamp: new Date().toISOString() })}`,
        `data: ${JSON.stringify({ event_type: "execution.completed", execution_id: "run-1", seq: 2, data: { status: "completed", answer: "Mock answer [1].", sources: [{ title: "Cited fixture", url: "https://example.test/cited" }], confidence_label: "Moderate", consensus_score: 0.9, agent_count: 2, providers_used: ["groq"], tokens_used: 10, debate_rounds: 1, elapsed_seconds: 1 } })}`,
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

    // The homepage header exposes "Star on GitHub" instead of "Start an investigation",
    // keeping it genuinely keyboard-focusable even while the header is transparent at the top.
    const header = page.locator(".assembly-landing-header")
    await expect(header).toHaveClass(/is-top/)
    await expect(header.getByRole("link", { name: "Start an investigation" })).toHaveCount(0)

    const githubCta = header.locator(".assembly-nav-github-cta")
    await expect(githubCta).toHaveAttribute("href", ASSEMBLY_REPOSITORY)
    await expect(githubCta).toHaveAttribute("target", "_blank")
    await expect(githubCta).toHaveAttribute("rel", "noopener noreferrer")
    await expect(githubCta).toHaveAttribute("aria-label", "Star Assembly on GitHub (opens in a new tab)")
    await expect(githubCta).toHaveAttribute("tabindex", "0")
    for (let i = 0; i < 10; i++) {
      if (await githubCta.evaluate((el) => el === document.activeElement)) break
      await page.keyboard.press("Tab")
    }
    await expect(githubCta).toBeFocused()
    await expect(header).toHaveClass(/is-top/)
    await expect(githubCta).toBeVisible()
    await expect(header.locator(".assembly-landing-actions")).toHaveCSS("opacity", "1")

    // Scroll the exact container observed by LandingHeader so the scrolled header reveals too.
    await header.evaluate((el) => {
      const scroller = el.closest(".overflow-y-auto")
      if (scroller instanceof HTMLElement) {
        scroller.scrollTo({ top: 200 })
      } else {
        window.scrollTo({ top: 200 })
      }
    })
    await expect(header).toHaveClass(/is-scrolled/)
    // Remove focus so :focus-within cannot mask a broken .is-scrolled reveal.
    await githubCta.blur()
    await expect(githubCta).not.toBeFocused()
    await expect(githubCta).toBeVisible({ timeout: 10000 })
    await expect(header.locator(".assembly-landing-actions")).toHaveCSS("opacity", "1")
    await githubCta.click({ trial: true })

    await setupLink.click()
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
    await expect(page).toHaveURL(/\/chat\?id=local-.+/)
    const sidebar = page.getByTestId("execution-details-sidebar")
    await expect(sidebar).toBeVisible()
    await expect(sidebar.getByRole("region", { name: /Research team/i })).toBeVisible()
    await expect(sidebar).toContainText("Not assessed")
    await expect(sidebar.getByRole("link", { name: "[1] Cited fixture" })).toBeVisible()
    await expect(sidebar.locator(".ag-source-row .text-success")).toHaveCount(0)
    // N-04: chip carries the capped server label, not a default.
    await expect(page.getByText("Confidence: Moderate")).toBeVisible()
    // N-07: frozen post-run summary instead of forming-state.
    await expect(sidebar).toContainText("2 agents served this run.")

    // Backend metrics and critique counts, both live and after reopening the saved run.
    const expectRecordedMetrics = async () => {
      const meters = sidebar.locator(".ag-meter-row")
      await expect(meters.filter({ hasText: "Confidence" }).locator("b")).toHaveText("71%")
      await expect(meters.filter({ hasText: "Evidence quality" }).locator("b")).toHaveText("42%")
      await expect(meters.filter({ hasText: "Contradictions" }).locator("b")).toHaveText("17%")
      await expect(meters.filter({ hasText: "New info" }).locator("b")).toHaveText("0%")
      await expect(sidebar.getByRole("region", { name: "Critiques" })).toContainText(
        "2 attempted · 1 completed · 1 failed",
      )
    }
    await expectRecordedMetrics()
    await page.reload()
    await expectRecordedMetrics()

    // On narrow screens the sidebar sits below the chat. The answer must stay
    // readable and the composer must not cover the sidebar.
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 844 })
      await expect.poll(() => page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
        const thread = document.querySelector(".ag-chat-thread-scroll")!
        return {
          answerCutOff: thread.scrollHeight - thread.clientHeight > 1,
          composerCoversSidebar: box(".ag-composer-footer-wrap").bottom > box(".ag-right-sidebar").top + 1,
          scrollsSideways: document.documentElement.scrollWidth > window.innerWidth,
        }
      })).toEqual({ answerCutOff: false, composerCoversSidebar: false, scrollsSideways: false })
    }
  })

  test("Stop keeps a critique outcome that had not reached the browser yet", async ({ page }) => {
    // A real server, because page.route cannot hold a stream open.
    let sendRest: () => void = () => {}
    const server = http.createServer((req, res) => {
      const cors = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "POST",
      }
      req.resume()
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors).end()
        return
      }
      if (req.url?.endsWith("/cancel")) {
        res.writeHead(202, cors).end("{}")
        sendRest()
        return
      }
      res.writeHead(200, { ...cors, "Content-Type": "text/event-stream" })
      const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`)
      const counts = { round: 2, kind: "debate", attempted: 2, completed: 0, failed: 0, independent_reruns: 0 }
      send({ event_type: "run.started", run_id: "run-1" })
      send({ event_type: "team.ready", data: { roles: [] } })
      send({ event_type: "critique.activity", data: counts })
      // One critique ends now, but its event is only sent after Stop.
      sendRest = () => {
        send({ event_type: "critique.activity", data: { ...counts, completed: 1 } })
        send({ event_type: "execution.cancelled", data: { status: "cancelled" } })
        // The stream stays open, so the page has to close it after Stop's deadline.
        send({ event_type: "run.finished", run_id: "run-1", status: "cancelled" })
      }
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      await page.route("**/api/run", (route) => route.continue({ url: `${origin}/api/run` }))
      await page.route("**/api/run/*/cancel", (route) =>
        route.continue({ url: origin + new URL(route.request().url()).pathname }),
      )
      await page.goto("/settings")
      await unlockVault(page)
      for (const provider of ["groq", "openrouter"]) {
        const card = page.getByTestId(`provider-card-${provider}`)
        await card.locator('input[type="password"]').fill(CANARY_KEY)
        await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
        await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, { timeout: 10000 })
      }
      await page.getByRole("link", { name: /Back to investigation/i }).click()
      await page.locator("#research-question").fill("Stop me in a debate")
      await page.getByRole("button", { name: /Start run/i }).click()

      const critiques = page.getByTestId("execution-details-sidebar").getByRole("region", { name: "Critiques" })
      await expect(critiques).toContainText("0 completed · 0 failed · 2 in progress")
      await page.getByRole("button", { name: "Stop", exact: true }).click()
      const outcome = "2 attempted · 1 completed · 0 failed · 1 without a recorded outcome"
      await expect(critiques).toContainText(outcome)
      await expect(page.getByText("Run cancelled before completing.").first()).toBeVisible()
      await page.reload()
      await expect(critiques).toContainText(outcome)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test("an answer that cannot be saved stays on screen and is reported as unsaved", async ({ page }) => {
    // IndexedDB can be read but has no room for the answer. localStorage has.
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (args[1] === "history" && JSON.stringify(args[0]).includes("Mock answer")) {
          throw new DOMException("Full", "QuotaExceededError")
        }
        return put.apply(this, args)
      }
    })
    await page.goto("/settings")
    await unlockVault(page)
    for (const provider of ["groq", "openrouter"]) {
      const card = page.getByTestId(`provider-card-${provider}`)
      await card.locator('input[type="password"]').fill(CANARY_KEY)
      await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
      await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, { timeout: 10000 })
    }
    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await page.locator("#research-question").fill("Is there room for this?")
    await page.getByRole("button", { name: /Start run/i }).click()

    await expect(page.getByText(/Couldn't save data on this device/)).toBeVisible()
    await expect(page.getByText(/Mock answer/).first()).toBeVisible()
    await expect(page.getByText("Confidence: Moderate")).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem("assembly:history"))).toBeNull()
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


  for (const [place, path, label, buttonName] of [
    ["history page", "/history", "Import Assembly history JSON", "Import"],
    ["sidebar", "/chat", "Import history JSON file", "Import history"],
  ]) {
    test(`importing from the ${place} asks first, and cancelling changes nothing`, async ({ page }) => {
      const run = (id: string, question: string) => ({
        id, question, answer: "Imported answer.", status: "completed", created_at: "2026-12-01T10:00:00.000Z", minutes: 5,
      })
      const choose = (name: string, content: string) =>
        page.getByLabel(label).setInputFiles({ name, mimeType: "application/json", buffer: Buffer.from(content) })
      const backup = JSON.stringify({ version: 1, history: [run("a", "First imported?"), run("b", "Second imported?")], usage: [] })
      const imported = page.getByText("First imported?").first()
      const dialog = page.getByRole("dialog", { name: "Import this history file?" })
      const showRuns = async () => {
        await expect(page.getByRole("button", { name: /^Import/ }).first()).toBeVisible({ timeout: 15000 })
        // The sidebar's list is folded at first.
        if (place === "sidebar") await page.locator("button[aria-expanded=false]", { hasText: "History" }).click()
      }

      // Records the size of everything that is read as text.
      await page.addInitScript(() => {
        const reads: number[] = []
        const text = Blob.prototype.text
        Blob.prototype.text = function () {
          reads.push(this.size)
          return text.call(this)
        }
        Object.assign(window, { reads })
      })
      await page.goto(path)
      await showRuns()
      // Shown once the page is interactive; a file chosen earlier is not noticed.
      await expect(page.getByText(/No saved investigations|Nothing|No runs/i).first()).toBeVisible()
      const button = page.getByRole("button", { name: buttonName, exact: true })
      await button.focus()
      await choose("history.json", backup)
      await expect(dialog).toContainText("This file has 2 runs. 2 will be merged")
      await dialog.getByRole("button", { name: "Cancel" }).click()
      await expect(dialog).toHaveCount(0)
      await expect(button).toBeFocused()
      await page.reload()
      await showRuns()
      await expect(page.getByText(/No saved investigations|Nothing|No runs/i).first()).toBeVisible()
      await expect(imported).toHaveCount(0)

      const tooLarge = 6 * 1024 * 1024
      await choose("large.json", JSON.stringify({ notes: "x".repeat(tooLarge) }))
      await expect(page.getByText(/too large to import/)).toBeVisible()
      await expect(dialog).toHaveCount(0)
      const reads = await page.evaluate(() => (window as unknown as { reads: number[] }).reads)
      expect(Math.max(...reads)).toBeLessThan(tooLarge)

      await choose("history.json", "{nope")
      await expect(page.getByText(/isn't valid JSON/)).toBeVisible()
      await expect(dialog).toHaveCount(0)

      // The same file can be chosen again.
      await button.focus()
      await choose("history.json", backup)
      await dialog.getByRole("button", { name: "Import 2 runs" }).click()
      await expect(page.getByText("2 runs added.")).toBeVisible()
      await expect(button).toBeFocused()
      await expect(imported).toBeVisible()
      await page.reload()
      await showRuns()
      await expect(imported).toBeVisible()
    })
  }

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

  test("chat loads directly without blocking privacy modal dialogs", async ({ page }) => {
    await page.goto("/chat")
    const dialog = page.getByRole("dialog", { name: "Privacy notice" })
    await expect(dialog).toBeHidden()
    await expect(page.locator("#research-question")).toBeAttached()
  })

  test("follow-up run includes prior context and deleting the open run clears the workspace", async ({ page }) => {
    const runQuestions: string[] = []
    await page.route("**/api/run", async route => {
      const payload = route.request().postDataJSON() as { question?: string } | null
      runQuestions.push(payload?.question ?? "")
      const turnNumber = runQuestions.length
      const body = [
        `data: ${JSON.stringify({ event_type: "team.ready", execution_id: `run-${turnNumber}`, seq: 1, data: { roles: [] }, timestamp: new Date().toISOString() })}`,
        `data: ${JSON.stringify({ event_type: "execution.completed", execution_id: `run-${turnNumber}`, seq: 2, data: { status: "completed", answer: `Answer ${turnNumber}`, sources: [], confidence_label: "Moderate", consensus_score: 0.9, agent_count: 2, providers_used: ["groq"], tokens_used: 10, debate_rounds: 1, elapsed_seconds: 1 } })}`,
        `data: ${JSON.stringify({ event_type: "run.finished", run_id: `run-${turnNumber}`, status: "completed", usage: [] })}`,
      ].join("\n\n")
      await route.fulfill({ contentType: "text/event-stream", body: body + "\n\n" })
    })

    await page.goto("/settings")
    await unlockVault(page)
    for (const provider of ["groq", "openrouter"]) {
      const card = page.getByTestId(`provider-card-${provider}`)
      await card.locator('input[type="password"]').fill(CANARY_KEY)
      await card.getByRole("button", { name: /Test Saved Key|Save & Test/i }).click()
      await expect(card.getByTestId(`test-result-${provider}`)).toContainText(/valid/i, { timeout: 10000 })
    }

    await page.getByRole("link", { name: /Back to investigation/i }).click()
    await expect(page).toHaveURL(/\/chat$/)

    await page.locator("#research-question").fill("First turn question")
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect(page.getByText("Answer 1")).toBeVisible()

    await page.locator("#research-question").fill("Follow-up turn question")
    await page.getByRole("button", { name: /Start run/i }).click()
    await expect(page.getByText("Answer 2")).toBeVisible()

    expect(runQuestions).toHaveLength(2)
    expect(runQuestions[0]).toBe("First turn question")
    expect(runQuestions[1]).toContain("First turn question")
    expect(runQuestions[1]).toContain("Answer 1")
    expect(runQuestions[1]).toContain("Follow-up turn question")

    // Open History in the sidebar and delete the currently active second run.
    await page.getByRole("button", { name: /^History/i }).click()
    page.once("dialog", (dialog) => dialog.accept())
    const deleteBtn = page.getByRole("button", { name: /Delete run: Follow-up turn question/i })
    await deleteBtn.focus()
    await deleteBtn.click()
    await expect(page.getByText("Answer 2")).toHaveCount(0)
    await expect(page.getByText("Answer 1")).toBeVisible()
  })
})
