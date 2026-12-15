import { env } from "@/lib/env"

export type ExternalUrlValidationResult =
  | {
      valid: true
      url: string
      hostname: string
      protocol: "http:" | "https:"
    }
  | {
      valid: false
      reason: string
    }

const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/

/**
 * Strictly validates an external URL for safe browser/Tauri opening.
 * Rejects malformed URLs, embedded credentials, control characters,
 * and any scheme other than http: or https:.
 */
export function validateExternalUrl(
  rawUrl: string | undefined | null,
): ExternalUrlValidationResult {
  if (typeof rawUrl !== "string") {
    return { valid: false, reason: "Missing URL." }
  }

  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { valid: false, reason: "Empty URL." }
  }

  if (CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
    return { valid: false, reason: "URL contains invalid whitespace or control characters." }
  }

  if (trimmed.startsWith("//")) {
    return { valid: false, reason: "Protocol-relative URLs are not allowed." }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { valid: false, reason: "Malformed URL." }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, reason: `Unsupported URL scheme: ${parsed.protocol}` }
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: "URLs with embedded credentials are not allowed." }
  }

  const hostname = parsed.hostname.toLowerCase()
  if (!hostname || hostname.includes("@") || CONTROL_OR_WHITESPACE_RE.test(hostname)) {
    return { valid: false, reason: "Invalid hostname." }
  }

  return {
    valid: true,
    url: parsed.toString(),
    hostname,
    protocol: parsed.protocol,
  }
}

type TauriWindow = Window & {
  __TAURI__?: {
    opener?: {
      openUrl?: (url: string) => Promise<void>
    }
  }
  __TAURI_INTERNALS__?: {
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  }
}

export function isTauriDesktopRuntime(): boolean {
  if (env.NEXT_PUBLIC_APP_MODE === "desktop") {
    return true
  }
  if (typeof window === "undefined") {
    return false
  }
  const win = window as TauriWindow
  return Boolean(win.__TAURI__?.opener || win.__TAURI_INTERNALS__?.invoke)
}

/**
 * Opens a validated external URL via the Tauri opener in desktop mode,
 * or via window.open(..., "_blank", "noopener,noreferrer") otherwise.
 * Rejects any URL that fails strict validation without invoking an opener.
 */
export async function openExternalUrl(rawUrl: string): Promise<boolean> {
  const validated = validateExternalUrl(rawUrl)
  if (!validated.valid || typeof window === "undefined") {
    return false
  }

  const win = window as TauriWindow
  if (isTauriDesktopRuntime()) {
    if (typeof win.__TAURI__?.opener?.openUrl === "function") {
      await win.__TAURI__.opener.openUrl(validated.url)
      return true
    }
    if (typeof win.__TAURI_INTERNALS__?.invoke === "function") {
      await win.__TAURI_INTERNALS__.invoke("plugin:opener|open_url", {
        url: validated.url,
      })
      return true
    }
  }

  window.open(validated.url, "_blank", "noopener,noreferrer")
  return true
}
