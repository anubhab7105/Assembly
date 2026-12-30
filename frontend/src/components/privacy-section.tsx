"use client";

import React, { useEffect, useState } from "react";
import {
  PRIVACY_ACK_KEY,
  WEB_PRIVACY_PARAGRAPHS,
  DESKTOP_PRIVACY_PARAGRAPHS,
  providerNoteFor,
  type EnabledProviderNote,
} from "@/lib/privacy-notice";
import { storage } from "@/lib/storage";
import { env } from "@/lib/env";
import { Button } from "@/components/ui/button";
import { Shield } from "lucide-react";

/** What each provider says about its data handling. Desktop Settings shows only this part. */
export function ProviderPrivacyNotes({ providers }: { providers: EnabledProviderNote[] }) {
  if (providers.length === 0) return null;
  return (
    <div data-testid="provider-privacy-notes" className="text-sm text-muted-foreground">
      <p className="font-medium text-foreground">Provider-specific privacy notes</p>
      <ul className="mt-1 space-y-1">
        {providers.map((provider) => (
          <li key={provider.id}>
            <span className="font-mono font-medium text-foreground">
              {provider.id}
            </span>
            {": "}
            {providerNoteFor(provider)}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PrivacySection({
  providers,
}: {
  providers: EnabledProviderNote[];
}) {
  const [ackAt, setAckAt] = useState<string | null>(null);
  const paragraphs = env.NEXT_PUBLIC_APP_MODE === "desktop"
    ? DESKTOP_PRIVACY_PARAGRAPHS
    : WEB_PRIVACY_PARAGRAPHS;

  useEffect(() => {
    storage
      .getSetting(PRIVACY_ACK_KEY)
      .then((raw) => {
        if (!raw) {
          setAckAt(null);
          return;
        }
        try {
          setAckAt((JSON.parse(raw) as { acknowledged_at?: string }).acknowledged_at ?? null);
        } catch {
          setAckAt(null);
        }
      })
      .catch(() => {});
  }, []);

  return (
    <section
      data-testid="privacy-section"
      className="rounded-xl border border-border bg-card p-4 space-y-4"
    >
      <h3 className="text-sm font-semibold">Privacy</h3>

      <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3.5 text-xs text-white/80 leading-relaxed flex items-start gap-2.5">
        <Shield className="size-4 text-brand shrink-0 mt-0.5" />
        <p>
          Saved keys are stored locally in this browser profile in IndexedDB with a localStorage fallback, by default without a vault passphrase or application-level encryption. Anyone with access to this browser profile or same-origin JavaScript, including injected code in an XSS incident, can read them. You can add a passphrase in Settings to encrypt them; a script on the page can still read them while they are unlocked. History and settings are not encrypted by Assembly.
        </p>
      </div>

      <div className="space-y-2 text-sm text-muted-foreground">
        {paragraphs.map((paragraph, index) => (
          <p key={index}>{paragraph}</p>
        ))}
        <ProviderPrivacyNotes providers={providers} />
      </div>
      {ackAt && <p className="text-xs text-muted-foreground">Acknowledged: {ackAt}</p>}
      <Button
        variant="outline"
        size="sm"
        data-testid="privacy-review-again"
        onClick={() => storage.setSetting(PRIVACY_ACK_KEY, "")}
      >
        Review again
      </Button>
    </section>
  );
}
