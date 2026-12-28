"use client"

import React, { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { ApiClient, type Catalog, type CatalogProvider } from "@/lib/api-client"
import {
  recordProviderVerification,
  startProviderVerificationScheduler,
} from "@/lib/provider-verification-scheduler"
import { isDesktopMode } from "@/lib/desktop-auth"
import { env } from "@/lib/env"
import { globalVault, watchSavedKeys, type VaultStatus } from "@/lib/key-vault"
import { useToast } from "@/components/ui/toast"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ArrowRight, CheckCircle2, ExternalLink, KeyRound, ShieldCheck, SlidersHorizontal } from "lucide-react"

const PROVIDER_LABEL: Record<string, string> = {
  gemini: "Google Gemini",
  google: "Google",
  groq: "Groq",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  cerebras: "Cerebras",
  nvidia: "NVIDIA",
  together: "Together AI",
  hyperbolic: "Hyperbolic",
  tavily: "Tavily Search",
}

/** Why a key can't be saved yet, by the state of the saved keys. */
const SETTINGS_STEP: Partial<Record<VaultStatus, string>> = {
  loading: "Your saved keys couldn't be read, so this key wasn't saved. Open Settings to see why.",
  locked: "Your saved keys are locked. Unlock them in Settings before saving new provider keys.",
  legacy: "Open Settings to migrate or forget your existing encrypted keys before saving new provider keys.",
}

function providerLabel(id: string) {
  return PROVIDER_LABEL[id] ?? id.charAt(0).toUpperCase() + id.slice(1)
}

function providerRoles(provider: CatalogProvider): string[] {
  const roles = new Set<string>()
  provider.models.forEach((model) => model.roles.forEach((role) => roles.add(role)))
  return [...roles].map((role) => role.charAt(0).toUpperCase() + role.slice(1))
}

function familyList(provider: CatalogProvider): string[] {
  return [...new Set(provider.models.map((model) => model.family))]
}

const noopSubscribe = () => () => {}

export default function ModelsPage() {
  const { toast } = useToast()
  const desktopMode = React.useSyncExternalStore(
    noopSubscribe,
    isDesktopMode,
    () => env.NEXT_PUBLIC_APP_MODE === "desktop",
  )
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [savedKeys, setSavedKeys] = useState<Record<string, string>>({})
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>("loading")
  const [loading, setLoading] = useState(true)
  const [provider, setProvider] = useState<CatalogProvider | null>(null)
  const [keyInput, setKeyInput] = useState("")
  const [testing, setTesting] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [messageTone, setMessageTone] = useState<"success" | "warning" | "danger">("success")

  const syncVault = useCallback(async (options?: { move: boolean }): Promise<VaultStatus> => {
    // Reading the vault can migrate keys, and the desktop app must leave them alone until issue #93.
    if (isDesktopMode()) return "loading"
    const vault = await globalVault.initialize(options).catch(() => null)
    const status = vault?.status ?? "loading"
    setSavedKeys(vault?.keys ?? {})
    setVaultStatus(status)
    return status
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    const [nextCatalog] = await Promise.all([ApiClient.catalog().catch(() => null), syncVault()])
    setCatalog(nextCatalog)
    setLoading(false)
  }, [syncVault])

  useEffect(() => {
    let active = true
    // Defer the first state write so the effect only starts the external fetch.
    queueMicrotask(() => {
      if (active) void load()
    })
    return () => {
      active = false
    }
  }, [load])

  useEffect(() => {
    if (desktopMode) return
    return watchSavedKeys(() => void syncVault({ move: false }))
  }, [desktopMode, syncVault])

  const providers = catalog?.providers.filter((item) => item.enabled) ?? []
  const connected = providers.filter((item) => !!savedKeys[item.id]).length
  const families = catalog?.families.length ?? 0
  const minimum = catalog?.minimum_families ?? 2

  const openKeyDialog = (nextProvider: CatalogProvider) => {
    if (isDesktopMode()) {
      return
    }
    setProvider(nextProvider)
    setKeyInput("")
    setMessage(null)
    setMessageTone("success")
  }

  const saveKey = async () => {
    if (!provider || !keyInput.trim() || testing) return
    if (isDesktopMode()) {
      setMessageTone("warning")
      setMessage("Desktop key management is not yet available until OS keyring integration (issue #93) is complete.")
      return
    }
    const key = keyInput.replace(/[\u200B-\u200D\uFEFF]/g, "").trim()
    setTesting(true)
    setMessage(null)
    const settingsStep = SETTINGS_STEP[await syncVault()]
    if (settingsStep) {
      setTesting(false)
      setMessageTone("warning")
      setMessage(settingsStep)
      return
    }
    try {
      await globalVault.setKey(provider.id, key)
      setSavedKeys((current) => ({ ...current, [provider.id]: key }))
    } catch (error) {
      setTesting(false)
      setMessageTone("danger")
      setMessage(error instanceof Error ? error.message : "Could not save this key on the device.")
      return
    }

    try {
      const result = await ApiClient.testKey(provider.id, key)
      const currentKey = globalVault.isUnlocked()
        ? await globalVault.getKey(provider.id).catch(() => null)
        : null
      if (currentKey !== key) {
        setTesting(false)
        return
      }
      const recorded = await recordProviderVerification(provider.id, key, {
        status: result.status,
        verification: result.verification,
      })
      if (!recorded) {
        setTesting(false)
        return
      }
      startProviderVerificationScheduler()
      setTesting(false)
      if (result.status === "valid") {
        setMessageTone("success")
        setMessage(result.message ?? `Connected to ${providerLabel(provider.id)}. The key is stored on this device only.`)
        toast({ title: "Key verified", description: result.message ?? `Connected to ${provider.id}.`, variant: "success" })
      } else if (result.status === "rate_limited") {
        setMessageTone("warning")
        setMessage(result.message ?? "The key is valid, but the provider is rate-limiting right now.")
      } else if (result.status === "model_unavailable") {
        setMessageTone("warning")
        setMessage(result.message ?? "The key is valid, but the configured model is unavailable to it.")
      } else if (result.status === "unreachable") {
        setMessageTone("warning")
        setMessage(result.message ?? "The key was saved, but the server could not be reached to test it.")
      } else {
        setMessageTone("danger")
        setMessage(result.message ?? "That key did not authenticate. Copy it again with no extra spaces.")
      }
    } catch {
      const currentKey = globalVault.isUnlocked()
        ? await globalVault.getKey(provider.id).catch(() => null)
        : null
      if (currentKey !== key) {
        setTesting(false)
        return
      }
      const recorded = await recordProviderVerification(provider.id, key, { status: "unreachable" })
      if (!recorded) {
        setTesting(false)
        return
      }
      startProviderVerificationScheduler()
      setTesting(false)
      setMessageTone("warning")
      setMessage("The key was saved, but the test request failed. Assembly will retry the provider check automatically.")
    }
  }

  return (
    <div className="cin-page cin-models-page">
      <main id="main-content" tabIndex={-1} className="cin-main">
        <div className="cin-shell cin-page-inner">
          <header className="cin-page-head">
            <div className="cin-page-head-copy">
              <span className="cin-kicker">Models</span>
              <h1 className="cin-title">Models and providers</h1>
              <p className="cin-lede">
                Assembly runs on free tiers only. Each provider you connect contributes a distinct model
                family, and a critic always comes from a different family than the position it attacks.
              </p>
            </div>
            <div className="cin-page-head-aside">
              <span className="cin-page-number">07 / 08</span>
              <Link href="/settings" className="cin-btn cin-btn-sm cin-btn-outline">
                <SlidersHorizontal className="size-4" aria-hidden />
                Manage keys
              </Link>
            </div>
          </header>

          {!loading && catalog && (
            <div className="cin-run-summary" aria-live="polite">
              <span>
                {desktopMode
                  ? "Key status unavailable"
                  : vaultStatus === "locked" || vaultStatus === "legacy"
                    ? "Saved keys are locked"
                    : `${connected} connected`}
              </span>
              <span>
                {families} famil{families === 1 ? "y" : "ies"} available
              </span>
              <span>{minimum} families minimum</span>
              <span>No quota percentages are guessed</span>
            </div>
          )}

          {loading ? (
            <div className="cin-model-grid" aria-busy="true" aria-label="Loading model providers">
              {[0, 1, 2, 3].map((index) => (
                <div key={index} className="cin-model-card">
                  <Skeleton className="mx-auto mt-2 h-[130px] w-[130px] rounded-full" />
                  <Skeleton className="mt-5 h-5 w-28" />
                  <Skeleton className="mt-3 h-3 w-full" />
                  <Skeleton className="mt-2 h-3 w-2/3" />
                </div>
              ))}
            </div>
          ) : !catalog ? (
            <div className="cin-empty-state">
              <span className="cin-kicker !mb-0">Unavailable</span>
              <h2>Provider list unavailable</h2>
              <p>
                Assembly could not load the free-provider catalog. Check that the local server is running,
                then retry. Keys already saved on this device are untouched.
              </p>
              <button type="button" className="cin-btn cin-btn-primary mt-6" onClick={() => void load()}>
                Retry
              </button>
            </div>
          ) : providers.length === 0 ? (
            <div className="cin-empty-state">
              <h2>No providers enabled</h2>
              <p>The backend catalog returned no enabled free providers. Check the server configuration.</p>
            </div>
          ) : (
            <div className="cin-model-grid">
              {providers.map((item) => {
                const isConnected = !!savedKeys[item.id]
                const roles = providerRoles(item)
                const familiesForProvider = familyList(item)
                return (
                  <article key={item.id} className="cin-model-card">
                    <div
                      className="cin-model-ring"
                      style={{ "--cin-value": isConnected ? 100 : 0 } as React.CSSProperties}
                      aria-hidden
                    >
                      <div className="cin-model-ring-center">
                        <strong>{item.models.length}</strong>
                        <span>model{item.models.length === 1 ? "" : "s"}</span>
                      </div>
                    </div>

                    <h2>{providerLabel(item.id)}</h2>
                    <p className="cin-model-roles">
                      {roles.length > 0 ? roles.join(" · ") : "Solver"}
                    </p>
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      {familiesForProvider.join(", ") || "unknown family"}
                      {!item.limits_ready && " · limits unverified"}
                    </p>

                    <div className="cin-model-foot">
                      {isConnected ? (
                        <span className="cin-model-state">
                          <CheckCircle2 className="mr-1.5 size-3.5" aria-hidden />
                          Connected
                        </span>
                      ) : desktopMode ? (
                        <span
                          data-testid={`desktop-key-unavailable-${item.id}`}
                          className="text-xs font-medium leading-snug text-muted-foreground"
                        >
                          <KeyRound className="mr-1.5 inline size-3.5 align-text-bottom" aria-hidden />
                          Key setup unavailable (issue #93)
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="cin-model-state is-idle bg-transparent"
                          onClick={() => openKeyDialog(item)}
                        >
                          <KeyRound className="mr-1.5 size-3.5" aria-hidden />
                          Add key
                        </button>
                      )}
                      {item.key_url && !isConnected && (
                        <a
                          href={item.key_url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="cin-model-key hover:text-brand"
                        >
                          free key
                          <ExternalLink className="ml-1 inline size-3" aria-hidden />
                        </a>
                      )}
                      {isConnected && (
                        <Link href="/settings" className="cin-model-key hover:text-brand">
                          manage
                        </Link>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}

          <section className="cin-cta mt-8" aria-label="Free tier policy">
            <div>
              <span className="cin-kicker">Free by design</span>
              <h2>Bring your own key.</h2>
              <p>
                {desktopMode
                  ? "Desktop key management is not yet available. Browser-profile key storage is disabled in desktop mode until Windows Credential Manager / OS keyring integration is completed in issue #93. Use the supported local web workspace to configure provider keys today."
                  : "There is no shared operator key and no billing path. A provider's limits are checked before it can join a run, and saved keys are stored locally in this browser profile (IndexedDB with a localStorage fallback) as readable text unless you add a passphrase, then sent transiently to the configured backend for tests and runs."}
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Link href="/settings" className="cin-btn cin-btn-primary">
                <ShieldCheck className="size-4" aria-hidden />
                Open key settings
              </Link>
              <Link href="/chat" className="cin-btn cin-btn-outline">
                Start an investigation
                <ArrowRight className="size-4" aria-hidden />
              </Link>
            </div>
          </section>
        </div>
      </main>

      {!desktopMode && (
        <Dialog open={!!provider} onOpenChange={(open) => !open && !testing && setProvider(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add {provider ? providerLabel(provider.id) : "provider"} key</DialogTitle>
              <DialogDescription>
                Stored locally in this browser profile as readable text unless you added a passphrase. Sent to the
                configured backend and provider only for tests and runs; never written to the backend
                database, disk, or logs.
              </DialogDescription>
            </DialogHeader>

            <div className="cin-add-key-form">
              <label htmlFor="model-provider-key" className="text-xs font-semibold text-foreground">
                API key
              </label>
              <input
                id="model-provider-key"
                type="password"
                value={keyInput}
                onChange={(event) => setKeyInput(event.target.value)}
                placeholder="Paste the free key…"
                autoComplete="off"
                spellCheck="false"
              />
              {message && (
                <p
                  role="status"
                  className={`text-xs leading-relaxed ${
                    messageTone === "danger"
                      ? "text-danger"
                      : messageTone === "warning"
                        ? "text-warning"
                        : "text-success"
                  }`}
                >
                  {message}
                </p>
              )}
              <button
                type="button"
                className="cin-btn cin-btn-primary w-full"
                onClick={() => void saveKey()}
                disabled={!keyInput.trim() || testing}
              >
                {testing ? "Testing…" : "Test & save"}
              </button>
              {provider?.key_url && (
                <a
                  href={provider.key_url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="text-center text-xs text-brand hover:underline"
                >
                  Get a free {providerLabel(provider.id)} key
                </a>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
