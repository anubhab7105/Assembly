"use client"

import React from "react"
import { Button } from "@/components/ui/button"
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
  const heading = desktop
    ? url
      ? `Can't reach the local desktop backend at ${url}`
      : "Can't reach the local desktop backend"
    : `Can't reach the Assembly server at ${url ?? ""}`

  const detail = desktop
    ? "Check that the desktop backend sidecar finished starting and retry. This is a connection problem, not a key or permission issue."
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
      </div>
      <Button size="sm" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  )
}
