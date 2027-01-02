import { test, expect, type Page } from "@playwright/test"

// Issue #253: outdated quota limits can be used for one investigation, after the user accepted
// them. The backend is mocked, and it answers like the real one: it only lists what was accepted.
const DATE = "2026-12-06"
const FIELD = "stale_quota_override_provider_ids"
const KEYS = { groq: "gsk-CANARY-STALE-01", gemini: "AIza-CANARY-STALE-02", mistral: "CANARY-STALE-03" }

type Provider = Record<string, unknown> & { id: string }

function staleProvider(id: string, families: string[], changes: Record<string, unknown> = {}): Provider {
  return {
    id,
    enabled: true,
    limits_ready: false,
    limits_issue: `QUOTA METADATA STALE for provider '${id}': verified ${DATE}`,
    quota_source: `https://${id}.example.test/limits`,
    quota_last_verified: DATE,
    quota_stale_after_days: 14,
    quota_age_days: 25,
    stale_quota_overridable: true,
    key_url: "",
    models: families.map((family) => ({ id: `${id}-${family}`, family, roles: ["solver", "critic"], scope: "model" })),
    ...changes,
  }
}

const STALE = [
  staleProvider("groq", ["gpt-oss", "qwen"]),
  staleProvider("gemini", ["gemini"]),
  // Old too, but its limits are unknown.
  staleProvider("mistral", ["mistral"], { stale_quota_overridable: false }),
]
const FRESH = STALE.map((provider) => ({ ...provider, limits_ready: provider.id !== "mistral", limits_issue: null, stale_quota_overridable: false }))
const BLOCKED = { level: "BLOCKED", families_ready: [], families_count: 0, providers_count: 0, roles_ready: [], reasons: ["Quota metadata excluded — stale: groq, gemini."] }

/** Writes the browser's saved keys, like another tab would. */
async function saveKeys(page: Page, keys: Record<string, string>) {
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

/** Mocks the backend and opens the chat with saved keys. Returns what the page sent. */
async function openChat(page: Page, { providers = STALE, preflight = { feasible: true } as Record<string, unknown> } = {}) {
  const sent = { preflight: [] as Record<string, unknown>[], run: [] as Record<string, unknown>[], catalogs: 0, providers, answer: preflight }
  await page.route("**/api/catalog", async (route) => {
    sent.catalogs += 1
    await route.fulfill({ json: { providers: sent.providers, families: [] } })
  })
  await page.route("**/api/keys/test", (route) => route.fulfill({ json: { provider: "groq", valid: true, rate_limited: false } }))
  await page.route("**/api/preflight", async (route) => {
    sent.preflight.push(route.request().postDataJSON())
    await route.fulfill({ json: sent.answer })
  })
  await page.route("**/api/run", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>
    sent.run.push(body)
    const accepted = (body[FIELD] as string[] | undefined) ?? []
    const events = [
      { event_type: "run.started", run_id: "run-1", stale_quota: accepted.map((id) => ({ provider_id: id, quota_last_verified: DATE })) },
      { event_type: "team.ready", data: { roles: [] } },
      { event_type: "execution.completed", data: { status: "completed", answer: `Answer ${sent.run.length}.`, sources: [], warnings: accepted.length ? ["Outdated quota limits were accepted."] : [] } },
      { event_type: "run.finished", run_id: "run-1", status: "completed", usage: [] },
    ]
    await route.fulfill({ contentType: "text/event-stream", body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") })
  })

  await page.goto("/settings")
  await expect(page.locator("#universal-key-input")).toBeVisible({ timeout: 15000 })
  await saveKeys(page, KEYS)
  await page.goto("/chat")
  await expect(page.getByTestId("diversity-chip")).toBeVisible({ timeout: 15000 })
  return sent
}

const offer = (page: Page) => page.getByRole("button", { name: "Use last-known quota metadata" })
const question = (page: Page) => page.locator("#research-question")
const start = (page: Page) => page.getByRole("button", { name: "Start run" })
const accepted = (page: Page) => page.getByTestId("stale-quota-accepted")
const dialog = (page: Page) => page.getByRole("dialog", { name: "Use outdated quota information?" })

async function accept(page: Page) {
  await offer(page).click()
  await dialog(page).getByRole("button", { name: "Continue once with last-known limits" }).click()
  await expect(accepted(page)).toBeVisible()
}

/** The normal policy is back: nothing is accepted, and the page asks again. */
async function expectBlocked(page: Page) {
  await expect(accepted(page)).toHaveCount(0)
  await expect(offer(page)).toBeVisible()
  await expect(page.getByTestId("diversity-chip")).toContainText("0 families ready")
  await question(page).fill("And what about owls?")
  await expect(start(page)).toBeDisabled()
}

test.describe("Outdated quota limits", () => {
  test("are used for one investigation after the user accepted them", async ({ page }) => {
    const sent = await openChat(page)
    await expectBlocked(page)
    await expect(page.getByText("The next investigation can't use groq, gemini, because the recorded quota limits are out of date.")).toBeVisible()

    // Closing the question changes nothing.
    for (const close of ["Cancel", "Close", "Escape"]) {
      await offer(page).click()
      await expect(dialog(page)).toContainText(`Last verified ${DATE} (25 days ago)`)
      await expect(dialog(page).getByRole("link", { name: "https://gemini.example.test/limits" })).toBeVisible()
      await expect(dialog(page)).not.toContainText("mistral")
      if (close === "Escape") await page.keyboard.press("Escape")
      else await dialog(page).getByRole("button", { name: close }).click()
      await expect(dialog(page)).toHaveCount(0)
      await expect(offer(page)).toBeFocused()
      await expectBlocked(page)
    }

    await accept(page)
    await expect(question(page)).toBeFocused()
    await expect(accepted(page)).toContainText(`groq (last verified ${DATE}), gemini (last verified ${DATE})`)
    await expect(page.getByTestId("diversity-chip")).toContainText("3 families ready: gemini, gpt-oss, qwen (outdated limits)")

    // The model picker allows them too, and still calls them stale.
    await page.getByRole("button", { name: "Open model and role settings" }).click()
    const picker = page.getByTestId("model-picker")
    await expect(picker.getByTestId("picker-gate-chip")).toContainText("3 families ready")
    await expect(picker).toContainText(`QUOTA METADATA STALE for provider 'groq': verified ${DATE} (accepted for the next run)`)
    await expect(picker.getByRole("checkbox", { name: /groq-gpt-oss/ })).toBeEnabled()
    await expect(picker.getByRole("checkbox", { name: /mistral-mistral/ })).toBeDisabled()
    await page.getByRole("button", { name: "Done" }).click()

    await question(page).fill("Why do hummingbirds hum?")
    await start(page).click()
    await expect(page.getByText("Answer 1.").first()).toBeVisible()
    for (const body of [...sent.preflight, ...sent.run]) expect(body[FIELD]).toEqual(["groq", "gemini"])
    expect([sent.preflight.length, sent.run.length]).toEqual([1, 1])

    // The run says so, now and after a reload, and the next one has to ask again.
    const note = page.getByTestId("stale-quota-note")
    await expect(note).toContainText(`groq (last verified ${DATE}), gemini (last verified ${DATE})`)
    await expectBlocked(page)
    await page.reload()
    await expect(note).toContainText("gemini")
    await expectBlocked(page)
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain("accepted")
  })

  test("aren't asked for or sent when the limits are fresh", async ({ page }) => {
    const sent = await openChat(page, { providers: FRESH })
    await expect(page.getByTestId("diversity-chip")).toContainText("3 families ready")
    await expect(offer(page)).toHaveCount(0)
    await question(page).fill("Why do hummingbirds hum?")
    await start(page).click()
    await expect(page.getByText("Answer 1.").first()).toBeVisible()
    for (const body of [...sent.preflight, ...sent.run]) expect(body).not.toHaveProperty(FIELD)
    await expect(page.getByTestId("stale-quota-note")).toHaveCount(0)
  })

  test("stay accepted for a smaller plan, but not once it is declined", async ({ page }) => {
    const sent = await openChat(page, { preflight: { feasible: true, feasible_tier: 3, explanation: "Only three minutes fit." } })
    const plan = page.getByRole("dialog", { name: "Use a smaller investigation plan?" })
    for (const answer of ["Cancel", "Close", "Accept 3-minute plan"]) {
      await accept(page)
      await question(page).fill("Why do hummingbirds hum?")
      await start(page).click()
      await plan.getByRole("button", { name: answer }).click()
      if (answer !== "Accept 3-minute plan") await expectBlocked(page)
    }
    await expect(page.getByText("Answer 1.").first()).toBeVisible()
    expect(sent.run).toHaveLength(1)
    expect(sent.run[0]).toMatchObject({ [FIELD]: ["groq", "gemini"], confirmed_tier: 3 })
    await expectBlocked(page)
  })

  test("are used up by a launch that doesn't start, and by a new chat", async ({ page }) => {
    const sent = await openChat(page, { preflight: { feasible: false, explanation: "The key of groq was rejected.", diversity: BLOCKED } })
    await accept(page)
    await question(page).fill("Why do hummingbirds hum?")
    await start(page).click()
    await expect(page.getByText("Not feasible: The key of groq was rejected.")).toBeVisible()
    await expectBlocked(page)

    await accept(page)
    await page.getByRole("button", { name: "Don't use them" }).click()
    await expect(question(page)).toBeFocused()
    await expectBlocked(page)

    await accept(page)
    await page.getByRole("button", { name: "New chat" }).click()
    await expectBlocked(page)

    // The backend has the last word. Its list may have changed since the page was opened.
    await page.route("**/api/preflight", (route) => route.fulfill({ status: 422, json: { code: "stale_quota_override_invalid" } }))
    const before = sent.catalogs
    await accept(page)
    await question(page).fill("Why do hummingbirds hum?")
    await start(page).click()
    await expect.poll(() => sent.catalogs).toBeGreaterThan(before)
    await expectBlocked(page)

    // Another tab replaces a key after the plan check, so the run isn't sent.
    await page.route("**/api/preflight", async (route) => {
      await saveKeys(page, { ...KEYS, groq: "gsk-CANARY-STALE-04" })
      await route.fulfill({ json: { feasible: true } })
    })
    await accept(page)
    await question(page).fill("Why do hummingbirds hum?")
    await start(page).click()
    await expect(page.getByText("Your saved keys changed before the run started.")).toBeVisible()
    await expectBlocked(page)
    expect(sent.run).toHaveLength(0)
  })

  test("aren't accepted for another chat, and a refused run doesn't claim to have used them", async ({ page }) => {
    const sent = await openChat(page)
    await accept(page)
    await question(page).fill("Why do hummingbirds hum?")
    await start(page).click()
    const note = page.getByTestId("stale-quota-note")
    await expect(note).toBeVisible()

    // The server refuses the second run before it starts.
    await page.getByRole("button", { name: "New chat" }).click()
    await page.route("**/api/run", (route) => route.fulfill({ status: 429, json: { detail: "Too many runs." } }), { times: 1 })
    await accept(page)
    await question(page).fill("Why do owls fly quietly?")
    await start(page).click()
    await expect(page.getByText("Too many runs.").first()).toBeVisible()
    await page.reload()
    await expect(page.getByText("Why do owls fly quietly?").first()).toBeVisible()
    await expect(note).toHaveCount(0)

    // Opening the first chat from the history drops what was accepted for this one.
    await accept(page)
    await page.getByRole("link", { name: "Why do hummingbirds hum?" }).click()
    await expect(note).toBeVisible()
    await expectBlocked(page)

    // A launch of one chat ends after the user accepted them for the other one.
    await accept(page)
    await question(page).fill("And what about bees?")
    for (const { opened, plan } of [
      { opened: "Why do owls fly quietly?", plan: { feasible: false, explanation: "The key of groq was rejected." } },
      { opened: "Why do hummingbirds hum?", plan: { feasible: true, feasible_tier: 3, explanation: "Only three minutes fit." } },
    ]) {
      let answer = () => {}
      const waiting = new Promise<void>((resolve) => { answer = resolve })
      await page.route("**/api/preflight", async (route) => {
        await waiting
        await route.fulfill({ json: plan })
      }, { times: 1 })
      await start(page).click()
      await page.getByRole("link", { name: opened }).click()
      await expect(accepted(page)).toHaveCount(0)
      await accept(page)
      answer()
      if (plan.feasible) {
        const smaller = page.getByRole("dialog", { name: "Use a smaller investigation plan?" })
        await smaller.getByRole("button", { name: "Cancel" }).click()
        await expect(smaller).toHaveCount(0)
      } else {
        await expect(page.getByText("Not feasible: The key of groq was rejected.")).toBeVisible()
      }
      await expect(accepted(page)).toBeVisible()
      await expect(start(page)).toBeEnabled()
    }
    expect(sent.run).toHaveLength(1)
  })

  test("can be accepted when they expired while the page was open", async ({ page }) => {
    const sent = await openChat(page, { providers: FRESH, preflight: { feasible: false, explanation: "No family is ready.", diversity: BLOCKED } })
    await expect(page.getByTestId("diversity-chip")).toContainText("3 families ready")
    sent.providers = STALE
    await question(page).fill("Why do hummingbirds hum?")
    await start(page).click()
    await expect(offer(page)).toBeVisible()
    sent.answer = { feasible: true }
    await accept(page)
    await start(page).click()
    await expect(page.getByText("Answer 1.").first()).toBeVisible()
    expect(sent.run[0][FIELD]).toEqual(["groq", "gemini"])
  })

  for (const choice of [
    { name: "selected", selected: ["groq-gpt-oss", "groq-qwen", "gemini-gemini"], pins: {} },
    { name: "pinned", selected: [], pins: { critic: "gemini-gemini" } },
  ]) {
    test(`are offered when a ${choice.name} model needs them and enough others can run`, async ({ page }) => {
      const sent = await openChat(page, { providers: FRESH })
      await page.getByRole("button", { name: "Open model and role settings" }).click()
      const picker = page.getByTestId("model-picker")
      for (const model of choice.selected) await picker.getByRole("checkbox", { name: model }).check()
      for (const [role, model] of Object.entries(choice.pins)) {
        await picker.getByLabel("Pin role:").selectOption(role)
        await picker.getByLabel("Pin model").selectOption(model)
        await picker.getByRole("button", { name: "Apply pin" }).click()
      }
      await page.getByRole("button", { name: "Done" }).click()

      // Gemini's date expires while the page is open. The backend refuses the chosen model then.
      sent.providers = [FRESH[0], STALE[1], STALE[2]]
      await page.route("**/api/preflight", (route) => route.fulfill({ status: 422, json: { code: "pin_violation", detail: "Not routable." } }), { times: 1 })
      await question(page).fill("Why do hummingbirds hum?")
      await start(page).click()
      await expect(page.getByText("The next investigation can't use gemini, because")).toBeVisible()
      await expect(page.getByTestId("diversity-chip")).toContainText("2 families ready")
      await accept(page)
      await start(page).click()
      await expect(page.getByText("Answer 1.").first()).toBeVisible()
      expect(sent.run).toHaveLength(1)
      expect(sent.run[0]).toMatchObject({ [FIELD]: ["gemini"], model_selection: { selected: choice.selected, pins: choice.pins } })
    })
  }
})
