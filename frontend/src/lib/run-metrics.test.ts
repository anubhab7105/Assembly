import { describe, expect, it } from "vitest"
import {
  applyProgressEvent,
  executionStateFromHistory,
  initialState,
  type ExecutionState,
} from "@/hooks/use-execution"
import type { ProgressEvent, ProgressEventType } from "./events"
import { normalizeCritiqueActivityList } from "./run-metrics"
import type { HistoryRecord } from "./storage"

const factors = {
  agreement: 1,
  calibrated_confidence: 0.71,
  evidence_quality: 0,
  contradiction_ratio: 0,
  stability: 0.5,
}
const weights = { agreement: 0.3, confidence: 0.2, evidence: 0.25, contradiction: 0.15, stability: 0.1 }
const consensus = { score: 0.6, new_info_rate: 0.5, factors, weights, score_basis: "weighted" }
const critique = {
  round: 2,
  kind: "debate",
  attempted: 3,
  completed: 0,
  failed: 0,
  independent_reruns: 0,
}

function play(...events: Array<[ProgressEventType, Record<string, unknown>]>): ExecutionState {
  return events.reduce<ExecutionState>(
    (state, [event_type, data], index) =>
      applyProgressEvent(state, {
        event_type,
        execution_id: "run-1",
        seq: index + 1,
        state: null,
        timestamp: "2026-12-25T00:00:00.000Z",
        data,
      } as ProgressEvent),
    initialState,
  )
}

describe("live run metrics", () => {
  it("keeps the backend factors exactly as sent, including zeros", () => {
    expect(play(["consensus.updated", consensus]).consensusMetrics).toEqual({
      factors,
      weights,
      new_info_rate: 0.5,
      score_basis: "weighted",
    })
  })

  it("does not turn sources, disagreements or a confidence label into metrics", () => {
    const state = play(
      ["source.found", { url: "https://example.com" }],
      ["disagreement.opened", { description: "A vs B", agents: ["a"], round: 1 }],
      ["execution.completed", { answer: "A", confidence_label: "high", consensus_score: 0.9 }],
    )
    expect(state.consensusMetrics).toBeNull()
    expect(state.critiqueActivity).toBeNull()
  })

  it("reads an older consensus event without inventing its factors", () => {
    const metrics = play(["consensus.updated", { score: 0.6, new_info_rate: 0 }]).consensusMetrics
    expect(metrics).toMatchObject({ factors: null, new_info_rate: 0, score_basis: null })
  })

  it("treats the new-information placeholder as missing when nothing was scored", () => {
    const state = play(["consensus.updated", { score: 0, new_info_rate: 1, factors: null, weights }])
    expect(state.consensusMetrics).toBeNull()
  })

  it.each([
    ["out of range", { ...factors, agreement: 1.2 }],
    ["incomplete", { agreement: 1 }],
  ])("rejects a factor breakdown that is %s", (_label, invalid) => {
    const state = play(["consensus.updated", { ...consensus, factors: invalid }])
    expect(state.consensusMetrics?.factors).toBeNull()
  })

  it("replaces the started counts with the finished counts for the same round and kind", () => {
    const finished = { ...critique, completed: 2, failed: 1 }
    const strike = { ...critique, kind: "adversarial", attempted: 1 }
    const state = play(
      ["critique.activity", critique],
      ["critique.activity", strike],
      ["critique.activity", finished],
    )
    expect(state.critiqueActivity).toEqual([finished, strike])
  })

  it("keeps live counts when an older completion event has none", () => {
    const state = play(["critique.activity", critique], ["execution.completed", { answer: "A" }])
    expect(state.critiqueActivity).toEqual([critique])
  })

  it("records an explicit empty list as no critique round", () => {
    const state = play(["execution.completed", { answer: "A", critique_activity: [] }])
    expect(state.critiqueActivity).toEqual([])
  })

  it("rejects counts whose outcomes exceed the attempts", () => {
    expect(normalizeCritiqueActivityList([{ ...critique, completed: 3, failed: 1 }])).toBeNull()
  })
})

describe("disagreement records", () => {
  it("reopens a disagreement that returns after being resolved instead of listing it twice", () => {
    const opened = { description: "agent_02 disputes agent_03: Ban cars.", agents: ["agent_02", "agent_03"] }
    const resolved = { ...opened, description: `Resolved: ${opened.description}` }
    const settled = play(
      ["disagreement.opened", { ...opened, round: 2 }],
      ["disagreement.resolved", { ...resolved, round: 3 }],
    )
    expect(settled.disagreements).toMatchObject([{ resolved: true }])

    const reopened = play(
      ["disagreement.opened", { ...opened, round: 2 }],
      ["disagreement.resolved", { ...resolved, round: 3 }],
      ["disagreement.opened", { ...opened, round: 4 }],
    )
    expect(reopened.disagreements).toHaveLength(1)
    expect(reopened.disagreements[0].resolved).toBeFalsy()
  })
})

describe("saved run metrics", () => {
  const legacy: HistoryRecord = {
    id: "run-1",
    question: "Q?",
    answer: "A.",
    status: "completed",
    created_at: "2026-10-15T10:00:00.000Z",
    minutes: 5,
    consensus: 0.8,
    confidence: "High",
  }

  it("leaves the metrics of older runs empty", () => {
    const state = executionStateFromHistory(legacy)
    expect(state.consensusMetrics).toBeNull()
    expect(state.critiqueActivity).toBeNull()
  })

  it("restores saved metrics without changing them", () => {
    const live = play(
      ["consensus.updated", consensus],
      ["execution.completed", { answer: "A.", critique_activity: [critique] }],
    )
    const state = executionStateFromHistory({
      ...legacy,
      consensusMetrics: live.consensusMetrics ?? undefined,
      critiqueActivity: live.critiqueActivity ?? undefined,
    })
    expect(state.consensusMetrics).toEqual(live.consensusMetrics)
    expect(state.critiqueActivity).toEqual([critique])
  })
})
