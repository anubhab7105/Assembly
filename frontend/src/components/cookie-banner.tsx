"use client"

import React, { useSyncExternalStore } from "react"
import Link from "next/link"
import { persistCookieBannerDismissal, shouldShowCookieBanner } from "@/lib/cookie-choice"

const COOKIE_CHOICE_EVENT = "assembly:cookie-choice-change"
let dismissedInMemory = false

function subscribeCookieChoice(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {}
  window.addEventListener("storage", onStoreChange)
  window.addEventListener(COOKIE_CHOICE_EVENT, onStoreChange)
  return () => {
    window.removeEventListener("storage", onStoreChange)
    window.removeEventListener(COOKIE_CHOICE_EVENT, onStoreChange)
  }
}

function getCookieBannerSnapshot() {
  if (typeof window === "undefined") return false
  if (dismissedInMemory) return false
  try {
    return shouldShowCookieBanner(window.localStorage.getItem("assembly:cookie-choice"))
  } catch {
    return true
  }
}

// Match the server's first render. useSyncExternalStore switches to the
// browser snapshot after hydration, so reading localStorage won't mismatch SSR.
function getServerCookieBannerSnapshot() {
  return false
}

/** Informational notice; dismissing it does not enable or disable cookies. */
export function CookieBanner() {
  const visible = useSyncExternalStore(
    subscribeCookieChoice,
    getCookieBannerSnapshot,
    getServerCookieBannerSnapshot,
  )

  const dismiss = () => {
    dismissedInMemory = true
    try {
      persistCookieBannerDismissal(window.localStorage)
    } catch {
      // The choice remains effective for this page session if storage is blocked.
    }
    window.dispatchEvent(new Event(COOKIE_CHOICE_EVENT))
  }

  if (!visible) return null

  return (
    <div
      role="region"
      aria-label="Cookie notice"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card/95 px-4 py-3 backdrop-blur sm:px-6"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="max-w-2xl text-xs text-muted-foreground">
          This notice is informational. The Assembly frontend does not intentionally set application cookies; it stores settings and history in browser storage. Hosting and external providers may process requests under their own policies. Your dismissal is saved on this device.{" "}
          <Link href="/cookies" className="font-medium text-foreground underline decoration-brand/50 underline-offset-4 hover:text-brand">
            Cookie policy
          </Link>
        </p>
        <div className="flex flex-none items-center gap-2">
          <button
            type="button"
            onClick={dismiss}
            className="inline-flex min-h-11 items-center rounded-lg bg-brand px-5 text-sm font-semibold text-brand-foreground"
          >
            Dismiss
          </button>
        </div>
      </div>
    </div>
  )
}
