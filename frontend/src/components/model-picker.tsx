"use client"

import React, { useEffect, useState } from "react"
import { ApiClient, type Catalog } from "@/lib/api-client"
import { evaluateGate, gateChipText } from "@/lib/diversity-gate"
import { Badge } from "@/components/ui/badge"
import { AlertTriangle } from "lucide-react"

export interface ModelSelection {
  selected: string[]
  pins: Record<string, string>
}

const ROLES = ["solver", "researcher", "critic", "synthesizer", "planner"] as const

export function ModelPicker({
  value,
  onChange,
  keyedProviderIds,
  runnableModelIds,
}: {
  value: ModelSelection
  onChange: (v: ModelSelection) => void
  /** Providers whose credentials passed the current key verification. */
  keyedProviderIds?: string[]
  /** Models confirmed available for those credentials and ready quota metadata. */
  runnableModelIds?: string[]
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pinRole, setPinRole] = useState<string>("critic")
  const [pinDraft, setPinDraft] = useState<{ role: string; model: string } | null>(null)
  const pinModel = pinDraft?.role === pinRole ? pinDraft.model : value.pins[pinRole] ?? ""

  useEffect(() => {
    ApiClient.catalog().then(setCatalog).catch(() => setError("Could not load model catalog."))
  }, [])

  const toggle = (id: string) => {
    const next = value.selected.includes(id)
      ? value.selected.filter((m) => m !== id)
      : [...value.selected, id]
    const pins = next.length === 0
      ? value.pins
      : Object.fromEntries(Object.entries(value.pins).filter(([, modelId]) => next.includes(modelId)))
    onChange({ ...value, selected: next, pins })
  }

  const keyed = new Set(keyedProviderIds ?? [])
  const runnable = new Set(runnableModelIds ?? [])
  const modelCanRun = (provider: Catalog["providers"][number], modelId: string) =>
    provider.enabled && provider.limits_ready && keyed.has(provider.id) && runnable.has(modelId)
  const providerCanRun = (provider: Catalog["providers"][number]) =>
    provider.models.some((model) => modelCanRun(provider, model.id))
  const eligibleModels = catalog?.providers.flatMap((provider) =>
    provider.models.filter((model) => modelCanRun(provider, model.id)),
  ) ?? []
  const families = new Set<string>()
  const rolesReady = new Set<string>()
  const eligibleProviders = catalog?.providers.filter(providerCanRun) ?? []
  for (const provider of eligibleProviders) {
    for (const model of provider.models) {
      if (!modelCanRun(provider, model.id)) continue
      if (value.selected.length > 0 && !value.selected.includes(model.id)) continue
      const coreRoles = ["solver", "critic"].filter((role) => model.roles.includes(role))
      if (coreRoles.length > 0) {
        families.add(model.family)
        coreRoles.forEach((role) => rolesReady.add(role))
      }
    }
  }
  const gate = evaluateGate([...families], eligibleProviders.length, [...rolesReady])
  const pinChoices = eligibleModels.filter((model) =>
    model.roles.includes(pinRole)
    && (value.selected.length === 0 || value.selected.includes(model.id)),
  )
  const unavailableCurrentPin = value.pins[pinRole]
    && !pinChoices.some((model) => model.id === value.pins[pinRole])
    ? value.pins[pinRole]
    : null

  return (
    <div className="rounded-xl border border-border bg-card p-4 space-y-4" data-testid="model-picker">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">Models (Auto when none selected)</h3>
        <Badge variant="secondary" data-testid="picker-gate-chip">{gateChipText(gate)}</Badge>
      </div>

      {error && <p className="text-xs text-danger">{error}</p>}

      {gate.level !== "OK" && gate.families_count > 0 && (
        <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning-subtle p-2 text-xs text-warning">
          <AlertTriangle className="size-4 shrink-0" />
          {gate.reasons[0]}
        </div>
      )}
      {gate.level === "BLOCKED" && (
        <div className="flex items-center gap-2 rounded-md border border-danger/30 bg-danger/10 p-2 text-xs text-danger">
          <AlertTriangle className="size-4 shrink-0" />
          {gate.reasons[0]}
        </div>
      )}

      <div className="space-y-3 max-h-64 overflow-y-auto pr-1">
        {catalog?.providers.map((p) => (
          <div key={p.id}>
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-1">
              {p.id}
              {!p.enabled && <span className="ml-2 normal-case text-danger">disabled</span>}
              {p.enabled && !p.limits_ready && <span className="ml-2 normal-case text-warning">{p.limits_issue || "quota limits unverified"}</span>}
              {p.enabled && p.limits_ready && !providerCanRun(p) && <span className="ml-2 normal-case text-muted-foreground">verify API key and model availability in Settings</span>}
            </p>
            <div className="flex flex-wrap gap-2">
              {p.models.map((m) => (
                <label
                  key={m.id}
                  className={`flex min-h-11 items-center gap-1.5 rounded-md border px-2.5 py-2 text-xs font-mono transition-colors ${
                    !modelCanRun(p, m.id) ? "cursor-not-allowed opacity-45" : "cursor-pointer"
                  } ${
                    value.selected.includes(m.id)
                      ? "border-brand bg-brand/10 text-foreground"
                      : "border-border text-muted-foreground hover:text-foreground"
                  }`}
                  title={!p.enabled ? "Provider is disabled" : !p.limits_ready ? (p.limits_issue || "Quota limits are not verified") : !keyed.has(p.id) ? "Add and verify an API key in Settings" : !runnable.has(m.id) ? "This model was not confirmed available for the saved key" : undefined}
                >
                  <input
                    type="checkbox"
                    className="accent-brand"
                    checked={value.selected.includes(m.id)}
                    disabled={!modelCanRun(p, m.id) && !value.selected.includes(m.id)}
                    onChange={() => toggle(m.id)}
                  />
                  {m.id}
                  <span className="text-[10px] opacity-60">{m.family}</span>
                </label>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <label htmlFor="pin-role" className="text-xs text-muted-foreground">Pin role:</label>
        <select
          id="pin-role"
          value={pinRole}
          onChange={(e) => setPinRole(e.target.value)}
          className="min-h-11 rounded-md border border-border bg-background px-2 py-2 text-xs"
        >
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        <select
          id="pin-model"
          aria-label="Pin model"
          value={pinModel}
          onChange={(e) => setPinDraft({ role: pinRole, model: e.target.value })}
          className="min-h-11 rounded-md border border-border bg-background px-2 py-2 text-xs max-w-56"
        >
          <option value="">none</option>
          {unavailableCurrentPin && (
            <option value={unavailableCurrentPin} disabled>
              {unavailableCurrentPin} (unavailable or not selected)
            </option>
          )}
          {pinChoices.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id}
            </option>
          ))}
        </select>
        <button
          className="min-h-11 rounded-md border border-border px-3 py-2 text-xs hover:bg-muted"
          onClick={() => {
            if (!pinModel) {
              const next = { ...value.pins }
              delete next[pinRole]
              onChange({ ...value, pins: next })
              setPinDraft(null)
              return
            }
            if (!pinChoices.some((model) => model.id === pinModel)) {
              // Availability or the selected-model set may have changed since
              // this draft was chosen. Reject it rather than persisting a pin
              // the current run cannot satisfy.
              setPinDraft(null)
              return
            }
            onChange({ ...value, pins: { ...value.pins, [pinRole]: pinModel } })
            setPinDraft(null)
          }}
        >
          Apply pin
        </button>
        {Object.keys(value.pins).length > 0 && (
          <span className="text-[11px] font-mono text-muted-foreground">
            {Object.entries(value.pins).map(([r, m]) => `${r}=${m}`).join(" ")}
          </span>
        )}
      </div>
    </div>
  )
}
