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
      desktopKeyIds: vi.fn(),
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

  it("shows the keys in the OS keyring in desktop mode and leaves the browser vault closed", async () => {
    ;(window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
    vi.mocked(ApiClient.desktopKeyIds)
      .mockResolvedValueOnce(["groq"])
      .mockRejectedValueOnce(new Error("Desktop backend is not running."))

    const { unmount } = render(
      <ToastProvider>
        <ModelsPage />
      </ToastProvider>,
    )
    expect(await screen.findByText("1 connected")).toBeDefined()
    expect(screen.getByText("Connected")).toBeDefined()
    expect(screen.getByText(/stored in Windows Credential Manager/i)).toBeDefined()
    expect(screen.queryByText(/IndexedDB with a localStorage fallback/i)).toBeNull()
    unmount()

    // An unreadable keyring must not look like an empty one. Keys are added in Settings.
    render(
      <ToastProvider>
        <ModelsPage />
      </ToastProvider>,
    )
    expect(await screen.findByText("Key status unavailable")).toBeDefined()
    expect(screen.queryByText(/\d+ connected/)).toBeNull()
    expect(screen.getByRole("link", { name: "Add key" }).getAttribute("href")).toBe("/settings")
    expect(globalVault.initialize).not.toHaveBeenCalled()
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
