/**
 * Consensus metrics and critique telemetry reported by the backend.
 *
 * Values are only ever read from events or saved history. A missing or invalid
 * value stays `null` ("Not recorded"); it is never estimated from other data,
 * and a recorded zero stays zero. Definitions: docs/WORKFLOW.md section 6.
 */

const FACTOR_KEYS = [
  "agreement",
  "calibrated_confidence",
  "evidence_quality",
  "contradiction_ratio",
  "stability",
] as const
const WEIGHT_KEYS = ["agreement", "confidence", "evidence", "contradiction", "stability"] as const
const MAX_CRITIQUE_ROUNDS = 50

export type ConsensusFactors = Record<(typeof FACTOR_KEYS)[number], number>
export type ConsensusWeights = Record<(typeof WEIGHT_KEYS)[number], number>

export interface ConsensusMetrics {
  factors: ConsensusFactors | null
  weights: ConsensusWeights | null
  new_info_rate: number | null
  /**
   * `no_sources`: the final score left evidence out, so it is not the weighted
   * sum. Null when the run did not record how its score was calculated.
   */
  score_basis: "weighted" | "no_sources" | null
}

export interface CritiqueActivity {
  round: number
  kind: "debate" | "adversarial"
  attempted: number
  completed: number
  failed: number
  /** Agents that had no peer answer to review and re-ran alone. */
  independent_reruns: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isRatio(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** All keys or nothing: a partial breakdown would be misleading. */
function pickNumbers<K extends string>(
  value: unknown,
  keys: readonly K[],
  isValid: (item: unknown) => item is number,
): Record<K, number> | null {
  if (!isRecord(value)) return null
  const entries: Array<[K, number]> = []
  for (const key of keys) {
    const item = value[key]
    if (!isValid(item)) return null
    entries.push([key, item])
  }
  return Object.fromEntries(entries) as Record<K, number>
}

function isWeight(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/** Read a saved metrics record. Null when nothing was recorded. */
export function normalizeConsensusMetrics(value: unknown): ConsensusMetrics | null {
  if (!isRecord(value)) return null
  const basis = value.score_basis
  const factors = pickNumbers(value.factors, FACTOR_KEYS, isRatio)
  const newInfoRate = isRatio(value.new_info_rate) ? value.new_info_rate : null
  if (!factors && newInfoRate === null) return null
  return {
    factors,
    weights: pickNumbers(value.weights, WEIGHT_KEYS, isWeight),
    new_info_rate: newInfoRate,
    score_basis: basis === "weighted" || basis === "no_sources" ? basis : null,
  }
}

/** Read `consensus.updated` event data. */
export function consensusMetricsFromEvent(data: unknown): ConsensusMetrics | null {
  // The backend sends `factors: null` when it had no valid answers to score.
  // Its new-information rate is then a placeholder, not a measurement.
  if (isRecord(data) && data.factors === null) return null
  return normalizeConsensusMetrics(data)
}

/** Read one `critique.activity` payload. Null when it is malformed. */
export function normalizeCritiqueActivity(value: unknown): CritiqueActivity | null {
  if (!isRecord(value)) return null
  const { round, kind, attempted, completed, failed } = value
  const reruns = value.independent_reruns ?? 0
  if (!isCount(round) || round < 1) return null
  if (kind !== "debate" && kind !== "adversarial") return null
  if (!isCount(attempted) || !isCount(completed) || !isCount(failed) || !isCount(reruns)) return null
  if (completed + failed > attempted) return null
  return { round, kind, attempted, completed, failed, independent_reruns: reruns }
}

/** Read a saved or completed list. `[]` means no critique round ran; null means not recorded. */
export function normalizeCritiqueActivityList(value: unknown): CritiqueActivity[] | null {
  if (!Array.isArray(value) || value.length > MAX_CRITIQUE_ROUNDS) return null
  const items: CritiqueActivity[] = []
  for (const raw of value) {
    const item = normalizeCritiqueActivity(raw)
    if (!item) return null
    items.push(item)
  }
  return items
}

/** The finished event replaces the started event for the same round and kind. */
export function upsertCritiqueActivity(
  current: CritiqueActivity[] | null,
  data: unknown,
): CritiqueActivity[] | null {
  const item = normalizeCritiqueActivity(data)
  if (!item) return current
  const items = current ?? []
  const index = items.findIndex((entry) => entry.round === item.round && entry.kind === item.kind)
  return index === -1 ? [...items, item] : items.map((entry, i) => (i === index ? item : entry))
}
