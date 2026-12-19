/**
 * Typed environment configuration (no accounts, no Supabase).
 *
 * Desktop authentication tokens are never exposed on `window` or through a
 * generic token getter. See `desktop-auth.ts` for the Rust-owned trust boundary.
 */

declare global {
  interface Window {
    ASSEMBLY_API_URL?: string
    ASSEMBLY_APP_MODE?: string
  }
}

function hasTauriInvokeBridge(): boolean {
  if (typeof window === "undefined") return false
  const win = window as Window & {
    __TAURI__?: { core?: { invoke?: unknown } }
    __TAURI_INTERNALS__?: { invoke?: unknown }
  }
  return (
    typeof win.__TAURI__?.core?.invoke === "function" ||
    typeof win.__TAURI_INTERNALS__?.invoke === "function"
  )
}

export const env = {
  /** Base URL for the Assembly FastAPI backend. No trailing slash. */
  get apiUrl() {
    if (typeof window !== "undefined" && window.ASSEMBLY_API_URL) {
      return window.ASSEMBLY_API_URL
    }
    return process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000"
  },
  get NEXT_PUBLIC_APP_MODE() {
    // Build-time hosted web mode must never be downgraded at runtime.
    if (process.env.NEXT_PUBLIC_APP_MODE === "web") {
      return "web"
    }
    if (typeof window !== "undefined" && window.ASSEMBLY_APP_MODE) {
      return window.ASSEMBLY_APP_MODE
    }
    if (process.env.NEXT_PUBLIC_APP_MODE) {
      return process.env.NEXT_PUBLIC_APP_MODE
    }
    // Bundled Tauri desktop WebViews expose the Tauri IPC invoke bridge even
    // when NEXT_PUBLIC_APP_MODE is not explicitly injected at build time.
    if (hasTauriInvokeBridge()) {
      return "desktop"
    }
    return "dev"
  },
}
