/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ProcessSidebar } from "./process-sidebar"
import { initialState, type ExecutionState } from "@/hooks/use-execution"

function makeRunState(overrides: Partial<ExecutionState> = {}): ExecutionState {
  return {
    ...initialState,
    ...overrides,
  }
}

describe("ProcessSidebar", () => {
  afterEach(() => {
    cleanup()
  })

  it("shows unfinished agents as Stopped rather than Completed when cancelled", () => {
    render(
      <ProcessSidebar
        sessionKey="sess-1"
        activeRunId="run-1"
        runs={[
          {
            runId: "run-1",
            question: "Cancelled run",
            state: makeRunState({
              status: "cancelled",
              team: [
                {
                  id: "a1",
                  role: "solver",
                  model_family: "gemini",
                  state: "working",
                  activity: "Drafting response",
                },
              ],
            }),
          },
        ]}
      />,
    )

    expect(screen.getByText("Stopped")).toBeDefined()
    expect(screen.queryByText("Completed")).toBeNull()
  })

  it("names the outdated quota limits of a run, and only then", () => {
    const runs = (staleQuota?: ExecutionState["staleQuota"]) => [
      { runId: "run-1", question: "Q", state: makeRunState({ status: "cancelled", staleQuota }) },
    ]
    const { rerender } = render(
      <ProcessSidebar sessionKey="sess-1" activeRunId="run-1" runs={runs([{ provider_id: "groq", quota_last_verified: "2026-12-06" }])} />,
    )
    expect(screen.getByTestId("stale-quota-note").textContent).toContain("groq (last verified 2026-12-06)")
    for (const none of [[], undefined]) {
      rerender(<ProcessSidebar sessionKey="sess-1" activeRunId="run-1" runs={runs(none)} />)
      expect(screen.queryByTestId("stale-quota-note")).toBeNull()
    }
  })

  it("shows a terminal empty-team message when cancelled or failed before team formation", () => {
    render(
      <ProcessSidebar
        sessionKey="sess-2"
        activeRunId="run-2"
        runs={[
          {
            runId: "run-2",
            question: "Failed early",
            state: makeRunState({
              status: "failed",
              team: [],
              summary: {
                agentCount: 0,
                providers: null,
                debateRounds: null,
                tokens: null,
                elapsedSeconds: 2,
                modelFamilies: null,
                familyCount: null,
                resolvedDisagreementCount: null,
                verification: null,
              },
            }),
          },
        ]}
      />,
    )

    expect(screen.getByText("No agents were formed for this run.")).toBeDefined()
    expect(screen.queryByText("Forming team…")).toBeNull()
  })

  it("scopes source anchor IDs per run and expands collapsed sidebar/block on citationRequest", () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollIntoView,
      configurable: true,
    })

    const runs = [
      {
        runId: "run-a",
        question: "First question",
        state: makeRunState({
          status: "completed",
          sources: [{ id: "s1", url: "https://example.com/a", title: "Source A", verified: true }],
        }),
      },
      {
        runId: "run-b",
        question: "Second question",
        state: makeRunState({
          status: "completed",
          sources: [{ id: "s1", url: "https://example.com/b", title: "Source B", verified: true }],
        }),
      },
    ]

    const { rerender, container } = render(
      <ProcessSidebar sessionKey="sess-3" activeRunId="run-b" runs={runs} />,
    )

    expect(screen.getAllByRole("region", { name: "Sources and research" }).length).toBeGreaterThan(0)
    expect(screen.getAllByText("Not assessed").length).toBeGreaterThan(0)
    expect(container.querySelector(".ag-source-row .text-success")).toBeNull()

    // Collapse the sidebar, then trigger a citation request targeting run-a's first source.
    fireEvent.click(screen.getByTestId("toggle-details-sidebar"))
    expect(screen.getByTestId("details-collapsed-rail")).toBeDefined()

    rerender(
      <ProcessSidebar
        sessionKey="sess-3"
        activeRunId="run-b"
        runs={runs}
        citationRequest={{ runId: "run-a", sourceNumber: 1, nonce: 1 }}
      />,
    )

    expect(screen.getByTestId("execution-details-sidebar")).toBeDefined()
    expect(container.querySelector("#source-run-a-1")).not.toBeNull()
  })

  describe("metrics and critiques", () => {
    const renderCompleted = (overrides: Partial<ExecutionState>) =>
      render(
        <ProcessSidebar
          sessionKey="sess-metrics"
          activeRunId="run-m"
          runs={[
            { runId: "run-m", question: "Q", state: makeRunState({ status: "completed", ...overrides }) },
          ]}
        />,
      )
    const meter = (label: string) =>
      screen.getByText(label, { selector: ".ag-meter-row > span" }).parentElement?.querySelector("b")
        ?.textContent
    const source = (n: number) => ({ id: `s${n}`, url: `https://example.com/${n}` })

    it("shows backend values, not estimates from the label, sources or disagreements", () => {
      renderCompleted({
        confidence: "High",
        sources: [source(1), source(2), source(3)],
        disagreements: [{ id: "d1", agent_id: "a1", issue: "Open conflict" }],
        consensusMetrics: {
          factors: {
            agreement: 0.9,
            calibrated_confidence: 0.71,
            evidence_quality: 0.42,
            contradiction_ratio: 0.17,
            stability: 1,
          },
          weights: { agreement: 0.4, confidence: 0.1, evidence: 0.25, contradiction: 0.15, stability: 0.1 },
          new_info_rate: 0,
          score_basis: "weighted",
        },
      })

      expect(meter("Confidence")).toBe("71%")
      expect(meter("Evidence quality")).toBe("42%")
      expect(meter("Contradictions")).toBe("17%")
      expect(meter("New info")).toBe("0%")
      // The explanation uses the weights that were applied, not fixed text.
      expect(screen.getByText(/agreement 40%, confidence 10%/)).toBeDefined()
    })

    it("shows Not recorded for older runs instead of a percentage", () => {
      renderCompleted({ confidence: "High", consensusScore: 0.9, sources: [source(1)] })

      for (const label of ["Confidence", "Evidence quality", "Contradictions", "New info"]) {
        expect(meter(label)).toBe("Not recorded")
      }
      expect(screen.getByText("Not recorded for this run.")).toBeDefined()
    })

    it.each([
      ["no metrics", undefined],
      [
        "metrics without a score basis",
        { factors: null, weights: null, new_info_rate: 0.5, score_basis: null },
      ],
    ])("does not guess how the score was calculated for a run with %s", (_label, consensusMetrics) => {
      renderCompleted({ consensusScore: 0.9, consensusMetrics })
      const term = screen.getByText("Consensus score", { selector: "dt" })
      expect(term.nextElementSibling?.textContent).toBe("How this score was calculated was not recorded.")
    })

    it("shows critiques without disagreements and separates failures and solo re-runs", () => {
      renderCompleted({
        disagreements: [],
        critiqueActivity: [
          { round: 1, kind: "adversarial", attempted: 1, completed: 1, failed: 0, independent_reruns: 0 },
          { round: 2, kind: "debate", attempted: 3, completed: 1, failed: 1, independent_reruns: 1 },
        ],
      })

      const section = screen.getByRole("region", { name: "Critiques" })
      expect(section.textContent).toContain("2/4 completed")
      expect(section.textContent).toContain("Round 1 (adversarial): 1 attempted · 1 completed · 0 failed")
      expect(section.textContent).toContain(
        "Round 2: 3 attempted · 1 completed · 1 failed · 1 without a recorded outcome · 1 re-ran alone (not a critique)",
      )
      expect(screen.queryByRole("region", { name: "Disagreements" })).toBeNull()
    })

    it("does not present disagreements as critiques", () => {
      renderCompleted({
        critiqueActivity: [],
        disagreements: [{ id: "d1", agent_id: "a1", issue: "Conflict", resolved: true }],
      })

      expect(screen.getByRole("region", { name: "Critiques" }).textContent).toContain(
        "No critique round ran.",
      )
      expect(screen.getByRole("region", { name: "Disagreements" }).textContent).toContain("1/1 resolved")
    })
  })

  describe("claim-level evidence verification indicators", () => {
    const renderRun = (overrides: Partial<ExecutionState>) =>
      render(
        <ProcessSidebar
          sessionKey="sess-verify"
          activeRunId="run-v"
          runs={[
            { runId: "run-v", question: "Verify Q", state: makeRunState({ status: "completed", ...overrides }) },
          ]}
        />,
      )

    it("surfaces contradicted evidence as Contradicted rather than verified", () => {
      renderRun({
        sources: [
          { id: "s1", url: "https://alpha.example/doc", title: "Alpha" },
          { id: "s2", url: "https://beta.example/doc", title: "Beta" },
        ],
        summary: {
          agentCount: 3,
          providers: ["groq"],
          debateRounds: 1,
          tokens: 100,
          elapsedSeconds: 5,
          modelFamilies: null,
          familyCount: 3,
          resolvedDisagreementCount: 0,
          verification: {
            sources_cited: 2,
            sources_verified: 1,
            sources_contradicted: 1,
            claims_supported: 1,
            claims_contradicted: 1,
            claims_insufficient: 0,
            claims_not_assessed: 0,
            claims_corroborated: 0,
          },
        },
        claimAssessments: [
          {
            claim_id: "claim-1",
            claim: "Boiling point is 100C",
            source_id: "pool-1",
            citation_number: 1,
            status: "supported",
            reason: "Alpha confirms 100C.",
            corroborated: false,
          },
          {
            claim_id: "claim-2",
            claim: "Boiling point is 50C",
            source_id: "pool-2",
            citation_number: 2,
            status: "contradicted",
            reason: "Beta states 100C, contradicting 50C.",
            corroborated: false,
          },
        ],
      })

      expect(screen.getByTestId("source-verification-pill").textContent).toContain("Contradicted (1)")
      expect(screen.getByTestId("source-verification-detail").textContent).toContain("1/2 cited supported")
      expect(screen.getByText("Contradicted")).toBeDefined()
      expect(screen.getByText(/Beta states 100C, contradicting 50C\./)).toBeDefined()
    })

    it("distinguishes single-source support from multi-domain corroboration", () => {
      const { unmount } = renderRun({
        sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
        summary: {
          agentCount: 2,
          providers: null,
          debateRounds: 1,
          tokens: null,
          elapsedSeconds: 4,
          modelFamilies: null,
          familyCount: 2,
          resolvedDisagreementCount: 0,
          verification: {
            sources_cited: 1,
            sources_verified: 1,
            claims_supported: 1,
            claims_corroborated: 0,
          },
        },
        claimAssessments: [
          {
            claim_id: "claim-1",
            claim: "Fact A",
            source_id: "pool-1",
            citation_number: 1,
            status: "supported",
            reason: "Alpha confirms Fact A.",
            corroborated: false,
          },
        ],
      })

      expect(screen.getByTestId("source-verification-pill").textContent).toContain("1/1 cited supported")
      expect(screen.getByTestId("source-verification-detail").textContent).toContain("single source")
      expect(screen.getByTestId("source-verification-detail").textContent).not.toContain("100%")
      unmount()

      renderRun({
        sources: [
          { id: "s1", url: "https://alpha.example/doc", title: "Alpha" },
          { id: "s2", url: "https://beta.example/doc", title: "Beta" },
        ],
        summary: {
          agentCount: 2,
          providers: null,
          debateRounds: 1,
          tokens: null,
          elapsedSeconds: 4,
          modelFamilies: null,
          familyCount: 2,
          resolvedDisagreementCount: 0,
          verification: {
            sources_cited: 2,
            sources_verified: 2,
            claims_supported: 2,
            claims_corroborated: 1,
          },
        },
        claimAssessments: [
          {
            claim_id: "claim-1",
            claim: "Fact A",
            source_id: "pool-1",
            citation_number: 1,
            status: "supported",
            reason: "Alpha confirms Fact A.",
            corroborated: true,
          },
          {
            claim_id: "claim-1",
            claim: "Fact A",
            source_id: "pool-2",
            citation_number: 2,
            status: "supported",
            reason: "Beta independently confirms Fact A.",
            corroborated: true,
          },
        ],
      })

      expect(screen.getByTestId("source-verification-pill").textContent).toContain("2/2 cited supported")
      expect(screen.getByTestId("source-verification-detail").textContent).toContain("1 claim corroborated")
      expect(screen.getAllByText("Supported · Corroborated")).toHaveLength(2)
    })

    it("renders Insufficient evidence when source content cannot substantiate the claim", () => {
      renderRun({
        sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
        summary: {
          agentCount: 2,
          providers: null,
          debateRounds: 1,
          tokens: null,
          elapsedSeconds: 4,
          modelFamilies: null,
          familyCount: 2,
          resolvedDisagreementCount: 0,
          verification: {
            sources_cited: 1,
            sources_verified: 0,
            claims_insufficient: 1,
          },
        },
        claimAssessments: [
          {
            claim_id: "claim-1",
            claim: "Unbacked claim",
            source_id: "pool-1",
            citation_number: 1,
            status: "insufficient_evidence",
            reason: "Excerpt does not mention the claim.",
            corroborated: false,
          },
        ],
      })

      expect(screen.getByTestId("source-verification-pill").textContent).toContain("Insufficient evidence")
      expect(screen.getByText(/Excerpt does not mention the claim\./)).toBeDefined()
    })

    it("matches the displayed reason to the assessment status that determines the source badge", () => {
      renderRun({
        sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
        summary: {
          agentCount: 2,
          providers: null,
          debateRounds: 1,
          tokens: null,
          elapsedSeconds: 4,
          modelFamilies: null,
          familyCount: 2,
          resolvedDisagreementCount: 0,
          verification: {
            sources_cited: 1,
            sources_verified: 1,
            claims_supported: 1,
            claims_insufficient: 1,
            claims_corroborated: 0,
          },
        },
        claimAssessments: [
          {
            claim_id: "claim-1",
            claim: "Unbacked detail",
            source_id: "pool-1",
            citation_number: 1,
            status: "insufficient_evidence",
            reason: "Excerpt does not mention the secondary detail.",
            corroborated: false,
          },
          {
            claim_id: "claim-2",
            claim: "Core claim",
            source_id: "pool-1",
            citation_number: 1,
            status: "supported",
            reason: "Alpha directly confirms the core claim.",
            corroborated: false,
          },
        ],
      })

      expect(screen.getByText("Supported")).toBeDefined()
      expect(screen.getByText(/Alpha directly confirms the core claim\./)).toBeDefined()
      expect(screen.queryByText(/Excerpt does not mention the secondary detail\./)).toBeNull()
    })

    it("shows Contradicted with its reason when one source has both supported and contradicted claims", () => {
      renderRun({
        sources: [{ id: "s1", url: "https://alpha.example/doc", title: "Alpha" }],
        summary: {
          agentCount: 2,
          providers: null,
          debateRounds: 1,
          tokens: null,
          elapsedSeconds: 4,
          modelFamilies: null,
          familyCount: 2,
          resolvedDisagreementCount: 0,
          verification: {
            sources_cited: 1,
            sources_verified: 1,
            sources_contradicted: 1,
            claims_supported: 1,
            claims_contradicted: 1,
            claims_corroborated: 0,
          },
        },
        claimAssessments: [
          {
            claim_id: "claim-1",
            claim: "Supported claim",
            source_id: "pool-1",
            citation_number: 1,
            status: "supported",
            reason: "Alpha confirms the first claim.",
            corroborated: false,
          },
          {
            claim_id: "claim-2",
            claim: "Contradicted claim",
            source_id: "pool-1",
            citation_number: 1,
            status: "contradicted",
            reason: "Alpha contradicts the second claim.",
            corroborated: false,
          },
        ],
      })

      expect(screen.getByText("Contradicted")).toBeDefined()
      expect(screen.getByText(/Alpha contradicts the second claim\./)).toBeDefined()
      expect(screen.queryByText(/Alpha confirms the first claim\./)).toBeNull()
    })
  })
})
