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
})
