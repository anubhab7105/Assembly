/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { ExternalLink } from "./external-link"

describe("ExternalLink", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    delete (window as { __TAURI__?: unknown }).__TAURI__
    delete (window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
  })

  it("prompts with the parsed hostname in desktop mode and opens only after confirmation", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    ;(window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
    ;(window as { __TAURI__?: unknown }).__TAURI__ = { opener: { openUrl } }

    render(<ExternalLink href="https://Docs.Example.com/guide?ref=1">Read guide</ExternalLink>)

    fireEvent.click(screen.getByRole("link", { name: "Read guide" }))

    expect(screen.getByTestId("external-link-hostname").textContent).toBe("docs.example.com")
    expect(openUrl).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Open link" }))

    await waitFor(() => {
      expect(openUrl).toHaveBeenCalledWith("https://docs.example.com/guide?ref=1")
    })
  })

  it("does not open the URL when confirmation is cancelled", () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    ;(window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
    ;(window as { __TAURI__?: unknown }).__TAURI__ = { opener: { openUrl } }

    render(<ExternalLink href="https://example.com/article">Open article</ExternalLink>)

    fireEvent.click(screen.getByRole("link", { name: "Open article" }))
    expect(screen.getByTestId("external-link-hostname").textContent).toBe("example.com")

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

    expect(openUrl).not.toHaveBeenCalled()
    expect(screen.queryByTestId("external-link-hostname")).toBeNull()
  })

  it("blocks deceptive or unsupported URLs without opening confirmation or invoking opener", () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    ;(window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
    ;(window as { __TAURI__?: unknown }).__TAURI__ = { opener: { openUrl } }

    const { container } = render(
      <>
        <ExternalLink href="https://trusted.com@evil.example/phish">Deceptive</ExternalLink>
        <ExternalLink href="javascript:alert(1)">Unsafe scheme</ExternalLink>
      </>,
    )

    const anchors = container.querySelectorAll("a")
    expect(anchors[0].getAttribute("href")).toBeNull()
    expect(anchors[1].getAttribute("href")).toBeNull()

    fireEvent.click(anchors[0])
    fireEvent.click(anchors[1])

    expect(screen.queryByTestId("external-link-hostname")).toBeNull()
    expect(openUrl).not.toHaveBeenCalled()
  })

  it("preserves normal external anchor navigation in web mode", () => {
    ;(window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "web"

    render(<ExternalLink href="https://example.com/docs">Web docs</ExternalLink>)

    const link = screen.getByRole("link", { name: "Web docs" })
    expect(link.getAttribute("href")).toBe("https://example.com/docs")
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")

    fireEvent.click(link)
    expect(screen.queryByTestId("external-link-hostname")).toBeNull()
  })
})
