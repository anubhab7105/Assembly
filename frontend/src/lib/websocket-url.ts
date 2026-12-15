import { env } from "@/lib/env"

/**
 * Trusted production backend origins configured for hosted Assembly deployments.
 * Keep aligned with frontend/vercel.json connect-src allowlist.
 * Runtime values like window.ASSEMBLY_API_URL must never expand this set.
 */
export const TRUSTED_PRODUCTION_BACKEND_ORIGINS = [
  "https://assembly-backend.onrender.com",
] as const

const LOCAL_DEV_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/
const UNSAFE_EXECUTION_ID_RE = /[/?#\u0000-\u001f\u007f\s]/

export type WebSocketUrlValidationResult =
  | { valid: true; url: string }
  | { valid: false; reason: string }

export interface BuildWebSocketUrlOptions {
  apiUrl: string
  executionId: string
  afterSeq?: number
  appMode?: string
  /**
   * Build-time/trusted API URL override for testing; defaults to process.env.NEXT_PUBLIC_API_URL.
   * Never pass window.ASSEMBLY_API_URL here.
   */
  trustedBuildApiUrl?: string
}

function parseHttpBaseUrl(rawUrl: string | undefined | null): URL | null {
  if (typeof rawUrl !== "string") return null
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return null
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_OR_WHITESPACE_RE.test(trimmed) || trimmed.startsWith("//")) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return null
  }
  return parsed
}

function getTrustedOrigins(
  trustedBuildApiUrl: string | undefined,
  allowInsecureSameOrigin: boolean,
): Set<string> {
  const allowed = new Set<string>(TRUSTED_PRODUCTION_BACKEND_ORIGINS)

  const buildUrl = parseHttpBaseUrl(trustedBuildApiUrl ?? process.env.NEXT_PUBLIC_API_URL)
  if (buildUrl && (allowInsecureSameOrigin || buildUrl.protocol === "https:")) {
    allowed.add(buildUrl.origin)
  }

  if (typeof window !== "undefined" && window.location?.origin) {
    const sameOrigin = parseHttpBaseUrl(window.location.origin)
    if (sameOrigin && (allowInsecureSameOrigin || sameOrigin.protocol === "https:")) {
      allowed.add(sameOrigin.origin)
    }
  }

  return allowed
}

function resolveEffectiveAppMode(requestedMode?: string): string {
  // Build-time web mode cannot be downgraded at runtime via window.ASSEMBLY_APP_MODE.
  if (process.env.NEXT_PUBLIC_APP_MODE === "web") {
    return "web"
  }
  return requestedMode ?? env.NEXT_PUBLIC_APP_MODE
}

/**
 * Validates the configured API destination against trusted application configuration
 * and constructs the execution WebSocket URL, preserving port and path prefixes.
 */
export function buildValidatedWebSocketUrl(
  options: BuildWebSocketUrlOptions,
): WebSocketUrlValidationResult {
  const { apiUrl, executionId, afterSeq = 0, appMode, trustedBuildApiUrl } = options

  if (
    typeof executionId !== "string" ||
    !executionId.trim() ||
    UNSAFE_EXECUTION_ID_RE.test(executionId)
  ) {
    return { valid: false, reason: "Invalid execution ID." }
  }

  const parsed = parseHttpBaseUrl(apiUrl)
  if (!parsed) {
    return { valid: false, reason: "Invalid or unsafe API base URL." }
  }

  const effectiveMode = resolveEffectiveAppMode(appMode)
  const isDevOrDesktop = effectiveMode === "dev" || effectiveMode === "desktop"

  if (!isDevOrDesktop && parsed.protocol !== "https:") {
    return { valid: false, reason: "Production WebSocket connections require HTTPS/WSS." }
  }

  const hostname = parsed.hostname.toLowerCase()
  const isLocalLoopback = LOCAL_DEV_HOSTNAMES.has(hostname)
  const trustedOrigins = getTrustedOrigins(trustedBuildApiUrl, isDevOrDesktop)

  const isPermitted = isDevOrDesktop
    ? isLocalLoopback || trustedOrigins.has(parsed.origin)
    : trustedOrigins.has(parsed.origin)

  if (!isPermitted) {
    return {
      valid: false,
      reason: `WebSocket destination origin is not in the trusted allowlist: ${parsed.origin}`,
    }
  }

  const wsUrl = new URL(parsed.origin)
  wsUrl.protocol = parsed.protocol === "https:" ? "wss:" : "ws:"
  const basePath = parsed.pathname.replace(/\/+$/, "")
  wsUrl.pathname = `${basePath}/api/executions/ws/${encodeURIComponent(executionId)}`
  if (Number.isFinite(afterSeq) && afterSeq > 0) {
    wsUrl.searchParams.set("after_seq", String(afterSeq))
  }

  return { valid: true, url: wsUrl.toString() }
}
