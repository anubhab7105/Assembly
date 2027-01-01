/** @vitest-environment jsdom */

import { createRef } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CatalogProvider } from "@/lib/api-client"
import { StaleQuotaDialog } from "./stale-quota-dialog"

const provider = (id: string, changes: Partial<CatalogProvider> = {}): CatalogProvider => ({
  id,
  enabled: true,
  limits_ready: false,
  quota_last_verified: "2026-12-06",
  quota_age_days: 25,
  quota_stale_after_days: 14,
  stale_quota_overridable: true,
  key_url: "",
  models: [],
  ...changes,
})

function renderDialog(providers: CatalogProvider[]) {
  const onAccept = vi.fn()
  const onCancel = vi.fn()
  render(<StaleQuotaDialog open providers={providers} onAccept={onAccept} onCancel={onCancel} questionRef={createRef()} />)
  return { onAccept, onCancel }
}

describe("StaleQuotaDialog", () => {
  afterEach(() => cleanup())

  it("names each provider with its date, age and source", () => {
    renderDialog([
      provider("groq", { quota_source: "https://console.groq.com/settings/project/limits" }),
      provider("gemini", { quota_source: "AI Studio: Rate limits", quota_age_days: 1 }),
      provider("other", { quota_age_days: null }),
    ])
    const dialog = screen.getByRole("dialog", { name: "Use outdated quota information?" })
    expect(dialog.textContent).toContain("recommended 14-day period")
    expect(dialog.textContent).toContain("applies only to the next investigation")
    const [groq, gemini, other] = screen.getByRole("list", { name: "Affected providers" }).children
    expect(groq.textContent).toContain("Last verified 2026-12-06 (25 days ago)")
    expect(groq.querySelector("a")?.getAttribute("href")).toBe("https://console.groq.com/settings/project/limits")
    expect(gemini.textContent).toContain("(1 day ago)")
    expect(gemini.textContent).toContain("Source: AI Studio: Rate limits")
    expect(gemini.querySelector("a")).toBeNull()
    expect(other.textContent).toBe("otherLast verified 2026-12-06")
  })

  it.each(["Cancel", "Close", "Escape"])("doesn't accept anything on %s", (way) => {
    const { onAccept, onCancel } = renderDialog([provider("groq")])
    if (way === "Escape") fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    else fireEvent.click(screen.getByRole("button", { name: way }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onAccept).not.toHaveBeenCalled()
  })

  // Where the focus goes afterwards needs a real browser: tests/stale-quota.spec.ts.
  it("accepts with the second button", () => {
    const { onAccept, onCancel } = renderDialog([provider("groq")])
    fireEvent.click(screen.getByRole("button", { name: "Continue once with last-known limits" }))
    expect(onAccept).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })
})
