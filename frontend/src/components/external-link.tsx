"use client"

import React, { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  isTauriDesktopRuntime,
  openExternalUrl,
  validateExternalUrl,
} from "@/lib/external-links"

export interface ExternalLinkProps extends React.ComponentProps<"a"> {
  /**
   * Forces confirmation dialog even outside Tauri desktop runtime (useful in tests).
   */
  requireConfirmation?: boolean
}

export function ExternalLink({
  href,
  onClick,
  requireConfirmation,
  children,
  ...props
}: ExternalLinkProps) {
  const [pendingDestination, setPendingDestination] = useState<{
    url: string
    hostname: string
  } | null>(null)

  const validation = validateExternalUrl(href)
  const shouldConfirm = requireConfirmation ?? isTauriDesktopRuntime()

  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)
    if (event.defaultPrevented) {
      return
    }

    if (!shouldConfirm) {
      if (!validation.valid && href && !href.startsWith("mailto:")) {
        event.preventDefault()
      }
      return
    }

    event.preventDefault()
    if (!validation.valid) {
      return
    }

    setPendingDestination({
      url: validation.url,
      hostname: validation.hostname,
    })
  }

  const handleConfirm = async () => {
    if (!pendingDestination) return
    const targetUrl = pendingDestination.url
    setPendingDestination(null)
    await openExternalUrl(targetUrl)
  }

  const safeHref = validation.valid
    ? href
    : href?.startsWith("mailto:") && !shouldConfirm
      ? href
      : undefined

  return (
    <>
      <a
        {...props}
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        onClick={handleClick}
      >
        {children}
      </a>
      <Dialog
        open={pendingDestination !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDestination(null)
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Open external link?</DialogTitle>
            <DialogDescription>
              This link will open in your default browser outside Assembly. Verify the destination
              host before continuing.
            </DialogDescription>
          </DialogHeader>
          {pendingDestination && (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-xs">
              <div className="text-muted-foreground">Destination host</div>
              <div
                className="mt-0.5 font-mono font-semibold text-foreground break-all"
                data-testid="external-link-hostname"
              >
                {pendingDestination.hostname}
              </div>
              <div className="mt-2 truncate text-muted-foreground" title={pendingDestination.url}>
                {pendingDestination.url}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setPendingDestination(null)}
            >
              Cancel
            </Button>
            <Button type="button" onClick={() => void handleConfirm()}>
              Open link
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
