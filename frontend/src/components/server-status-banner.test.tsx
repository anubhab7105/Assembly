import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { ServerStatusBanner } from "./server-status-banner"

describe("ServerStatusBanner", () => {
  it("states a connection problem, never an auth problem, with retry", () => {
    const onRetry = vi.fn()
    render(<ServerStatusBanner url="http://localhost:8000" onRetry={onRetry} />)
    const banner = screen.getByTestId("server-unreachable-banner")
    expect(banner.textContent).toContain("Can't reach the Assembly server")
    expect(banner.textContent).toContain("connection problem")
    // The banner must disclaim auth framing, not imply it.
    expect(banner.textContent).toContain("not a key or permission issue")
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("shows desktop backend messaging without the browser fallback URL when desktop is true", () => {
    const onRetry = vi.fn()
    const { rerender } = render(
      <ServerStatusBanner desktop url={null} onRetry={onRetry} />,
    )
    const banner = screen.getByTestId("server-unreachable-banner")
    expect(banner.textContent).toContain("Can't reach the local desktop backend")
    expect(banner.textContent).not.toContain("localhost:8000")

    rerender(
      <ServerStatusBanner desktop url="http://127.0.0.1:47777" onRetry={onRetry} />,
    )
    expect(banner.textContent).toContain("http://127.0.0.1:47777")
    expect(banner.textContent).not.toContain("localhost:8000")
  })

  it("starts the desktop backend before it retries and says why that failed", async () => {
    const onRetry = vi.fn()
    const invoke = vi.fn().mockRejectedValueOnce("Sidecar binary not found.").mockResolvedValue({ running: true })
    Object.assign(window, { __TAURI__: { core: { invoke } } })
    try {
      render(<ServerStatusBanner desktop onRetry={onRetry} />)
      fireEvent.click(screen.getByRole("button", { name: "Retry" }))
      expect(await screen.findByText("Sidecar binary not found.")).toBeDefined()
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
      await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(2))
      expect(screen.queryByText("Sidecar binary not found.")).toBeNull()
      expect(invoke.mock.calls).toEqual([["start_desktop_backend"], ["start_desktop_backend"]])
    } finally {
      delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    }
  })
})
