"use client"

import React, { useEffect, useId, useRef, useState } from "react"
import Link from "next/link"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { useToast } from "@/components/ui/toast"
import { globalVault, MIN_PASSPHRASE_LENGTH, RemoveKeysError, WeakPassphraseError } from "@/lib/key-vault"
import { LockKeyhole } from "lucide-react"

const LIMITS = [
  "While your keys are unlocked, a script or extension that can run on this page can read them.",
  "Older readable copies can stay in this browser's files or backups after your keys are encrypted. If a key may have been exposed, replace it at the provider.",
  'Refresh any tab that was open before Assembly was updated. Until you do, it can still save readable keys, and its "Clear all keys" doesn\'t remove encrypted ones.',
  "Provider names, check results and a one-way fingerprint of each key aren't encrypted.",
  "A forgotten passphrase can't be recovered. You would have to remove the saved keys and add them again.",
]

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Nothing was changed."
}

/**
 * A form closes when the keys are in another mode now, for example because
 * another tab was faster. This keeps the reason readable after that.
 */
function useClosedFormNotice() {
  const { toast } = useToast()
  return (reason: string) =>
    toast({
      title: "Check your saved keys",
      description: reason,
      variant: "warning",
      duration: 12_000,
    })
}

function PassphraseField({
  label,
  value,
  onChange,
  testId,
  hint,
  autoFocus,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  testId: string
  hint?: string
  autoFocus?: boolean
}) {
  const id = useId()
  return (
    <div className="max-w-md space-y-1.5">
      <label htmlFor={id} className="text-foreground block text-xs font-medium">
        {label}
      </label>
      <input
        id={id}
        type="password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-describedby={hint ? `${id}-hint` : undefined}
        autoComplete="off"
        spellCheck="false"
        autoFocus={autoFocus}
        data-testid={testId}
        className="border-border bg-muted/50 text-foreground focus:ring-brand w-full rounded-md border px-3 py-2 text-sm focus:ring-2 focus:outline-none"
      />
      {hint && (
        <p id={`${id}-hint`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      )}
    </div>
  )
}

/** A new passphrase, typed twice. */
function useNewPassphrase(autoFocus: boolean) {
  const [next, setNext] = useState("")
  const [repeat, setRepeat] = useState("")
  return {
    value: next,
    ready: next.length >= MIN_PASSPHRASE_LENGTH && next === repeat,
    fields: (
      <>
        <PassphraseField
          label="New passphrase"
          value={next}
          onChange={setNext}
          testId="new-passphrase"
          autoFocus={autoFocus}
          hint={`At least ${MIN_PASSPHRASE_LENGTH} characters. A few unrelated words work well.`}
        />
        <PassphraseField
          label="Repeat new passphrase"
          value={repeat}
          onChange={setRepeat}
          testId="repeat-passphrase"
        />
        <p
          aria-live="polite"
          data-testid="passphrase-mismatch"
          className="text-warning min-h-4 text-xs"
        >
          {repeat && next !== repeat ? "The passphrases don't match yet." : ""}
        </p>
      </>
    ),
  }
}

/** Asks for the passphrase of a locked vault, or moves a vault from an older version. */
export function VaultUnlock({
  status,
  onChange,
  onForget,
  replaced,
  autoFocus,
}: {
  status: "locked" | "legacy"
  /** Reads the vault again. Runs after every attempt, because another tab may have changed it. */
  onChange: () => void | Promise<void>
  /** Removes the saved keys. Without it, the prompt links to Settings. */
  onForget?: () => void | Promise<void>
  /** Another tab saved the keys again while an earlier prompt was open. */
  replaced?: boolean
  autoFocus?: boolean
}) {
  const legacy = status === "legacy"
  const choiceName = useId()
  const [passphrase, setPassphrase] = useState("")
  const [keepPassphrase, setKeepPassphrase] = useState(true)
  // The old passphrase was right, but it is too short to keep.
  const [tooShort, setTooShort] = useState(false)
  const newPassphrase = useNewPassphrase(true)
  const [busy, setBusy] = useState<"unlocking" | "removing" | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The passphrase was right, but only removing the keys helps now.
  const [mustRemove, setMustRemove] = useState(false)
  const replacing = legacy && keepPassphrase && tooShort
  const notifyAfterClose = useClosedFormNotice()

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    let problem: string | null = null
    setBusy("unlocking")
    setError(null)
    try {
      if (!legacy) await globalVault.unlock(passphrase)
      else if (!keepPassphrase) await globalVault.migrateLegacy(passphrase, null)
      else await globalVault.migrateLegacy(passphrase, replacing ? newPassphrase.value : passphrase)
    } catch (failure) {
      if (failure instanceof WeakPassphraseError) setTooShort(true)
      else problem = errorText(failure)
      setMustRemove(failure instanceof RemoveKeysError)
    }
    await onChange()
    setBusy(null)
    if (!problem) return
    if (globalVault.isUnlocked()) notifyAfterClose(problem)
    else setError(problem)
  }

  const forget = async () => {
    setBusy("removing")
    await onForget?.()
    setBusy(null)
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      data-testid="unlock-prompt"
      className="assembly-vault-card border-border bg-card space-y-4 rounded-xl border p-5"
    >
      <div className="space-y-1">
        <h2 className="text-foreground flex items-center gap-2 text-sm font-semibold">
          <LockKeyhole className="text-brand size-4" aria-hidden />
          {legacy ? "Unlock keys from an older version" : "Your saved keys are locked"}
        </h2>
        <p className="text-muted-foreground text-xs leading-relaxed">
          {legacy
            ? "An older version of Assembly encrypted these keys. Enter that passphrase once and choose how to save them from now on."
            : "Enter your passphrase to use them in this tab. They lock again when you refresh or close it."}
        </p>
        {replaced && (
          <p role="status" data-testid="vault-replaced" className="text-warning text-xs">
            Another tab saved these keys again. Enter the passphrase you chose there.
          </p>
        )}
      </div>

      <PassphraseField
        label={legacy ? "Current passphrase" : "Passphrase"}
        value={passphrase}
        onChange={(value) => {
          setPassphrase(value)
          setTooShort(false)
        }}
        testId="unlock-passphrase"
        autoFocus={autoFocus}
      />

      {legacy && (
        <fieldset className="space-y-2">
          <legend className="text-foreground mb-2 text-xs font-medium">From now on</legend>
          {[
            {
              keep: true,
              title: "Keep a passphrase",
              detail:
                "Your keys stay encrypted. You unlock them once in each tab, and again after a refresh.",
            },
            {
              keep: false,
              title: "Save without a passphrase",
              detail:
                "Your keys are saved as readable text. Anyone who can open this browser profile or its files can read them.",
            },
          ].map(({ keep, title, detail }) => (
            <label
              key={title}
              className="border-border flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs"
            >
              <input
                type="radio"
                name={choiceName}
                checked={keepPassphrase === keep}
                onChange={() => setKeepPassphrase(keep)}
                data-testid={keep ? "keep-passphrase" : "drop-passphrase"}
                className="accent-brand mt-0.5 size-3.5"
              />
              <span>
                <span className="text-foreground block font-medium">{title}</span>
                <span className="text-muted-foreground mt-0.5 block leading-relaxed">{detail}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}

      {replacing && (
        <>
          <p role="status" className="text-warning text-xs">
            Your current passphrase is shorter than {MIN_PASSPHRASE_LENGTH} characters, so choose a
            new one to keep your keys encrypted.
          </p>
          {newPassphrase.fields}
        </>
      )}

      {error && (
        <p role="alert" data-testid="unlock-error" className="text-danger text-xs font-medium">
          {error}
        </p>
      )}

      <Button
        type="submit"
        disabled={busy !== null || !passphrase || (replacing && !newPassphrase.ready)}
        data-testid="unlock-submit"
      >
        {busy === "unlocking" ? "Unlocking…" : "Unlock"}
      </Button>

      {onForget ? (
        <details open={mustRemove || undefined} className="text-muted-foreground text-xs">
          <summary>Forgot your passphrase?</summary>
          <p className="my-2 leading-relaxed">
            It can&apos;t be recovered. You can remove the saved keys from this browser and add them
            again. New keys are then saved without a passphrase.
          </p>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={busy !== null}
            onClick={() => void forget()}
            data-testid="forget-keys"
          >
            Remove saved keys
          </Button>
        </details>
      ) : (
        <p className="text-muted-foreground text-xs">
          Forgot it? You can remove the saved keys in{" "}
          <Link
            href="/settings"
            className="font-semibold underline underline-offset-2 hover:opacity-80"
          >
            Settings
          </Link>
          .
        </p>
      )}
    </form>
  )
}

const ACTIONS = {
  on: {
    submit: "Turn on",
    busy: "Encrypting…",
    done: "Passphrase protection is on",
    detail: "Your saved keys are now encrypted in this browser.",
  },
  change: {
    submit: "Change passphrase",
    busy: "Changing…",
    done: "Passphrase changed",
    detail: "Other open tabs will ask for the new one.",
  },
  off: {
    submit: "Turn off",
    busy: "Turning off…",
    done: "Passphrase protection is off",
    detail: "Your keys are saved as readable text again.",
  },
} as const

/** Its state holds passphrases, so it is only mounted while a change is open. */
function PassphraseForm({
  action,
  onChange,
  onClose,
}: {
  action: keyof typeof ACTIONS
  onChange: () => void | Promise<void>
  onClose: () => void
}) {
  const { toast } = useToast()
  const [current, setCurrent] = useState("")
  const newPassphrase = useNewPassphrase(action === "on")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const notifyAfterClose = useClosedFormNotice()

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    let problem: string | null = null
    setBusy(true)
    setError(null)
    try {
      if (action === "on") await globalVault.enableProtection(newPassphrase.value)
      else if (action === "change") await globalVault.changePassphrase(current, newPassphrase.value)
      else await globalVault.disableProtection(current)
      const warning = globalVault.getWarning()
      toast({
        title: ACTIONS[action].done,
        description: warning ?? ACTIONS[action].detail,
        variant: warning ? "warning" : "success",
        duration: warning ? 12_000 : undefined,
      })
      onClose()
    } catch (failure) {
      problem = errorText(failure)
    }
    await onChange()
    setBusy(false)
    if (!problem) return
    const open = globalVault.getStatus() === (action === "on" ? "passwordless" : "unlocked")
    if (open) setError(problem)
    else notifyAfterClose(problem)
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="space-y-4"
      data-testid="key-protection-form"
    >
      {action === "on" && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          You&apos;ll enter it once in each tab, and again after a refresh.
        </p>
      )}
      {action === "off" && (
        <p className="text-warning max-w-md text-xs leading-relaxed">
          Your keys will be saved as readable text again. Anyone who can open this browser profile
          or its files will be able to read them.
        </p>
      )}
      {action !== "on" && (
        <PassphraseField
          label="Current passphrase"
          value={current}
          onChange={setCurrent}
          testId="current-passphrase"
          autoFocus
        />
      )}
      {action !== "off" && newPassphrase.fields}
      {error && (
        <p
          role="alert"
          data-testid="key-protection-error"
          className="text-danger text-xs font-medium"
        >
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          variant={action === "off" ? "destructive" : "default"}
          disabled={
            busy || (action !== "on" && !current) || (action !== "off" && !newPassphrase.ready)
          }
          data-testid="key-protection-submit"
        >
          {busy ? ACTIONS[action].busy : ACTIONS[action].submit}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

/** Shows how saved keys are protected in this browser and lets the user change it. */
export function KeyProtection({
  encrypted,
  onChange,
  onLock,
}: {
  encrypted: boolean
  /** Reads the vault again after a change. */
  onChange: () => void | Promise<void>
  onLock: () => void | Promise<void>
}) {
  const [action, setAction] = useState<keyof typeof ACTIONS | null>(null)
  // Another tab can change the mode while a form is open. That form no longer applies.
  const form = action !== null && (action === "on") !== encrypted ? action : null
  const buttons = useRef<HTMLDivElement>(null)
  const formWasOpen = useRef(false)

  // Focus was in the form that is gone now. It stays where it is if the user moved on.
  useEffect(() => {
    if (form === null && formWasOpen.current && document.activeElement === document.body) {
      buttons.current?.querySelector("button")?.focus()
    }
    formWasOpen.current = form !== null
  }, [form])

  return (
    <Card
      data-testid="key-protection"
      className="border-border/80 bg-card/90 gap-3 rounded-2xl border py-4"
    >
      <CardHeader className="pb-0">
        <CardTitle className="text-foreground flex items-center gap-2 text-base font-bold">
          <LockKeyhole className="text-brand size-4" aria-hidden />
          Passphrase protection
          <span
            data-testid="key-protection-state"
            className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
              encrypted ? "bg-[#15803d] text-white" : "bg-muted text-muted-foreground"
            }`}
          >
            {encrypted ? "On" : "Off"}
          </span>
        </CardTitle>
        <CardDescription className="text-muted-foreground mt-1 text-xs leading-relaxed">
          {encrypted
            ? "Your keys are encrypted before they're saved in this browser. They're unlocked in this tab until you lock, refresh or close it."
            : "Your keys are saved as readable text in this browser profile. Anyone who can open the profile or its files can read them. You can encrypt them with a passphrase."}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4 pt-0">
        {form ? (
          <PassphraseForm
            key={form}
            action={form}
            onChange={onChange}
            onClose={() => setAction(null)}
          />
        ) : (
          <div ref={buttons} className="flex flex-wrap gap-2">
            {encrypted ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void onLock()}
                  data-testid="lock-vault"
                >
                  Lock now
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAction("change")}
                  data-testid="change-passphrase"
                >
                  Change passphrase
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAction("off")}
                  data-testid="disable-protection"
                >
                  Turn off
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setAction("on")}
                data-testid="enable-protection"
              >
                Add a passphrase
              </Button>
            )}
          </div>
        )}

        <details className="text-muted-foreground text-xs" open={form === "on" || undefined}>
          <summary>What a passphrase doesn&apos;t protect</summary>
          <ul className="mt-2 list-disc space-y-1.5 pl-4 leading-relaxed">
            {LIMITS.map((limit) => (
              <li key={limit}>{limit}</li>
            ))}
          </ul>
        </details>
      </CardContent>
    </Card>
  )
}
