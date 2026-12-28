import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import ModelsPage from "./page"
import { ToastProvider } from "@/components/ui/toast"
import { ApiClient } from "@/lib/api-client"
import { globalVault } from "@/lib/key-vault"

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>()
  return {
    ...actual,
    ApiClient: {
      ...actual.ApiClient,
      catalog: vi.fn(),
      testKey: vi.fn(),
    },
  }
})

vi.mock("@/lib/key-vault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/key-vault")>()),
  globalVault: {
    initialize: vi.fn(),
    getKey: vi.fn(),
    setKey: vi.fn(),
    isUnlocked: vi.fn().mockReturnValue(true),
  },
}))

const catalogFixture = {
  providers: [
    {
      id: "groq",
      enabled: true,
      limits_ready: true,
      key_url: "https://console.groq.com/keys",
      privacy_note: null,
      key_steps: [],
      key_notes: null,
      sensitive_signup: null,
      models: [{ id: "openai/gpt-oss-20b", family: "gpt-oss", roles: ["solver"], scope: "model" }],
    },
  ],
  families: ["gpt-oss"],
  recommended_order: ["groq"],
  minimum_families: 2,
  recommended_families: 3,
  sensitive_signup_fallback: "",
}

describe("ModelsPage", () => {
  beforeEach(() => {
    vi.mocked(ApiClient.catalog).mockResolvedValue(catalogFixture as never)
    vi.mocked(globalVault.initialize).mockResolvedValue({ keys: {}, status: "passwordless" })
    delete (window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
  })

  afterEach(() => {
    delete (window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
    vi.clearAllMocks()
  })

  it("hides Add key dialog and browser-storage copy in desktop mode, referencing issue #93", async () => {
    ;(window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"

    render(
      <ToastProvider>
        <ModelsPage />
      </ToastProvider>,
    )

    const unavailable = await screen.findByTestId("desktop-key-unavailable-groq")
    expect(unavailable.textContent).toContain("#93")
    expect(screen.queryByRole("button", { name: /add key/i })).toBeNull()
    // The vault is never read here, so a count would be a guess.
    expect(screen.getByText("Key status unavailable")).toBeDefined()
    expect(screen.queryByText(/\d+ connected/)).toBeNull()

    // Initializing the vault can migrate saved keys, so desktop mode must not touch it (#93).
    expect(globalVault.initialize).not.toHaveBeenCalled()
    window.dispatchEvent(new StorageEvent("storage", { key: null }))
    expect(globalVault.initialize).not.toHaveBeenCalled()

    fireEvent.click(unavailable)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByLabelText(/api key/i)).toBeNull()

    expect(screen.queryByText(/stored locally in this browser profile/i)).toBeNull()
    expect(screen.queryByText(/IndexedDB with a localStorage fallback/i)).toBeNull()
    expect(screen.getByText(/Browser-profile key storage is disabled in desktop mode/i)).toBeDefined()
    expect(screen.getByText(/completed in issue #93/i)).toBeDefined()
  })

  it("allows opening the Add key dialog in web mode", async () => {
    render(
      <ToastProvider>
        <ModelsPage />
      </ToastProvider>,
    )

    const addKey = await screen.findByRole("button", { name: /add key/i })
    expect(screen.getByText("0 connected")).toBeDefined()
    expect(screen.queryByText("Key status unavailable")).toBeNull()
    fireEvent.click(addKey)

    const dialog = await screen.findByRole("dialog")
    expect(screen.getByLabelText(/api key/i)).toBeDefined()
    expect(dialog.textContent).toMatch(/stored locally in this browser profile/i)
  })
})
