"use client"

import React, { useState } from "react"
import { Button } from "@/components/ui/button"
import { startDesktopBackend } from "@/lib/desktop-auth"
import { AlertTriangle } from "lucide-react"

/** Reachability fallback when /api/catalog fails: never a silent empty page. */
export function ServerStatusBanner({
  url,
  desktop = false,
  onRetry,
}: {
  url?: string | null
  desktop?: boolean
  onRetry: () => void
}) {
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)

  const retry = async () => {
    if (desktop) {
      setStarting(true)
      setStartError(null)
      try {
        await startDesktopBackend()
      } catch (error) {
        setStartError(error instanceof Error ? error.message : "The desktop backend didn't start.")
      }
      setStarting(false)
    }
    onRetry()
  }

  const heading = desktop
    ? url
      ? `Can't reach the local desktop backend at ${url}`
      : "Can't reach the local desktop backend"
    : `Can't reach the Assembly server at ${url ?? ""}`

  const detail = desktop
    ? "Retry starts the backend again if it stopped. This is a connection problem, not a key or permission issue."
    : "Check the backend is running and reachable from this browser. This is a connection problem, not a key or permission issue."

  return (
    <div
      data-testid="server-unreachable-banner"
      className="flex items-center justify-between gap-4 rounded-xl border border-danger/30 bg-danger/10 p-4"
      role="alert"
    >
      <div className="text-sm text-danger">
        <p className="flex items-center gap-2 font-medium">
          <AlertTriangle className="size-4 shrink-0" />
          <span>{heading}</span>
        </p>
        <p className="mt-1 text-xs opacity-80">{detail}</p>
        {startError && <p className="mt-1 text-xs">{startError}</p>}
      </div>
      <Button size="sm" variant="outline" disabled={starting} onClick={() => void retry()}>
        {starting ? "Starting…" : "Retry"}
      </Button>
    </div>
  )
}
