import type { ConsensusFactors, ConsensusWeights, CritiqueActivity } from "./run-metrics"

export type ProgressEventType =
  | "execution.started"
  | "run.started"
  | "plan.ready"
  | "team.ready"
  | "agent.status"
  | "round.started"
  | "round.finished"
  | "disagreement.opened"
  | "disagreement.resolved"
  | "source.found"
  // Historical streams only. This event conveys no assessment of claim support.
  | "source.verified"
  | "consensus.updated"
  | "critique.activity"
  | "quota.warning"
  | "timer.tick"
  | "synthesis.started"
  | "execution.completed"
  | "execution.failed_partial"
  | "execution.cancelled"

export interface BaseEvent {
  event_type: ProgressEventType
  execution_id: string
  seq: number
  state: string | null
  timestamp: string
}

// Payload Types
export interface TeamRoleWire {
  agent_id?: string
  agent_type?: string
  model?: string
  provider_name?: string
  role_description?: string
  family?: string
}

export interface TeamReadyData {
  agents?: Array<{
    id?: string
    role?: string
    model_family?: string
  }>
  roles?: TeamRoleWire[]
}

export interface DisagreementData {
  id: string
  agent_id: string
  issue: string
  resolved?: boolean
}

export interface SourceData {
  id?: string
  url: string
  title?: string
  snippet?: string
  verified?: boolean
}

// Legacy source-level booleans carry no claim assessment.
export function citationMetadata(source: SourceData): SourceData {
  const metadata = { ...source }
  delete metadata.verified
  return metadata
}


export interface ConsensusData {
  score: number
  // Null when no valid answers were scored; absent in older events.
  factors?: ConsensusFactors | null
  weights?: ConsensusWeights | null
  score_basis?: "weighted" | "no_sources"
  new_info_rate?: number
  decision?: string
  reason?: string
  round?: number
  // Legacy fields (never sent by current backends).
  threshold?: number
  agreed?: boolean
}

export interface TimerData {
  seconds_remaining: number
}

export interface AgentStatusData {
  agent_id?: string
  role?: string
  state: string
  activity?: string
}

export interface QuotaWarningData {
  provider: string
  message?: string
  degraded?: boolean
  remaining?: number
  detail?: string
}

export interface RoundData {
  round: number
}

export interface ActivityFeedEntry {
  id: string
  timestamp: string
  message: string
  type: "info" | "warning" | "success" | "error"
}

export type ClaimAssessmentStatus =
  | "not_assessed"
  | "insufficient_evidence"
  | "supported"
  | "contradicted"

export interface ClaimAssessmentData {
  claim_id: string
  claim: string
  source_id: string
  citation_number?: number | null
  status: ClaimAssessmentStatus
  reason: string
  corroborated?: boolean
}

export interface VerificationSummaryData {
  agents?: number
  families?: number
  rounds?: number
  disagreements_resolved?: number
  sources_verified?: number
  citations_checked?: number
  citations_dropped?: number
  research_degraded?: boolean
  research_failures?: number
  external_sources_used?: boolean
  sources_cited?: number
  sources_contradicted?: number
  claims_supported?: number
  claims_contradicted?: number
  claims_insufficient?: number
  claims_not_assessed?: number
  claims_corroborated?: number
}

export interface ExecutionCompletedData {
  // Wire names sent by the backend (orchestrator execution.completed).
  answer: string
  sources?: SourceData[]
  confidence_label?: "High" | "Moderate" | "Low"
  consensus_score?: number
  agent_count?: number
  providers_used?: string[]
  resolved_disagreement_count?: number
  debate_rounds?: number
  tokens_used?: number
  elapsed_seconds?: number
  verification?: VerificationSummaryData
  claim_assessments?: ClaimAssessmentData[]
  /** `[]` means no critique round ran; absent or null means not recorded. */
  critique_activity?: CritiqueActivity[] | null
  uncertainty_note?: string
  question?: string
  degraded?: boolean
  warnings?: string[]
  missing_roles?: string[]
  // Legacy aliases (never sent by current backends; read tolerantly).
  final_answer?: string
  confidence?: "High" | "Moderate" | "Low"
}

export interface ExecutionFailedPartialData {
  status?: "failed" | "failed_partial"
  reason?: string
  answer?: string
  degraded?: boolean
  missing_roles?: string[]
  warnings?: string[]
}

export interface ProgressEvent extends BaseEvent {
  data:
    | TeamReadyData
    | DisagreementData
    | SourceData
    | ConsensusData
    | CritiqueActivity
    | TimerData
    | ExecutionCompletedData
    | ExecutionFailedPartialData
    | AgentStatusData
    | QuotaWarningData
    | RoundData
    | Record<string, unknown>
}

/** Normalize both legacy `{ agents }` and backend `{ roles }` team.ready payloads. */
export function normalizeTeamMembers(
  data: unknown,
): Array<{ id: string; role: string; model_family: string }> {
  if (!data || typeof data !== "object") return []
  const record = data as TeamReadyData
  if (Array.isArray(record.agents)) {
    return record.agents.map((a, idx) => ({
      id: typeof a?.id === "string" && a.id ? a.id : `agent-${idx + 1}`,
      role: typeof a?.role === "string" && a.role ? a.role : "Agent",
      model_family: typeof a?.model_family === "string" && a.model_family ? a.model_family : "unknown",
    }))
  }
  if (Array.isArray(record.roles)) {
    return record.roles.map((r, idx) => ({
      id: typeof r?.agent_id === "string" && r.agent_id ? r.agent_id : `agent-${idx + 1}`,
      role:
        (typeof r?.agent_type === "string" && r.agent_type) ||
        (typeof r?.role_description === "string" && r.role_description) ||
        "Agent",
      model_family:
        (typeof r?.family === "string" && r.family) ||
        (typeof r?.model === "string" && r.model) ||
        (typeof r?.provider_name === "string" && r.provider_name) ||
        "unknown",
    }))
  }
  return []
}

/** Map backend or UI agent states into the four display states used by TeamGrid. */
export function normalizeAgentState(
  state: unknown,
): "idle" | "working" | "done" | "failed-replaced" {
  if (state === "idle" || state === "working" || state === "done" || state === "failed-replaced") {
    return state
  }
  if (state === "completed") return "done"
  if (state === "failed") return "failed-replaced"
  return "working"
}

/** Normalize legacy `{ id, agent_id, issue }` and backend `{ description, agents, round }` disagreements. */
export function normalizeDisagreement(data: unknown): DisagreementData | null {
  if (!data || typeof data !== "object") return null
  const record = data as Record<string, unknown>
  const rawIssue =
    (typeof record.issue === "string" && record.issue) ||
    (typeof record.description === "string" && record.description) ||
    ""
  const issue = rawIssue.replace(/^Resolved:\s*/i, "").trim()
  if (!issue) return null
  const agentList = Array.isArray(record.agents)
    ? record.agents.filter((item): item is string => typeof item === "string" && item.length > 0)
    : []
  const agent_id =
    (typeof record.agent_id === "string" && record.agent_id) ||
    (agentList.length > 0 ? agentList.join(", ") : "team")
  const explicitId = typeof record.id === "string" && record.id ? record.id : ""
  // Derive a round-independent identity from agents + canonical issue so
  // `disagreement.resolved` in a later round matches its `disagreement.opened` record.
  const id = explicitId || `disagreement:${agent_id}:${issue}`
  return { id, agent_id, issue }
}

/** Add an opened disagreement. One that opens again after being resolved is reopened, not listed twice. */
export function openDisagreement(
  disagreements: DisagreementData[],
  item: DisagreementData,
): DisagreementData[] {
  return disagreements.some((d) => d.id === item.id)
    ? disagreements.map((d) => (d.id === item.id ? item : d))
    : [...disagreements, item]
}

/**
 * Mark matching disagreements resolved.
 * Matches strictly by `id` when the resolved payload provides an explicit ID,
 * falling back to scoped `(agent_id, issue)` matching only when no explicit ID exists.
 */
export function resolveDisagreements(
  disagreements: DisagreementData[],
  data: unknown,
): DisagreementData[] {
  const resolved = normalizeDisagreement(data)
  if (!resolved) return disagreements
  const record = data as Record<string, unknown>
  const hasExplicitId = typeof record.id === "string" && record.id.length > 0
  return disagreements.map((d) => {
    if (hasExplicitId) {
      return d.id === resolved.id ? { ...d, resolved: true } : d
    }
    const matchesDerivedId = d.id === resolved.id
    const matchesScopedIssue =
      d.issue === resolved.issue &&
      (resolved.agent_id === "team" || d.agent_id === resolved.agent_id)
    return matchesDerivedId || matchesScopedIssue ? { ...d, resolved: true } : d
  })
}

/** Normalize backend confidence labels (`high`/`medium`/`low` or title-cased) for UI display. */
export function normalizeConfidenceLabel(value: unknown): "High" | "Moderate" | "Low" | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().toLowerCase()
  if (normalized === "high") return "High"
  if (normalized === "moderate" || normalized === "medium") return "Moderate"
  if (normalized === "low") return "Low"
  return null
}

const VALID_CLAIM_STATUSES = new Set<ClaimAssessmentStatus>([
  "not_assessed",
  "insufficient_evidence",
  "supported",
  "contradicted",
])

const VERIFICATION_NUMBER_KEYS = [
  "agents",
  "families",
  "rounds",
  "disagreements_resolved",
  "sources_verified",
  "citations_checked",
  "citations_dropped",
  "research_failures",
  "sources_cited",
  "sources_contradicted",
  "claims_supported",
  "claims_contradicted",
  "claims_insufficient",
  "claims_not_assessed",
  "claims_corroborated",
] as const

const VERIFICATION_BOOLEAN_KEYS = [
  "research_degraded",
  "external_sources_used",
] as const

/** Sanitize a VerificationSummary payload, preserving known fields and tolerating legacy or extended records. */
export function normalizeVerificationSummary(value: unknown): VerificationSummaryData | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const normalized: VerificationSummaryData = {}
  let hasAny = false

  for (const key of VERIFICATION_NUMBER_KEYS) {
    const raw = record[key]
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      normalized[key] = raw
      hasAny = true
    }
  }
  for (const key of VERIFICATION_BOOLEAN_KEYS) {
    const raw = record[key]
    if (typeof raw === "boolean") {
      normalized[key] = raw
      hasAny = true
    }
  }
  return hasAny ? normalized : undefined
}

const CLAIM_STATUS_PRIORITY: Record<ClaimAssessmentStatus, number> = {
  contradicted: 0,
  supported: 1,
  insufficient_evidence: 2,
  not_assessed: 3,
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const trimmed = text.trim()
  const codePoints = Array.from(trimmed)
  return codePoints.length <= maxCodePoints ? trimmed : codePoints.slice(0, maxCodePoints).join("")
}

/** Bound an already-normalized list of assessments, retaining evaluated outcomes ahead of unassessed rows. */
export function boundClaimAssessments(
  items: ClaimAssessmentData[],
  maxItems = 100,
): ClaimAssessmentData[] {
  if (!Number.isFinite(maxItems) || items.length <= maxItems) {
    return items
  }
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const diff = CLAIM_STATUS_PRIORITY[a.item.status] - CLAIM_STATUS_PRIORITY[b.item.status]
      return diff !== 0 ? diff : a.index - b.index
    })
    .slice(0, maxItems)
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.item)
}

/** Sanitize and bound claim-source assessments from live events or stored history. */
export function normalizeClaimAssessments(
  value: unknown,
  maxItems = 100,
): ClaimAssessmentData[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parsed: ClaimAssessmentData[] = []
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index]
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const claimId = typeof rec.claim_id === "string" ? rec.claim_id.trim().slice(0, 64) : ""
    const sourceId = typeof rec.source_id === "string" ? rec.source_id.trim().slice(0, 64) : ""
    const status = typeof rec.status === "string" && VALID_CLAIM_STATUSES.has(rec.status as ClaimAssessmentStatus)
      ? (rec.status as ClaimAssessmentStatus)
      : null
    if (!claimId || !sourceId || !status) continue
    const claim = typeof rec.claim === "string" ? truncateCodePoints(rec.claim, 500) : ""
    const reason = typeof rec.reason === "string" ? truncateCodePoints(rec.reason, 200) : ""
    const citationNumber =
      typeof rec.citation_number === "number" &&
      Number.isInteger(rec.citation_number) &&
      rec.citation_number >= 1
        ? rec.citation_number
        : null
    parsed.push({
      claim_id: claimId,
      claim,
      source_id: sourceId,
      citation_number: citationNumber,
      status,
      reason,
      corroborated: rec.corroborated === true,
    })
  }
  return boundClaimAssessments(parsed, maxItems)
}

export type EvidenceSummaryTone =
  | "supported"
  | "contradicted"
  | "insufficient"
  | "not_assessed"
  | "none"

export interface EvidenceSummaryView {
  tone: EvidenceSummaryTone
  shortLabel: string
  detail: string
  sourcesCited: number
  sourcesSupported: number
  sourcesContradicted: number
  claimsSupported: number
  claimsContradicted: number
  claimsInsufficient: number
  claimsNotAssessed: number
  claimsCorroborated: number
  totalAssessments: number
}

/** True when a verification summary carries any Phase 3-only source or claim outcome field. */
export function hasPhase3Verification(
  verification: VerificationSummaryData | null | undefined,
): boolean {
  return Boolean(
    verification &&
      (typeof verification.sources_cited === "number" ||
        typeof verification.sources_contradicted === "number" ||
        typeof verification.claims_supported === "number" ||
        typeof verification.claims_contradicted === "number" ||
        typeof verification.claims_insufficient === "number" ||
        typeof verification.claims_not_assessed === "number" ||
        typeof verification.claims_corroborated === "number"),
  )
}

/**
 * Single source of truth for claim-level evidence verification labels and denominators
 * shared across the process sidebar, final answer drawer, and history views.
 */
export function summarizeEvidenceState(
  verification: VerificationSummaryData | null | undefined,
  claimAssessments: ClaimAssessmentData[] | null | undefined,
  citedCount: number,
): EvidenceSummaryView {
  const assessments = Array.isArray(claimAssessments) ? claimAssessments : []
  const sourcesCited =
    typeof verification?.sources_cited === "number"
      ? verification.sources_cited
      : Math.max(0, citedCount)

  const supportedFromAssessments = new Set(
    assessments.filter((a) => a.status === "supported").map((a) => a.source_id),
  ).size
  const contradictedFromAssessments = new Set(
    assessments.filter((a) => a.status === "contradicted").map((a) => a.source_id),
  ).size

  const hasPhase3Outcomes =
    assessments.length > 0 || hasPhase3Verification(verification)
  const hasKnownSupportedNumerator =
    (hasPhase3Outcomes && typeof verification?.sources_verified === "number") ||
    assessments.length > 0
  const sourcesSupported =
    hasPhase3Outcomes && typeof verification?.sources_verified === "number"
      ? verification.sources_verified
      : supportedFromAssessments
  const sourcesContradicted = Math.max(
    typeof verification?.sources_contradicted === "number"
      ? verification.sources_contradicted
      : 0,
    contradictedFromAssessments,
  )

  const claimsSupported =
    typeof verification?.claims_supported === "number"
      ? verification.claims_supported
      : assessments.filter((a) => a.status === "supported").length
  const claimsContradicted = Math.max(
    typeof verification?.claims_contradicted === "number"
      ? verification.claims_contradicted
      : 0,
    assessments.filter((a) => a.status === "contradicted").length,
  )
  const claimsInsufficient =
    typeof verification?.claims_insufficient === "number"
      ? verification.claims_insufficient
      : assessments.filter((a) => a.status === "insufficient_evidence").length
  const claimsNotAssessed =
    typeof verification?.claims_not_assessed === "number"
      ? verification.claims_not_assessed
      : assessments.filter((a) => a.status === "not_assessed").length
  const claimsCorroborated =
    typeof verification?.claims_corroborated === "number"
      ? verification.claims_corroborated
      : new Set(assessments.filter((a) => a.corroborated).map((a) => a.claim_id)).size

  const totalAssessments =
    claimsSupported + claimsContradicted + claimsInsufficient + claimsNotAssessed

  const base = {
    sourcesCited,
    sourcesSupported,
    sourcesContradicted,
    claimsSupported,
    claimsContradicted,
    claimsInsufficient,
    claimsNotAssessed,
    claimsCorroborated,
    totalAssessments,
  }

  if (claimsContradicted > 0 || sourcesContradicted > 0) {
    const count = claimsContradicted > 0 ? claimsContradicted : sourcesContradicted
    const citedDetails: string[] = []
    if (hasKnownSupportedNumerator && sourcesCited > 0) {
      citedDetails.push(`${sourcesSupported}/${sourcesCited} cited supported`)
    }
    if (sourcesContradicted > 0) {
      citedDetails.push(`${sourcesContradicted} contradicting`)
    }
    const citedPart = citedDetails.length > 0 ? ` (${citedDetails.join(", ")})` : ""
    const lead =
      claimsContradicted > 0
        ? `${claimsContradicted} claim check${claimsContradicted === 1 ? "" : "s"} contradicted by cited source content`
        : `${sourcesContradicted} cited source${sourcesContradicted === 1 ? "" : "s"} contradicted checked claims`
    return {
      ...base,
      tone: "contradicted",
      shortLabel: `Contradicted (${count})`,
      detail: `${lead}${citedPart}.`,
    }
  }

  const explicitlyNoExternalSources =
    verification?.sources_cited === 0 || verification?.external_sources_used === false
  if (explicitlyNoExternalSources && sourcesCited === 0 && totalAssessments === 0) {
    return {
      ...base,
      tone: "none",
      shortLabel: "No external sources",
      detail: "No external sources were cited in this answer.",
    }
  }

  if (claimsSupported > 0 || sourcesSupported > 0) {
    const hasKnownDenominator = sourcesCited > 0
    const canShowSourceFraction = hasKnownSupportedNumerator && hasKnownDenominator
    const shortLabel = canShowSourceFraction
      ? `${sourcesSupported}/${sourcesCited} cited supported`
      : hasKnownSupportedNumerator && sourcesSupported > 0
        ? `${sourcesSupported} source${sourcesSupported === 1 ? "" : "s"} supported`
        : `${claimsSupported} claim${claimsSupported === 1 ? "" : "s"} supported`
    const notes: string[] = []
    if (!hasKnownDenominator) {
      notes.push("total cited sources not recorded")
    }
    if (claimsCorroborated > 0) {
      notes.push(
        `${claimsCorroborated} claim${claimsCorroborated === 1 ? "" : "s"} corroborated across independent domains`,
      )
    } else if (hasKnownDenominator && sourcesCited === 1) {
      notes.push("single source — not corroborated across independent domains")
    } else {
      notes.push("not corroborated across independent domains")
    }
    if (claimsInsufficient > 0) {
      notes.push(`${claimsInsufficient} insufficient`)
    }
    if (claimsNotAssessed > 0) {
      notes.push(`${claimsNotAssessed} not assessed`)
    }
    const lead = canShowSourceFraction
      ? `${sourcesSupported} of ${sourcesCited} cited source${sourcesCited === 1 ? "" : "s"} support checked claims`
      : hasKnownSupportedNumerator && sourcesSupported > 0
        ? `${sourcesSupported} supported source${sourcesSupported === 1 ? "" : "s"} recorded`
        : `${claimsSupported} supported claim check${claimsSupported === 1 ? "" : "s"} recorded${
            hasKnownDenominator
              ? ` across ${sourcesCited} cited source${sourcesCited === 1 ? "" : "s"}`
              : ""
          }`
    return {
      ...base,
      tone: "supported",
      shortLabel,
      detail: `${lead} (${notes.join("; ")}).`,
    }
  }

  if (claimsInsufficient > 0) {
    const citedSuffix =
      sourcesCited > 0
        ? ` across ${sourcesCited} cited source${sourcesCited === 1 ? "" : "s"}`
        : ""
    return {
      ...base,
      tone: "insufficient",
      shortLabel: "Insufficient evidence",
      detail: `${claimsInsufficient} claim check${claimsInsufficient === 1 ? "" : "s"} had insufficient source content${citedSuffix}.`,
    }
  }

  return {
    ...base,
    tone: "not_assessed",
    shortLabel: "Not assessed",
    detail:
      sourcesCited > 0
        ? "Claim-level support has not been assessed for these cited sources."
        : "Claim-level support has not been assessed for this run.",
  }
}
