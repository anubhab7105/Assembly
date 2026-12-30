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
  verification?: {
    agents?: number
    families?: number
    rounds?: number
    disagreements_resolved?: number
    sources_verified?: number
  }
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
