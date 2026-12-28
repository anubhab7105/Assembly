"use client";

import React, { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { KeysManager } from "@/components/keys-manager";
import { PrivacySection, ProviderPrivacyNotes } from "@/components/privacy-section";
import { ServerStatusBanner } from "@/components/server-status-banner";
import { ApiClient } from "@/lib/api-client";
import { getDesktopBackendDisplayUrl, isDesktopTauriRuntime } from "@/lib/desktop-auth";
import { env } from "@/lib/env";
import { X } from "lucide-react";

const noopSubscribe = () => () => {};

export default function SetupPage() {
  const [notes, setNotes] = useState<{ id: string; privacy_note?: string | null }[]>([]);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [catalogFailureDesktop, setCatalogFailureDesktop] = useState(false);
  const [desktopBackendUrl, setDesktopBackendUrl] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const desktopMode = useSyncExternalStore(
    noopSubscribe,
    () => env.NEXT_PUBLIC_APP_MODE === "desktop" || isDesktopTauriRuntime(),
    () => env.NEXT_PUBLIC_APP_MODE === "desktop",
  );

  useEffect(() => {
    let cancelled = false;
    ApiClient.catalog()
      .then((c) => {
        if (cancelled) return;
        setCatalogFailed(false);
        setCatalogFailureDesktop(false);
        setNotes(
          c.providers
            .filter((p) => p.enabled)
            .map((p) => ({ id: p.id, privacy_note: (p as { privacy_note?: string | null }).privacy_note ?? null })),
        );
      })
      .catch(() => {
        if (cancelled) return;
        setNotes([]);
        setCatalogFailed(true);
        const desktop = isDesktopTauriRuntime();
        setCatalogFailureDesktop(desktop);
        if (desktop) {
          setDesktopBackendUrl(null);
          void getDesktopBackendDisplayUrl().then((endpoint) => {
            if (!cancelled) setDesktopBackendUrl(endpoint);
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [retryTick]);

  return (
    <div className="assembly-settings-page min-h-screen pb-20">
      {/* Marigold Yellow Header */}
      <header className="assembly-settings-heading relative">
        <div className="w-full px-6 sm:px-10 lg:px-12 py-7 sm:py-9">
          <div className="max-w-2xl pr-16 sm:pr-24">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#000000]">
              {desktopMode ? (
                "Desktop key management"
              ) : (
                <>
                  <span className="assembly-settings-add-word">Add</span> your free keys
                </>
              )}
            </h1>
            <p className="text-sm text-[#000000]/80 mt-1 leading-relaxed font-medium">
              {desktopMode
                ? "Temporarily unavailable in the experimental desktop app until OS keyring integration is complete."
                : "Configure at least two ready model families. Three are recommended; providers with unverified quota limits are excluded from runs."}
            </p>
          </div>
        </div>

        {/* Top-Right Corner Close Button */}
        <Link
          href="/chat"
          className="assembly-settings-close-btn absolute top-3.5 right-4 sm:top-4 sm:right-6 shrink-0"
          aria-label="Back to investigation"
          title="Back to investigation"
        >
          <X className="size-4" />
          <span className="sr-only">Back to investigation</span>
        </Link>
      </header>

      {/* Content */}
      <main id="main-content" tabIndex={-1} className="assembly-settings-main mx-auto space-y-8">
        {desktopMode ? (
          <section
            data-testid="desktop-keys-unavailable"
            className="rounded-2xl border border-border/80 bg-card/80 p-6 sm:p-8 space-y-4 max-w-2xl"
          >
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#eaa221]">
              Experimental desktop app
            </p>
            <h2 className="text-xl font-semibold text-foreground">
              Desktop key management is not yet available.
            </h2>
            <p className="text-sm leading-6 text-muted-foreground">
              To avoid storing API keys in the WebView browser profile instead of Windows Credential
              Manager, Settings key saving and clearing are disabled in desktop mode until OS keyring
              integration is completed in{" "}
              <a
                href="https://github.com/anubhab7105/Assembly/issues/93"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 text-foreground hover:text-[#eaa221]"
              >
                issue #93
              </a>
              . Use the supported local web workspace if you need to configure provider keys today.
            </p>
            <ProviderPrivacyNotes providers={notes} />
            <div className="pt-2">
              <Link
                href="/chat"
                className="inline-flex min-h-10 items-center rounded-full bg-[#eaa221] px-5 py-2 text-sm font-semibold text-black transition hover:bg-[#f2b94e]"
              >
                Back to investigation
              </Link>
            </div>
          </section>
        ) : (
          <>
            {catalogFailed && (
              <ServerStatusBanner
                desktop={catalogFailureDesktop}
                url={catalogFailureDesktop ? desktopBackendUrl : env.apiUrl}
                onRetry={() => setRetryTick((t) => t + 1)}
              />
            )}
            <div key={retryTick}>
              <KeysManager />
            </div>
            <div className="sr-only">
              <PrivacySection providers={notes} />
            </div>
          </>
        )}
      </main>
    </div>
  )
}
