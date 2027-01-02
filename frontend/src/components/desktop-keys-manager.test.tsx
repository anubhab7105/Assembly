import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { KeysManager } from "./keys-manager"
import { ToastProvider } from "./ui/toast"

const KEY = "gsk_desktop-canary-1f2e"

type Operation = { op: string; provider?: string; key?: string }

/** The desktop shell with an OS keyring behind it. `fail` makes one operation answer with an error. */
function mockDesktopShell(saved: string[]) {
  const shell = { saved, running: true, fail: "", operations: [] as Operation[] }
  const answer = (status: number, body: unknown) => ({ status, status_text: "", body: JSON.stringify(body) })
  const invoke = async (command: string, args?: { operation: Operation }) => {
    if (command === "start_desktop_backend") {
      shell.running = true
      return { running: true }
    }
    if (!shell.running) throw "Desktop backend is not running."
    const operation = args!.operation
    shell.operations.push(operation)
    if (operation.op === shell.fail) return answer(503, { detail: "The OS keyring is unavailable." })
    if (operation.op === "keys_save") {
      shell.saved = [...new Set([...shell.saved, operation.provider!])]
      return answer(200, { provider: operation.provider, verification: { valid: true, rate_limited: false } })
    }
    if (operation.op === "keys_delete") shell.saved = shell.saved.filter((id) => id !== operation.provider)
    if (operation.op === "keys_clear") shell.saved = []
    return answer(200, operation.op === "keys_list" ? shell.saved.map((provider) => ({ provider })) : {})
  }
  Object.assign(window, { ASSEMBLY_APP_MODE: "desktop", __TAURI__: { core: { invoke } } })
  return shell
}

const show = () => render(<ToastProvider><KeysManager /></ToastProvider>)

describe("DesktopKeysManager", () => {
  beforeEach(() => {
    localStorage.clear()
    vi.spyOn(window, "confirm").mockReturnValue(true)
  })

  afterEach(() => {
    delete (window as Window & { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
    delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    vi.restoreAllMocks()
  })

  it("saves a key in the OS keyring and keeps no copy in the page or its storage", async () => {
    const shell = mockDesktopShell([])
    const { container } = show()
    await screen.findByText(/No keys saved yet/)

    const input = screen.getByLabelText<HTMLInputElement>("API key")
    fireEvent.change(input, { target: { value: ` ${KEY}\u200B ` } })
    // The prefix names the provider.
    expect(screen.getByLabelText<HTMLSelectElement>("Provider").value).toBe("groq")
    fireEvent.click(screen.getByTestId("desktop-key-save"))

    expect((await screen.findByTestId("desktop-key-groq")).textContent).toContain("Saved and checked")
    expect(shell.operations).toContainEqual({ op: "keys_save", provider: "groq", key: KEY })
    await waitFor(() => expect(input.value).toBe(""))
    expect(container.innerHTML).not.toContain(KEY)
    expect(JSON.stringify({ ...localStorage })).not.toContain(KEY)
  })

  it("removes one key or all of them only after a confirmation that names the keyring", async () => {
    const shell = mockDesktopShell(["groq", "gemini", "tavily"])
    show()
    const confirm = vi.mocked(window.confirm).mockReturnValue(false)
    fireEvent.click(await screen.findByRole("button", { name: "Remove Groq key" }))
    fireEvent.click(screen.getByTestId("desktop-keys-clear"))
    expect(confirm.mock.calls.flat().every((text) => text!.includes("Windows Credential Manager"))).toBe(true)
    expect(shell.saved).toEqual(["groq", "gemini", "tavily"])

    confirm.mockReturnValue(true)
    fireEvent.click(screen.getByRole("button", { name: "Remove Groq key" }))
    await waitFor(() => expect(screen.queryByTestId("desktop-key-groq")).toBeNull())
    expect(shell.saved).toEqual(["gemini", "tavily"])
    await waitFor(() => expect(screen.getByTestId<HTMLButtonElement>("desktop-keys-clear").disabled).toBe(false))
    fireEvent.click(screen.getByTestId("desktop-keys-clear"))
    await screen.findByText(/No keys saved yet/)
    expect(shell.saved).toEqual([])
  })

  it("doesn't keep the check result of a replaced key when the answer to the save is lost", async () => {
    const shell = mockDesktopShell([])
    show()
    const save = async (key: string) => {
      const input = await screen.findByLabelText<HTMLInputElement>("API key")
      await waitFor(() => expect(input.disabled).toBe(false))
      fireEvent.change(input, { target: { value: key } })
      fireEvent.click(screen.getByTestId("desktop-key-save"))
    }
    await save(KEY)
    await screen.findByText("Saved and checked")
    shell.fail = "keys_save"
    await save(`${KEY}-new`)
    await screen.findByText(/The OS keyring is unavailable\./)
    expect(screen.getByTestId("desktop-key-groq").textContent).not.toContain("Saved and checked")
  })

  it("ignores a slow first read that ends after a save", async () => {
    const shell = mockDesktopShell([])
    const tauri = (window as unknown as { __TAURI__: { core: { invoke: (...args: unknown[]) => Promise<unknown> } } }).__TAURI__.core
    const answer = tauri.invoke
    let finishFirstRead = () => {}
    tauri.invoke = () => {
      tauri.invoke = answer
      return new Promise((resolve) => {
        finishFirstRead = () => resolve({ status: 200, status_text: "OK", body: "[]" })
      })
    }
    show()
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: KEY } })
    await waitFor(() => expect(tauri.invoke).toBe(answer))
    fireEvent.click(screen.getByTestId("desktop-key-save"))
    await screen.findByTestId("desktop-key-groq")
    await act(async () => finishFirstRead())
    expect(screen.getByTestId("desktop-key-groq")).toBeDefined()
    expect(shell.saved).toEqual(["groq"])
  })

  it("keeps showing a key that the keyring didn't remove", async () => {
    const shell = mockDesktopShell(["groq"])
    shell.fail = "keys_delete"
    show()
    fireEvent.click(await screen.findByRole("button", { name: "Remove Groq key" }))
    await screen.findByText(/The OS keyring is unavailable\./)
    expect(screen.getByTestId("desktop-key-groq")).toBeDefined()
  })

  it("starts a stopped backend again on Try again", async () => {
    const shell = mockDesktopShell(["groq"])
    shell.running = false
    show()
    expect((await screen.findByTestId("desktop-keys-error")).textContent).toContain("Desktop backend is not running.")
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByTestId("desktop-key-groq")).toBeDefined()
  })
})
