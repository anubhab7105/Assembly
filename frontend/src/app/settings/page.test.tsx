import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import SetupPage from "./page"
import { ApiClient } from "@/lib/api-client"
import { ToastProvider } from "@/components/ui/toast"
import { GENERIC_PROVIDER_NOTE } from "@/lib/privacy-notice"

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>()
  return { ...actual, ApiClient: { ...actual.ApiClient, catalog: vi.fn(), desktopKeyIds: vi.fn() } }
})

const provider = (id: string, enabled: boolean, privacy_note: string | null) => ({ id, enabled, privacy_note, models: [] })

const show = () => render(<ToastProvider><SetupPage /></ToastProvider>)

describe("Settings in desktop mode", () => {
  beforeEach(() => {
    ;(window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
  })

  afterEach(() => {
    delete (window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
    delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    vi.clearAllMocks()
  })

  it("shows the keyring key manager with the provider privacy notes", async () => {
    vi.mocked(ApiClient.catalog).mockResolvedValue({
      providers: [
        provider("gemini", true, "Free-tier requests may be used to improve products."),
        provider("groq", true, null),
        provider("mistral", false, "Not enabled."),
      ],
    } as never)
    vi.mocked(ApiClient.desktopKeyIds).mockResolvedValue([])
    show()

    const notes = await screen.findByTestId("provider-privacy-notes")
    expect(notes.textContent).toContain("gemini: Free-tier requests may be used to improve products.")
    expect(notes.textContent).toContain(`groq: ${GENERIC_PROVIDER_NOTE}`)
    expect(notes.textContent).not.toContain("mistral")
    expect(notes.closest(".sr-only")).toBeNull()

    // The full section explains browser key storage and passphrases, which desktop Settings doesn't offer.
    expect(screen.getByTestId("desktop-keys-manager")).toBeDefined()
    expect(screen.queryByTestId("privacy-section")).toBeNull()
    expect(screen.queryByText(/add a passphrase in Settings/i)).toBeNull()
  })

  it.each(["Retry", "Try again"])("starts a stopped desktop backend on %s and then loads the notes and keys", async (button) => {
    let running = false
    const invoke = vi.fn(async (command: string) => {
      if (command === "start_desktop_backend") running = true
      return { running, port: null, api_url: null }
    })
    vi.mocked(ApiClient.desktopKeyIds).mockImplementation(async () => {
      if (!running) throw new Error("Desktop backend is not running.")
      return ["groq"]
    })
    Object.assign(window, { __TAURI__: { core: { invoke } } })
    vi.mocked(ApiClient.catalog)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ providers: [provider("groq", true, null)] } as never)
    show()

    const banner = await screen.findByTestId("server-unreachable-banner")
    expect(banner.textContent).toContain("Can't reach the local desktop backend")
    expect(await screen.findByTestId("desktop-keys-error")).toBeDefined()
    expect(screen.queryByTestId("provider-privacy-notes")).toBeNull()

    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "half-typed" } })
    fireEvent.click(screen.getByRole("button", { name: button }))
    expect((await screen.findByTestId("provider-privacy-notes")).textContent).toContain("groq")
    expect(ApiClient.catalog).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("server-unreachable-banner")).toBeNull()
    expect(await screen.findByTestId("desktop-key-groq")).toBeDefined()
    expect(screen.getByLabelText<HTMLInputElement>("API key").value).toBe("half-typed")
  })
})
