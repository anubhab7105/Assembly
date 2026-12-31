import { describe, expect, it } from "vitest"
import type { CatalogProvider } from "./api-client"
import { acceptQuota, acceptedUses, describeStaleQuota, normalizeStaleQuota, staleQuotaOffer as offer } from "./stale-quota"

const DATE = "2026-12-06"

/** By default, a provider that only its old date keeps out. */
function provider(id: string, family: string, changes: Partial<CatalogProvider> = {}): CatalogProvider {
  return {
    id,
    enabled: true,
    limits_ready: false,
    limits_issue: "QUOTA METADATA STALE",
    quota_last_verified: DATE,
    stale_quota_overridable: true,
    key_url: "",
    models: [{ id: `${id}-m`, family, roles: ["solver", "critic"], scope: "model" }],
    ...changes,
  }
}

const groq = provider("groq", "gpt-oss")
const gemini = provider("gemini", "gemini")
/** Old as well, but with unknown limits. */
const mistral = provider("mistral", "mistral", { stale_quota_overridable: false })
const fresh = provider("fresh", "qwen", { limits_ready: true, stale_quota_overridable: false })
const keys = ["groq", "gemini", "mistral", "fresh"]
const ids = (providers: CatalogProvider[]) => providers.map((item) => item.id)
const staleQuotaOffer = (
  providers: CatalogProvider[],
  keyed: string[],
  selected: string[],
  accepted = {},
  pins: Record<string, string> = {},
) => offer(providers, keyed, { selected, pins }, accepted)

describe("staleQuotaOffer", () => {
  it("offers the providers that only an old date keeps out of a blocked run", () => {
    expect(ids(staleQuotaOffer([groq, gemini, mistral], keys, []))).toEqual(["groq", "gemini"])
    expect(ids(staleQuotaOffer([groq, fresh], keys, []))).toEqual(["groq"])
  })

  it("offers nothing when it isn't needed or wouldn't be enough", () => {
    const secondFresh = provider("second", "llama", { limits_ready: true, stale_quota_overridable: false })
    expect(staleQuotaOffer([groq, fresh, secondFresh], [...keys, "second"], [])).toEqual([])
    expect(staleQuotaOffer([groq, mistral], keys, [])).toEqual([])
    expect(staleQuotaOffer([groq, gemini], ["groq"], [])).toEqual([])
    expect(staleQuotaOffer([groq, { ...gemini, enabled: false }], keys, [])).toEqual([])
    expect(staleQuotaOffer([groq, { ...gemini, quota_last_verified: null }], keys, [])).toEqual([])
    // An older server doesn't say whose date can be accepted.
    expect(staleQuotaOffer([groq, { ...gemini, stale_quota_overridable: undefined }], keys, [])).toEqual([])
  })

  it("only names providers that are part of the model selection", () => {
    const providers = [groq, gemini, provider("other", "gemma")]
    expect(ids(staleQuotaOffer(providers, [...keys, "other"], ["groq-m", "gemini-m"]))).toEqual(["groq", "gemini"])
    expect(staleQuotaOffer(providers, keys, ["groq-m"])).toEqual([])
  })

  it("also offers them when a selected model needs them and enough others can run", () => {
    const twoFresh = provider("two", "llama", { limits_ready: true, stale_quota_overridable: false })
    const providers = [groq, fresh, twoFresh]
    const selected = ["groq-m", "fresh-m", "two-m"]
    expect(ids(staleQuotaOffer(providers, [...keys, "two"], selected))).toEqual(["groq"])
    expect(staleQuotaOffer(providers, [...keys, "two"], selected, acceptQuota([groq]))).toEqual([])
    expect(staleQuotaOffer(providers, [...keys, "two"], ["fresh-m", "two-m"])).toEqual([])
  })

  it("only names the pinned provider when enough others can run", () => {
    const two = provider("two", "llama", { limits_ready: true, stale_quota_overridable: false })
    const providers = [groq, gemini, mistral, fresh, two]
    const keyed = [...keys, "two"]
    expect(staleQuotaOffer(providers, keyed, [])).toEqual([])
    expect(ids(staleQuotaOffer(providers, keyed, [], {}, { critic: "gemini-m" }))).toEqual(["gemini"])
    expect(staleQuotaOffer(providers, keyed, [], acceptQuota([gemini]), { critic: "gemini-m" })).toEqual([])
    expect(staleQuotaOffer(providers, keyed, [], {}, { critic: "fresh-m" })).toEqual([])
    // Its limits are unknown, so accepting the old date wouldn't help.
    expect(staleQuotaOffer(providers, keyed, [], {}, { critic: "mistral-m" })).toEqual([])
  })

  it("asks again when a provider was added to the selection after the user accepted", () => {
    const accepted = acceptQuota([groq])
    expect(staleQuotaOffer([groq, fresh], keys, [], accepted)).toEqual([])
    expect(ids(staleQuotaOffer([groq, gemini], keys, [], accepted))).toEqual(["groq", "gemini"])
  })
})

describe("acceptedUses", () => {
  const accepted = acceptQuota([groq, gemini])

  it("lists what the next run uses, with the recorded dates", () => {
    expect(acceptedUses([groq, gemini, mistral, fresh], keys, [], accepted)).toEqual([
      { provider_id: "groq", quota_last_verified: DATE },
      { provider_id: "gemini", quota_last_verified: DATE },
    ])
    expect(acceptedUses([groq, gemini], keys, ["groq-m"], accepted)).toHaveLength(1)
    expect(acceptedUses([groq, gemini], ["gemini"], [], accepted)).toHaveLength(1)
    expect(acceptedUses([groq, gemini], keys, [], {})).toEqual([])
  })

  it("doesn't carry over to another date or to limits that are fresh again", () => {
    expect(acceptedUses([{ ...groq, quota_last_verified: "2026-12-08" }], keys, [], accepted)).toEqual([])
    expect(acceptedUses([{ ...groq, limits_ready: true }], keys, [], accepted)).toEqual([])
    expect(acceptedUses([{ ...groq, stale_quota_overridable: false }], keys, [], accepted)).toEqual([])
  })
})

describe("normalizeStaleQuota", () => {
  it("keeps valid entries once and drops everything else", () => {
    const valid = { provider_id: "groq", quota_last_verified: DATE }
    expect(normalizeStaleQuota([
      valid,
      { ...valid, api_key: "sk-CANARY" },
      { provider_id: "gemini" },
      { provider_id: "", quota_last_verified: DATE },
      { provider_id: "x".repeat(65), quota_last_verified: DATE },
      { provider_id: "gemini", quota_last_verified: "<b>yesterday</b>" },
      null,
      "groq",
    ])).toEqual([valid])
    for (const value of [undefined, null, "groq", {}, 3]) expect(normalizeStaleQuota(value)).toEqual([])
    const many = Array.from({ length: 30 }, (_, index) => ({ provider_id: `p${index}`, quota_last_verified: DATE }))
    expect(normalizeStaleQuota(many)).toHaveLength(20)
  })

  it("is described with the dates", () => {
    expect(describeStaleQuota([
      { provider_id: "groq", quota_last_verified: DATE },
      { provider_id: "gemini", quota_last_verified: "2026-12-01" },
    ])).toBe("groq (last verified 2026-12-06), gemini (last verified 2026-12-01)")
  })
})
