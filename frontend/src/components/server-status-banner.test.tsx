import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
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
})
