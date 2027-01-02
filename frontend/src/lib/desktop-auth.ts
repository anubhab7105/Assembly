/**
 * Desktop Tauri IPC authentication bridge.
 *
 * Trust boundary:
 * - The master per-launch desktop token lives exclusively in Tauri Rust state
 *   and the loopback Python sidecar. It is never retrieved by JavaScript and
 *   never stored on `window`, in browser storage, or in URLs.
 * - Allow-listed JSON API calls are executed directly by Rust via
 *   `desktop_backend_request`.
 * - Browser-native streaming transports (`POST /api/run` SSE and
 *   `WS /api/executions/ws/{id}`) obtain single-use, short-lived, scope-bound
 *   tickets just-in-time and never cache or expose them globally.
 */

import { env } from "./env"

type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

interface TauriWindow extends Window {
  __TAURI__?: {
    core?: {
      invoke?: TauriInvoke
    }
  }
  __TAURI_INTERNALS__?: {
    invoke?: TauriInvoke
  }
}

interface BackendInfo {
  running: boolean
  port: number | null
  api_url: string | null
}

interface DesktopApiResponse {
  status: number
  status_text: string
  body: string
}

interface ScopedTicketResponse {
  ticket: string
  expires_in: number
  scope: string
  api_url: string
}

export interface DesktopStreamGrant {
  ticket: string
  apiUrl: string
}

export type DesktopOperation =
  | { op: "catalog" }
  | { op: "providers_status" }
  | { op: "providers_freshness" }
  | { op: "preflight"; body: Record<string, unknown> }
  | { op: "keys_list" }
  | { op: "keys_save"; provider: string; key: string }
  | { op: "keys_delete"; provider: string }
  | { op: "keys_clear" }
  | { op: "keys_test"; body: Record<string, unknown> }
  | { op: "execution_cancel"; execution_id: string }
  | { op: "run_cancel"; run_id: string }

const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/
const EXECUTION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

function getTauriInvoke(): TauriInvoke | null {
  if (typeof window === "undefined") return null
  const win = window as TauriWindow
  if (typeof win.__TAURI__?.core?.invoke === "function") {
    return win.__TAURI__.core.invoke
  }
  if (typeof win.__TAURI_INTERNALS__?.invoke === "function") {
    return win.__TAURI_INTERNALS__.invoke
  }
  return null
}

export function isDesktopTauriRuntime(): boolean {
  if (process.env.NEXT_PUBLIC_APP_MODE === "web") {
    return false
  }
  return env.NEXT_PUBLIC_APP_MODE === "desktop" && getTauriInvoke() !== null
}

/** Desktop builds and Tauri WebViews keep keys in the OS keyring, never in the browser profile. */
export function isDesktopMode(): boolean {
  return env.NEXT_PUBLIC_APP_MODE === "desktop" || isDesktopTauriRuntime()
}

export function sanitizeDesktopError(message: string, sensitiveValues: string[] = []): string {
  let clean = message
  for (const secret of sensitiveValues) {
    if (secret && clean.includes(secret)) {
      clean = clean.split(secret).join("***")
    }
  }
  return clean
    .replace(/(ASSEMBLY_TOKEN=)[^\s&"'}\]]+/gi, "$1***")
    .replace(/(X-Assembly-Token\s*:\s*)\S+/gi, "$1***")
    .replace(/(Authorization\s*:\s*Bearer\s+)\S+/gi, "$1***")
}

/** Rust commands reject with a plain string. */
function rethrowDesktopError(error: unknown): never {
  throw error instanceof Error ? error : new Error(sanitizeDesktopError(String(error)))
}

/** The backend's own explanation, for example that the OS keyring is locked. */
function errorDetail(body: string): string {
  try {
    const { detail } = JSON.parse(body) as { detail?: unknown }
    return typeof detail === "string" ? detail : ""
  } catch {
    return ""
  }
}

export async function resolveDesktopApiUrl(): Promise<string> {
  if (!isDesktopTauriRuntime()) {
    return env.apiUrl
  }
  const invoke = getTauriInvoke()
  if (!invoke) {
    return env.apiUrl
  }
  const info = await invoke<BackendInfo>("get_desktop_backend_info")
  if (!info.running || !info.api_url || !LOOPBACK_URL_RE.test(info.api_url)) {
    throw new Error("Desktop backend is not ready.")
  }
  return info.api_url
}

/** Starts the backend again if it stopped. Does nothing while it is running. */
export async function startDesktopBackend(): Promise<void> {
  const invoke = getTauriInvoke()
  if (!invoke) {
    throw new Error("Desktop IPC bridge is unavailable.")
  }
  await invoke<BackendInfo>("start_desktop_backend").catch(rethrowDesktopError)
}

export async function getDesktopBackendDisplayUrl(): Promise<string | null> {
  if (!isDesktopTauriRuntime()) {
    return null
  }
  const invoke = getTauriInvoke()
  if (!invoke) {
    return null
  }
  try {
    const info = await invoke<BackendInfo>("get_desktop_backend_info")
    if (info.running && info.api_url && LOOPBACK_URL_RE.test(info.api_url)) {
      return info.api_url
    }
  } catch {
    // Display-only lookup must not mutate the streaming URL cache.
  }
  return null
}

export async function desktopBackendRequest<T>(operation: DesktopOperation): Promise<T> {
  const invoke = getTauriInvoke()
  if (!invoke) {
    throw new Error("Desktop IPC bridge is unavailable.")
  }
  const response = await invoke<DesktopApiResponse>("desktop_backend_request", { operation })
    .catch(rethrowDesktopError)
  if (response.status < 200 || response.status >= 300) {
    const status = `API Error: ${response.status} ${response.status_text}`.trim()
    const detail = errorDetail(response.body)
    throw new Error(sanitizeDesktopError(detail ? `${status}. ${detail}` : status))
  }
  if (!response.body) {
    return undefined as T
  }
  return JSON.parse(response.body) as T
}

export async function acquireRunStreamTicket(): Promise<DesktopStreamGrant> {
  const invoke = getTauriInvoke()
  if (!invoke) {
    throw new Error("Desktop IPC bridge is unavailable.")
  }
  const result = await invoke<ScopedTicketResponse>("mint_desktop_run_ticket")
  if (
    !result ||
    typeof result.ticket !== "string" ||
    !result.ticket ||
    result.scope !== "run_stream" ||
    typeof result.api_url !== "string" ||
    !LOOPBACK_URL_RE.test(result.api_url)
  ) {
    throw new Error("Failed to acquire desktop run stream ticket.")
  }
  return { ticket: result.ticket, apiUrl: result.api_url }
}

export async function acquireExecutionWsTicket(executionId: string): Promise<DesktopStreamGrant> {
  if (!EXECUTION_ID_RE.test(executionId)) {
    throw new Error("Invalid execution ID for desktop WebSocket authentication.")
  }
  const invoke = getTauriInvoke()
  if (!invoke) {
    throw new Error("Desktop IPC bridge is unavailable.")
  }
  const result = await invoke<ScopedTicketResponse>("mint_desktop_ws_ticket", { executionId })
  if (
    !result ||
    typeof result.ticket !== "string" ||
    !result.ticket ||
    result.scope !== "execution_ws" ||
    typeof result.api_url !== "string" ||
    !LOOPBACK_URL_RE.test(result.api_url)
  ) {
    throw new Error("Failed to acquire desktop WebSocket ticket.")
  }
  return { ticket: result.ticket, apiUrl: result.api_url }
}
