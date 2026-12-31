import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import SetupPage from "./page"
import { ApiClient } from "@/lib/api-client"
import { GENERIC_PROVIDER_NOTE } from "@/lib/privacy-notice"

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>()
  return { ...actual, ApiClient: { ...actual.ApiClient, catalog: vi.fn() } }
})

const provider = (id: string, enabled: boolean, privacy_note: string | null) => ({ id, enabled, privacy_note, models: [] })

describe("Settings in desktop mode", () => {
  beforeEach(() => {
    ;(window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
  })

  afterEach(() => {
    delete (window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
    delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    vi.clearAllMocks()
  })

  it("shows the provider privacy notes while key management is unavailable", async () => {
    vi.mocked(ApiClient.catalog).mockResolvedValue({
      providers: [
        provider("gemini", true, "Free-tier requests may be used to improve products."),
        provider("groq", true, null),
        provider("mistral", false, "Not enabled."),
      ],
    } as never)
    render(<SetupPage />)

    const notes = await screen.findByTestId("provider-privacy-notes")
    expect(notes.textContent).toContain("gemini: Free-tier requests may be used to improve products.")
    expect(notes.textContent).toContain(`groq: ${GENERIC_PROVIDER_NOTE}`)
    expect(notes.textContent).not.toContain("mistral")
    expect(notes.closest(".sr-only")).toBeNull()

    // The full section explains browser key storage and passphrases, which desktop Settings doesn't offer (#93).
    expect(screen.getByTestId("desktop-keys-unavailable")).toBeDefined()
    expect(screen.queryByTestId("privacy-section")).toBeNull()
    expect(screen.queryByText(/add a passphrase in Settings/i)).toBeNull()
  })

  it("says when the desktop backend can't be reached and loads the notes on Retry", async () => {
    const invoke = vi.fn().mockResolvedValue({ running: false, port: null, api_url: null })
    Object.assign(window, { __TAURI__: { core: { invoke } } })
    vi.mocked(ApiClient.catalog)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ providers: [provider("groq", true, null)] } as never)
    render(<SetupPage />)

    const banner = await screen.findByTestId("server-unreachable-banner")
    expect(banner.textContent).toContain("Can't reach the local desktop backend")
    expect(screen.getByTestId("desktop-keys-unavailable")).toBeDefined()
    expect(screen.queryByTestId("provider-privacy-notes")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect((await screen.findByTestId("provider-privacy-notes")).textContent).toContain("groq")
    expect(ApiClient.catalog).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("server-unreachable-banner")).toBeNull()
    // Retry must not open key management.
    expect(screen.getByTestId("desktop-keys-unavailable")).toBeDefined()
  })
})
