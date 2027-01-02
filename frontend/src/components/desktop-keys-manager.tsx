"use client"

import React, { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { useToast } from "@/components/ui/toast"
import { ApiClient, type KeyTestResult } from "@/lib/api-client"
import { startDesktopBackend } from "@/lib/desktop-auth"
import { detectProviderByPrefix } from "@/lib/key-setup"

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "The desktop backend didn't answer."
}

function resultText(result: KeyTestResult | null | undefined): string {
  if (!result) return "Saved"
  if (result.status === "valid") return "Saved and checked"
  return `Saved, but: ${result.message ?? "the check didn't finish."}`
}

/**
 * Keys of the desktop app. They are saved in the OS keyring (Windows Credential Manager) by the
 * local backend, which also reads them for a run. This page only learns which providers have one.
 * A new `retryTick` reads the list again. `onRestart` runs after the backend was started from here.
 */
export function DesktopKeysManager({ providers, retryTick, onRestart }: {
  providers: { id: string; name: string }[]
  retryTick?: number
  onRestart?: () => void
}) {
  const { toast } = useToast()
  const choices = [...providers, { id: "tavily", name: "Tavily Search (optional)" }]
  const [savedIds, setSavedIds] = useState<string[] | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [results, setResults] = useState<Record<string, KeyTestResult | null>>({})
  const [providerId, setProviderId] = useState(choices[0].id)
  const [keyInput, setKeyInput] = useState("")
  const [busy, setBusy] = useState(false)

  const latestRead = useRef(0)

  const reload = useCallback(async () => {
    // A slow read must not replace the list that a later one has shown.
    const read = ++latestRead.current
    try {
      const ids = await ApiClient.desktopKeyIds()
      if (read !== latestRead.current) return
      setSavedIds(ids)
      setReadError(null)
    } catch (error) {
      if (read !== latestRead.current) return
      setSavedIds(null)
      setReadError(errorText(error))
    }
  }, [])

  useEffect(() => {
    queueMicrotask(() => void reload())
  }, [reload, retryTick])

  /** Runs one change at a time. Afterwards, the list shows what the keyring really holds. */
  const change = async (failure: string, work: () => Promise<void>) => {
    setBusy(true)
    try {
      await work()
    } catch (error) {
      toast({ title: failure, description: errorText(error), variant: "danger", duration: 12_000 })
    }
    await reload()
    setBusy(false)
  }

  const save = () => {
    const key = keyInput.replace(/[\u200B-\u200D\uFEFF]/g, "").trim()
    if (!key || busy) return
    void change("Couldn't save and check the key", async () => {
      // The last check was for the key that this one replaces.
      setResults((current) => ({ ...current, [providerId]: null }))
      const result = await ApiClient.saveDesktopKey(providerId, key)
      setResults((current) => ({ ...current, [providerId]: result }))
      setKeyInput("")
    })
  }

  const remove = (id: string, name: string) => {
    if (!confirm(`Remove the ${name} key from Windows Credential Manager?`)) return
    void change("Couldn't remove the key", () => ApiClient.deleteDesktopKey(id))
  }

  const removeAll = () => {
    if (!confirm("Remove all Assembly keys from Windows Credential Manager? This cannot be undone.")) return
    void change("Couldn't remove all keys", () => ApiClient.clearAllKeys())
  }

  const saved = choices.filter(({ id }) => savedIds?.includes(id))

  return (
    <section
      data-testid="desktop-keys-manager"
      className="max-w-2xl space-y-6 rounded-2xl border border-border/80 bg-card/80 p-6 sm:p-8"
    >
      <p className="text-sm leading-6 text-muted-foreground">
        Keys are saved in Windows Credential Manager for your Windows account, not in this app&apos;s
        browser storage. The local backend sends a key only to its own provider.
      </p>

      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        <div className="flex flex-col gap-3 sm:flex-row">
          <label htmlFor="desktop-key-provider" className="sr-only">Provider</label>
          <select
            id="desktop-key-provider"
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
            disabled={busy}
            className="rounded-xl border border-border bg-background px-3 py-2.5 text-sm text-foreground"
          >
            {choices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          <label htmlFor="desktop-key-input" className="sr-only">API key</label>
          <input
            id="desktop-key-input"
            type="password"
            placeholder="Paste the API key"
            value={keyInput}
            onChange={(event) => {
              setKeyInput(event.target.value)
              const detected = detectProviderByPrefix(event.target.value)
              if (detected) setProviderId(detected)
            }}
            disabled={busy}
            autoComplete="off"
            spellCheck="false"
            className="min-w-0 flex-1 rounded-xl border border-border bg-muted/60 px-4 py-2.5 font-mono text-sm"
          />
          <Button type="submit" disabled={busy || !keyInput.trim()} data-testid="desktop-key-save">
            {busy ? "Working…" : "Save key"}
          </Button>
        </div>
      </form>

      {readError ? (
        <div role="alert" data-testid="desktop-keys-error" className="space-y-2 text-sm text-danger">
          <p>Your saved keys couldn&apos;t be read. {readError}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void change("The desktop backend didn't start", async () => {
              await startDesktopBackend()
              onRestart?.()
            })}
          >
            Try again
          </Button>
        </div>
      ) : savedIds === null ? (
        <p className="text-sm text-muted-foreground">Reading saved keys…</p>
      ) : saved.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No keys saved yet. A run needs keys for at least two model families.
        </p>
      ) : (
        <>
          <ul className="divide-y divide-border/60">
            {saved.map(({ id, name }) => (
              <li key={id} data-testid={`desktop-key-${id}`} className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">{name}</p>
                  <p className="text-xs text-muted-foreground">{resultText(results[id])}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={`Remove ${name} key`}
                  onClick={() => remove(id, name)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
          <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid="desktop-keys-clear" onClick={removeAll}>
            Remove all keys
          </Button>
        </>
      )}
    </section>
  )
}
