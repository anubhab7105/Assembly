/** Outdated quota limits that the user accepted for one run (issue #253). */
import type { CatalogProvider, ModelSelection } from "./api-client"
import { gateForCatalog, type AcceptedQuota } from "./diversity-gate"

/** A provider that a run uses with outdated limits, and when those were last verified. */
export interface StaleQuotaUse {
  provider_id: string
  quota_last_verified: string
}

const MAX_USES = 20

function isSelected(provider: CatalogProvider, selected: string[]): boolean {
  return selected.length === 0 || provider.models.some((model) => selected.includes(model.id))
}

/** Has a key and is part of the selection, but its old date keeps it out, and nothing else does. */
function isOnlyOutdated(provider: CatalogProvider, keyedIds: string[], selected: string[]): boolean {
  return provider.enabled
    && !provider.limits_ready
    && provider.stale_quota_overridable === true
    && Boolean(provider.quota_last_verified)
    && keyedIds.includes(provider.id)
    && isSelected(provider, selected)
}

/**
 * The providers whose outdated limits keep the next run from starting. Empty when the run can
 * start, and when accepting them wouldn't be enough.
 */
export function staleQuotaOffer(
  providers: CatalogProvider[],
  keyedIds: string[],
  { selected, pins }: ModelSelection,
  accepted: AcceptedQuota = {},
): CatalogProvider[] {
  const stale = providers.filter((provider) => isOnlyOutdated(provider, keyedIds, selected))
  if (gateForCatalog(providers, keyedIds, selected, accepted).level === "BLOCKED") {
    return gateForCatalog(providers, keyedIds, selected, acceptQuota(stale)).level === "BLOCKED" ? [] : stale
  }
  // Enough families are left, but the server refuses a selected or pinned model that can't run.
  const wanted = new Set([...selected, ...Object.values(pins)])
  const refused = stale.filter((provider) => provider.models.some((model) => wanted.has(model.id)))
  return refused.some((provider) => accepted[provider.id] !== provider.quota_last_verified) ? refused : []
}

/** What the user accepts: these providers, with the dates that were shown. */
export function acceptQuota(providers: CatalogProvider[]): AcceptedQuota {
  return Object.fromEntries(providers.map((provider) => [provider.id, provider.quota_last_verified ?? ""]))
}

/** The accepted providers that the next run would really use with outdated limits. */
export function acceptedUses(
  providers: CatalogProvider[],
  keyedIds: string[],
  selected: string[],
  accepted: AcceptedQuota,
): StaleQuotaUse[] {
  return providers
    .filter((provider) =>
      isOnlyOutdated(provider, keyedIds, selected) && accepted[provider.id] === provider.quota_last_verified)
    .map((provider) => ({ provider_id: provider.id, quota_last_verified: provider.quota_last_verified ?? "" }))
}

/** Reads the list from a run's start event or from the saved history, and leaves out what isn't valid. */
export function normalizeStaleQuota(value: unknown): StaleQuotaUse[] {
  if (!Array.isArray(value)) return []
  const uses = new Map<string, StaleQuotaUse>()
  for (const item of value.slice(0, MAX_USES)) {
    if (typeof item !== "object" || item === null) continue
    const { provider_id, quota_last_verified } = item as Record<string, unknown>
    if (typeof provider_id !== "string" || !provider_id.trim() || provider_id.length > 64) continue
    if (typeof quota_last_verified !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(quota_last_verified)) continue
    uses.set(provider_id, { provider_id, quota_last_verified })
  }
  return [...uses.values()]
}

/** For example "groq (last verified 2026-12-06), gemini (last verified 2026-12-06)". */
export function describeStaleQuota(uses: StaleQuotaUse[]): string {
  return uses.map((use) => `${use.provider_id} (last verified ${use.quota_last_verified})`).join(", ")
}
