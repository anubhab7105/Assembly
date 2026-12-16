/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest"
import { buildValidatedWebSocketUrl } from "./websocket-url"

describe("buildValidatedWebSocketUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    delete (window as { ASSEMBLY_API_URL?: string }).ASSEMBLY_API_URL
    delete (window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE
  })

  it("permits the trusted production backend over wss in web mode", () => {
    const result = buildValidatedWebSocketUrl({
      apiUrl: "https://assembly-backend.onrender.com",
      executionId: "exec_123",
      afterSeq: 5,
      appMode: "web",
    })

    expect(result).toEqual({
      valid: true,
      url: "wss://assembly-backend.onrender.com/api/executions/ws/exec_123?after_seq=5",
    })
  })

  it("preserves configured API path prefixes and explicit ports", () => {
    const result = buildValidatedWebSocketUrl({
      apiUrl: "https://example.org:9000/v1/app/",
      executionId: "exec_abc",
      appMode: "web",
      trustedBuildApiUrl: "https://example.org:9000/v1/app",
    })

    expect(result).toEqual({
      valid: true,
      url: "wss://example.org:9000/v1/app/api/executions/ws/exec_abc",
    })
  })

  it("permits localhost and loopback origins in dev and desktop modes", () => {
    for (const mode of ["dev", "desktop"]) {
      expect(
        buildValidatedWebSocketUrl({
          apiUrl: "http://localhost:8000",
          executionId: "exec_1",
          appMode: mode,
        }),
      ).toEqual({
        valid: true,
        url: "ws://localhost:8000/api/executions/ws/exec_1",
      })

      expect(
        buildValidatedWebSocketUrl({
          apiUrl: "http://127.0.0.1:54321",
          executionId: "exec_2",
          appMode: mode,
        }),
      ).toEqual({
        valid: true,
        url: "ws://127.0.0.1:54321/api/executions/ws/exec_2",
      })
    }
  })

  it("rejects localhost and insecure http schemes in production web mode", () => {
    expect(
      buildValidatedWebSocketUrl({
        apiUrl: "http://localhost:8000",
        executionId: "exec_1",
        appMode: "web",
      }),
    ).toMatchObject({ valid: false })

    expect(
      buildValidatedWebSocketUrl({
        apiUrl: "http://assembly-backend.onrender.com",
        executionId: "exec_1",
        appMode: "web",
      }),
    ).toMatchObject({ valid: false })
  })

  it("prevents runtime window.ASSEMBLY_API_URL or window.ASSEMBLY_APP_MODE from bypassing the allowlist", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_MODE", "web")
    ;(window as { ASSEMBLY_API_URL?: string }).ASSEMBLY_API_URL = "https://attacker.example"
    ;(window as { ASSEMBLY_APP_MODE?: string }).ASSEMBLY_APP_MODE = "dev"

    expect(
      buildValidatedWebSocketUrl({
        apiUrl: window.ASSEMBLY_API_URL ?? "",
        executionId: "exec_1",
        appMode: window.ASSEMBLY_APP_MODE,
      }),
    ).toMatchObject({ valid: false })

    expect(
      buildValidatedWebSocketUrl({
        apiUrl: "http://localhost:8000",
        executionId: "exec_1",
        appMode: window.ASSEMBLY_APP_MODE,
      }),
    ).toMatchObject({ valid: false })

    // Even in genuine dev/desktop mode, arbitrary external runtime origins are rejected.
    vi.stubEnv("NEXT_PUBLIC_APP_MODE", "desktop")
    expect(
      buildValidatedWebSocketUrl({
        apiUrl: "https://attacker.example",
        executionId: "exec_1",
        appMode: "desktop",
      }),
    ).toMatchObject({ valid: false })
  })

  it("rejects malformed URLs, embedded credentials, unsafe schemes, and bad execution IDs", () => {
    for (const badApiUrl of [
      "",
      "not-a-url",
      "//assembly-backend.onrender.com",
      "ftp://assembly-backend.onrender.com",
      "javascript:alert(1)",
      "ws://localhost:8000",
      "https://user:pass@localhost:8000",
      "https://assembly-backend.onrender.com\n",
    ]) {
      expect(
        buildValidatedWebSocketUrl({
          apiUrl: badApiUrl,
          executionId: "exec_1",
          appMode: "dev",
        }),
      ).toMatchObject({ valid: false })
    }

    expect(
      buildValidatedWebSocketUrl({
        apiUrl: "http://localhost:8000",
        executionId: "../admin",
        appMode: "dev",
      }),
    ).toMatchObject({ valid: false })
  })
})
