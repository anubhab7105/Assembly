"use client"

import React, { useEffect, useRef } from "react"
import type { CatalogProvider } from "@/lib/api-client"
import { ExternalLink } from "@/components/external-link"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

function daysAgo(days: number | null | undefined): string {
  if (typeof days !== "number") return ""
  return ` (${days} ${days === 1 ? "day" : "days"} ago)`
}

/** Asks before one run may use quota limits that nobody has checked for a while. */
export function StaleQuotaDialog({
  open,
  providers,
  onCancel,
  onAccept,
  questionRef,
}: {
  open: boolean
  providers: CatalogProvider[]
  onCancel: () => void
  onAccept: () => void
  /** Gets the focus after "Continue", because the button that opened the dialog is gone then. */
  questionRef: React.RefObject<HTMLElement | null>
}) {
  const accepted = useRef(false)
  useEffect(() => {
    if (open) accepted.current = false
  }, [open])
  const maxAge = providers[0]?.quota_stale_after_days ?? 14
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel() }}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        data-testid="stale-quota-dialog"
        finalFocus={() => (accepted.current ? questionRef.current : true)}
      >
        <DialogHeader>
          <DialogTitle>Use outdated quota information?</DialogTitle>
          <DialogDescription>
            Some provider quota information has not been verified within the recommended {maxAge}-day period.
            Assembly can continue using the previously recorded limits, but these values may no longer match the
            provider&apos;s actual quotas.
          </DialogDescription>
        </DialogHeader>
        <ul aria-label="Affected providers" className="space-y-2">
          {providers.map((provider) => (
            <li key={provider.id} className="rounded-lg border border-border bg-muted/40 p-3 text-xs">
              <p className="font-semibold text-foreground">{provider.id}</p>
              <p className="mt-1 text-muted-foreground">
                Last verified {provider.quota_last_verified}{daysAgo(provider.quota_age_days)}
              </p>
              {provider.quota_source && (
                <p className="mt-1 [overflow-wrap:anywhere] text-muted-foreground">
                  Source:{" "}
                  {provider.quota_source.startsWith("https://") ? (
                    <ExternalLink href={provider.quota_source} className="underline underline-offset-2 hover:text-foreground">
                      {provider.quota_source}
                    </ExternalLink>
                  ) : (
                    provider.quota_source
                  )}
                </p>
              )}
            </li>
          ))}
        </ul>
        <div className="space-y-2 text-xs leading-relaxed text-muted-foreground">
          <p>This may result in:</p>
          <ul className="list-disc space-y-0.5 pl-5">
            <li>Incorrect capacity estimates.</li>
            <li>Unexpected rate-limit responses (429).</li>
            <li>Provider request failures or interruptions.</li>
            <li>Reduced execution capacity or incomplete investigations.</li>
          </ul>
          <p>
            Your provider may have changed its limits since the recorded verification date. Assembly cannot guarantee
            that the last-known values are still accurate.
          </p>
          <p>
            Your original quota metadata will remain unchanged. This override applies only to the next investigation.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>Cancel</Button>
          <Button
            onClick={() => {
              accepted.current = true
              onAccept()
            }}
          >
            Continue once with last-known limits
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
