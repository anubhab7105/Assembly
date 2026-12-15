/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest"
import { openExternalUrl, validateExternalUrl } from "./external-links"

describe("validateExternalUrl", () => {
  it("accepts valid http and https URLs and derives normalized hostname", () => {
    expect(validateExternalUrl("https://Docs.Example.com/guide?a=1#top")).toEqual({
      valid: true,
      url: "https://docs.example.com/guide?a=1#top",
      hostname: "docs.example.com",
      protocol: "https:",
    })

    expect(validateExternalUrl("http://localhost:8000/health")).toEqual({
      valid: true,
      url: "http://localhost:8000/health",
      hostname: "localhost",
      protocol: "http:",
    })
  })

  it("rejects malformed URLs, protocol-relative URLs, and control characters", () => {
    expect(validateExternalUrl("")).toMatchObject({ valid: false })
    expect(validateExternalUrl("   ")).toMatchObject({ valid: false })
    expect(validateExternalUrl("not a url")).toMatchObject({ valid: false })
    expect(validateExternalUrl("//evil.example/path")).toMatchObject({ valid: false })
    expect(validateExternalUrl("https://example.com/\npath")).toMatchObject({ valid: false })
    expect(validateExternalUrl("https://example.com/\u0000")).toMatchObject({ valid: false })
  })

  it("rejects deceptive hostnames with embedded credentials and normalizes punycode", () => {
    const withCreds = validateExternalUrl("https://trusted.com@evil.example/login")
    expect(withCreds).toMatchObject({ valid: false })

    const withUserOnly = validateExternalUrl("https://trusted.com:@evil.example/")
    expect(withUserOnly).toMatchObject({ valid: false })

    // Unicode lookalike domain is canonicalized to punycode by URL parser.
    const idn = validateExternalUrl("https://аррӏе.com/")
    expect(idn).toEqual({
      valid: true,
      url: "https://xn--80ak6aa92e.com/",
      hostname: "xn--80ak6aa92e.com",
      protocol: "https:",
    })
  })

  it("rejects unsupported schemes", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://files.example/a",
      "tauri://localhost",
      "mailto:reader@example.com",
    ]) {
      expect(validateExternalUrl(bad)).toMatchObject({ valid: false })
    }
  })
})

describe("openExternalUrl", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as { __TAURI__?: unknown }).__TAURI__
    delete (window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
  })

  it("does not invoke Tauri opener or window.open for rejected URLs", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    const winOpen = vi.spyOn(window, "open").mockImplementation(() => null)
    ;(window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
    ;(window as { __TAURI__?: unknown }).__TAURI__ = { opener: { openUrl } }

    expect(await openExternalUrl("javascript:alert(1)")).toBe(false)
    expect(await openExternalUrl("https://trusted.com@evil.example")).toBe(false)
    expect(await openExternalUrl("file:///etc/passwd")).toBe(false)
    expect(openUrl).not.toHaveBeenCalled()
    expect(winOpen).not.toHaveBeenCalled()
  })

  it("invokes Tauri opener for valid URLs in desktop mode", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    ;(window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "desktop"
    ;(window as { __TAURI__?: unknown }).__TAURI__ = { opener: { openUrl } }

    expect(await openExternalUrl("https://docs.example/guide")).toBe(true)
    expect(openUrl).toHaveBeenCalledWith("https://docs.example/guide")
  })
})
