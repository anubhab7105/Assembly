// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { ApiClient } from "./api-client"
import {
  acquireExecutionWsTicket,
  acquireRunStreamTicket,
  desktopBackendRequest,
  getDesktopBackendDisplayUrl,
  isDesktopTauriRuntime,
  resolveDesktopApiUrl,
  sanitizeDesktopError,
} from "./desktop-auth"
import { env } from "./env"

type TauriInvokeMock = ReturnType<typeof vi.fn>

function attachTauriInvoke(mock: TauriInvokeMock) {
  ;(window as unknown as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__ = {
    core: { invoke: mock },
  }
}

function clearTauriInvoke() {
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
}

describe("desktop-auth trust boundary", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    clearTauriInvoke()
    delete window.ASSEMBLY_APP_MODE
    delete window.ASSEMBLY_API_URL
    localStorage.clear()
    sessionStorage.clear()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    clearTauriInvoke()
    delete window.ASSEMBLY_APP_MODE
    delete window.ASSEMBLY_API_URL
    delete (window as unknown as Record<string, unknown>).ASSEMBLY_TOKEN
    vi.restoreAllMocks()
  })

  it("does not expose any generic desktopToken getter on env or read window.ASSEMBLY_TOKEN", () => {
    ;(window as unknown as Record<string, unknown>).ASSEMBLY_TOKEN = "leaked-global-token"
    try {
      expect("desktopToken" in env).toBe(false)
      expect((env as unknown as Record<string, unknown>).desktopToken).toBeUndefined()
    } finally {
      delete (window as unknown as Record<string, unknown>).ASSEMBLY_TOKEN
    }
  })

  it("enables desktop runtime automatically inside Tauri WebView without explicit APP_MODE, but never in web builds", () => {
    const previousBuildMode = process.env.NEXT_PUBLIC_APP_MODE
    try {
      delete process.env.NEXT_PUBLIC_APP_MODE
      attachTauriInvoke(vi.fn())
      expect(env.NEXT_PUBLIC_APP_MODE).toBe("desktop")
      expect(isDesktopTauriRuntime()).toBe(true)

      // Hosted web builds must never downgrade into desktop IPC mode.
      process.env.NEXT_PUBLIC_APP_MODE = "web"
      expect(env.NEXT_PUBLIC_APP_MODE).toBe("web")
      expect(isDesktopTauriRuntime()).toBe(false)
    } finally {
      if (previousBuildMode === undefined) {
        delete process.env.NEXT_PUBLIC_APP_MODE
      } else {
        process.env.NEXT_PUBLIC_APP_MODE = previousBuildMode
      }
    }
  })

  it("routes desktop JSON operations through Rust IPC without calling fetch or touching raw tokens", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    const invokeMock = vi.fn().mockResolvedValue({
      status: 200,
      status_text: "OK",
      body: JSON.stringify({ providers: [], families: [] }),
    })
    attachTauriInvoke(invokeMock)

    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    expect(isDesktopTauriRuntime()).toBe(true)
    const catalog = await ApiClient.catalog()
    expect(catalog).toEqual({ providers: [], families: [] })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(invokeMock).toHaveBeenCalledWith("desktop_backend_request", {
      operation: { op: "catalog" },
    })

    // Ensure nothing was persisted to global window or browser storage.
    expect("ASSEMBLY_TOKEN" in window).toBe(false)
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  it("stops a run through the desktop shell without a direct request", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    const invokeMock = vi.fn(async () => ({ status: 202, status_text: "Accepted", body: "{}" }))
    attachTauriInvoke(invokeMock)
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    await ApiClient.cancelRun("run-0123456789ab")
    expect(invokeMock).toHaveBeenCalledWith("desktop_backend_request", {
      operation: { op: "run_cancel", run_id: "run-0123456789ab" },
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("uses single-use scoped run_stream ticket only in header and scrubs errors", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    const singleUseTicket = "run-ticket-000000000000000000000000"
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_desktop_backend_info") {
        return { running: true, port: 45120, api_url: "http://127.0.0.1:45120" }
      }
      if (cmd === "mint_desktop_run_ticket") {
        return {
          ticket: singleUseTicket,
          expires_in: 30,
          scope: "run_stream",
          api_url: "http://127.0.0.1:45123",
        }
      }
      throw new Error(`Unexpected IPC command: ${cmd}`)
    })
    attachTauriInvoke(invokeMock)

    // Even if an earlier display lookup saw port 45120, startRunStream targets the
    // paired api_url returned atomically with the minted run_stream ticket.
    await expect(getDesktopBackendDisplayUrl()).resolves.toBe("http://127.0.0.1:45120")

    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: `Rejected ${singleUseTicket}` }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })
    )
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    await expect(
      ApiClient.startRunStream(
        {
          question: "Test?",
          minutes: 3,
          confirmedTier: 1,
          providerKeys: {},
          selection: { selected: [], pins: {} },
          usage: [],
        },
        () => {}
      )
    ).rejects.toThrow("Rejected ***")

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe("http://127.0.0.1:45123/api/run")
    expect(calledUrl).not.toContain("token=")
    expect(calledUrl).not.toContain(singleUseTicket)
    expect((calledInit.headers as Record<string, string>)["X-Assembly-Token"]).toBe(singleUseTicket)
    expect("ASSEMBLY_TOKEN" in window).toBe(false)
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  it("skips ticket acquisition when startRunStream is called with an already-aborted signal", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    const invokeMock = vi.fn()
    attachTauriInvoke(invokeMock)
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const controller = new AbortController()
    controller.abort()

    await expect(
      ApiClient.startRunStream(
        {
          question: "Test?",
          minutes: 3,
          confirmedTier: 1,
          providerKeys: {},
          selection: { selected: [], pins: {} },
          usage: [],
          signal: controller.signal,
        },
        () => {}
      )
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(invokeMock).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("aborts startRunStream while ticket acquisition is pending and discards late grants", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    let resolveTicket!: (value: unknown) => void
    const ticketPromise = new Promise((resolve) => {
      resolveTicket = resolve
    })
    const invokeMock = vi.fn((cmd: string) => {
      if (cmd === "mint_desktop_run_ticket") {
        return ticketPromise
      }
      throw new Error(`Unexpected IPC command: ${cmd}`)
    })
    attachTauriInvoke(invokeMock)

    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const controller = new AbortController()
    const runPromise = ApiClient.startRunStream(
      {
        question: "Test?",
        minutes: 3,
        confirmedTier: 1,
        providerKeys: {},
        selection: { selected: [], pins: {} },
        usage: [],
        signal: controller.signal,
      },
      () => {}
    )

    expect(invokeMock).toHaveBeenCalledWith("mint_desktop_run_ticket")
    controller.abort()

    await expect(runPromise).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchSpy).not.toHaveBeenCalled()

    resolveTicket({
      ticket: "late-run-ticket-000000000000000",
      expires_in: 30,
      scope: "run_stream",
      api_url: "http://127.0.0.1:45123",
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each([
    ["sends the run after it", () => undefined, "stop here", 1],
    ["sends nothing if it throws", () => { throw new Error("keys are locked") }, "keys are locked", 0],
  ])("calls beforeSend once a run has its ticket, and %s", async (_case, work, reason, requests) => {
    window.ASSEMBLY_APP_MODE = "desktop"
    let resolveTicket!: (value: unknown) => void
    attachTauriInvoke(vi.fn(() => new Promise((resolve) => { resolveTicket = resolve })))
    const fetchSpy = vi.fn().mockRejectedValue(new Error("stop here"))
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    const requestsBefore: number[] = []

    const runPromise = ApiClient.startRunStream(
      {
        question: "Test?",
        minutes: 3,
        confirmedTier: 1,
        providerKeys: {},
        selection: { selected: [], pins: {} },
        usage: [],
        beforeSend: () => {
          requestsBefore.push(fetchSpy.mock.calls.length)
          work()
        },
      },
      () => {}
    )
    await Promise.resolve()
    expect(requestsBefore).toEqual([])

    resolveTicket({
      ticket: "run-ticket-000000000000000000000000",
      expires_in: 30,
      scope: "run_stream",
      api_url: "http://127.0.0.1:45123",
    })
    await expect(runPromise).rejects.toThrow(reason)
    expect(requestsBefore).toEqual([0])
    expect(fetchSpy).toHaveBeenCalledTimes(requests)
  })

  it("rejects non-loopback backend URLs from IPC", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    attachTauriInvoke(
      vi.fn().mockResolvedValue({
        running: true,
        port: 443,
        api_url: "https://evil.example",
      })
    )
    await expect(resolveDesktopApiUrl()).rejects.toThrow("Desktop backend is not ready.")
  })

  it("validates execution IDs before requesting scoped WebSocket tickets", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    const invokeMock = vi.fn().mockResolvedValue({
      ticket: "ws-ticket-0000000000000000",
      expires_in: 30,
      scope: "execution_ws",
      api_url: "http://127.0.0.1:45123",
    })
    attachTauriInvoke(invokeMock)

    await expect(acquireExecutionWsTicket("../shutdown")).rejects.toThrow("Invalid execution ID")
    expect(invokeMock).not.toHaveBeenCalled()

    const grant = await acquireExecutionWsTicket("exec_abc-123")
    expect(grant).toEqual({
      ticket: "ws-ticket-0000000000000000",
      apiUrl: "http://127.0.0.1:45123",
    })
    expect(invokeMock).toHaveBeenCalledWith("mint_desktop_ws_ticket", {
      executionId: "exec_abc-123",
    })
  })

  it("rejects mismatched ticket scopes, non-loopback ticket api_url, and redacts secret markers in errors", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    attachTauriInvoke(
      vi
        .fn()
        .mockResolvedValueOnce({
          ticket: "wrong-scope-ticket",
          expires_in: 30,
          scope: "execution_ws",
          api_url: "http://127.0.0.1:45123",
        })
        .mockResolvedValueOnce({
          ticket: "run-ticket-bad-origin",
          expires_in: 30,
          scope: "run_stream",
          api_url: "https://evil.example",
        })
    )

    await expect(acquireRunStreamTicket()).rejects.toThrow(
      "Failed to acquire desktop run stream ticket."
    )
    await expect(acquireRunStreamTicket()).rejects.toThrow(
      "Failed to acquire desktop run stream ticket."
    )

    const scrubbed = sanitizeDesktopError(
      "X-Assembly-Token: secret123 ASSEMBLY_TOKEN=secret456 Authorization: Bearer secret789"
    )
    expect(scrubbed).not.toContain("secret123")
    expect(scrubbed).not.toContain("secret456")
    expect(scrubbed).not.toContain("secret789")

    attachTauriInvoke(
      vi.fn().mockResolvedValue({
        status: 401,
        status_text: "Unauthorized X-Assembly-Token: leak999",
        body: "",
      })
    )
    await expect(desktopBackendRequest({ op: "catalog" })).rejects.toThrow(
      "API Error: 401 Unauthorized X-Assembly-Token: ***"
    )
  })

  it("shows the backend's explanation and turns a plain Rust error into an Error", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    attachTauriInvoke(
      vi.fn()
        .mockResolvedValueOnce({ status: 503, status_text: "Service Unavailable", body: '{"detail":"The OS keyring is locked."}' })
        // A validation error can repeat the request, so only a plain sentence is shown.
        .mockResolvedValueOnce({ status: 422, status_text: "Unprocessable Entity", body: '{"detail":[{"input":"gsk_canary"}]}' })
        .mockRejectedValueOnce("Desktop backend is not running."),
    )
    await expect(desktopBackendRequest({ op: "keys_list" })).rejects.toThrow(
      new Error("API Error: 503 Service Unavailable. The OS keyring is locked."),
    )
    await expect(desktopBackendRequest({ op: "keys_list" })).rejects.toThrow(new Error("API Error: 422 Unprocessable Entity"))
    await expect(desktopBackendRequest({ op: "keys_list" })).rejects.toThrow(new Error("Desktop backend is not running."))
  })

  it("asks for the saved search key without sending any key", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    attachTauriInvoke(vi.fn().mockResolvedValue({ ticket: "t", expires_in: 30, scope: "run_stream", api_url: "http://127.0.0.1:45123" }))
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 503 }))
    globalThis.fetch = fetchMock
    const run = (useSavedSearchKey: boolean) => ApiClient.startRunStream(
      { question: "q", minutes: 3, confirmedTier: 3, providerKeys: {}, useSavedSearchKey, selection: { selected: [], pins: {} }, usage: [] },
      () => {},
    ).catch(() => undefined)
    await run(true)
    await run(false)
    const [asked, plain] = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body))
    expect(asked).toMatchObject({ provider_keys: {}, use_saved_search_key: true })
    expect(asked).not.toHaveProperty("search_keys")
    expect(plain).not.toHaveProperty("use_saved_search_key")
  })

  it("keeps getDesktopBackendDisplayUrl read-only without populating streaming URL cache", async () => {
    window.ASSEMBLY_APP_MODE = "desktop"
    const invokeMock = vi
      .fn()
      .mockResolvedValueOnce({
        running: true,
        port: 45123,
        api_url: "http://127.0.0.1:45123",
      })
      .mockResolvedValueOnce({
        running: false,
        port: null,
        api_url: null,
      })
    attachTauriInvoke(invokeMock)

    await expect(getDesktopBackendDisplayUrl()).resolves.toBe("http://127.0.0.1:45123")
    await expect(resolveDesktopApiUrl()).rejects.toThrow("Desktop backend is not ready.")
    expect(invokeMock).toHaveBeenCalledTimes(2)
  })
})
