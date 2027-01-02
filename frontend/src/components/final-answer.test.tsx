import { describe, expect, it, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { FinalAnswer } from "./final-answer"
import { ProcessSidebar } from "./process-sidebar"
import sourceEntries from "../../../tests/fixtures/source-snippet.json"
import type { ExecutionState } from "@/hooks/use-execution"

vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}))

function makeState(confidence: ExecutionState["confidence"]): ExecutionState {
  return {
    status: "completed",
    connectionState: "connected",
    team: [],
    consensusScore: 0.9,
    consensusHistory: [],
    disagreements: [],
    sources: [],
    timerSeconds: null,
    finalAnswer: "The answer is available.",
    confidence,
    uncertaintyNote: null,
    question: "What is the answer?",
    attachments: [],
    round: 1,
    degradedMode: false,
    quotaWarning: null,
    feed: [],
    summary: null,
  }
}

describe("FinalAnswer confidence display", () => {
  const cases = sourceEntries.flatMap((source) =>
    source.destinations.map((destination) => ({ ...destination, source })),
  )
  it.each(cases)("preserves $url in the answer and sidebar", ({ url, markdownUrl, source }) => {
    const state = makeState("High")
    state.sources = [{ id: "s1", title: source.title, url, verified: false }]
    state.finalAnswer = `## Sources\n\n${source.markdown.replace("{destination}", markdownUrl)}`
    const { container } = render(
      <>
        <FinalAnswer state={state} />
        <ProcessSidebar
          sessionKey="session"
          activeRunId="run"
          runs={[{ runId: "run", question: "Question?", state }]}
        />
      </>,
    )
    const list = container.querySelector(".assembly-answer-prose ol")
    expect(list?.getAttribute("start")).toBe("2")
    const entry = list!.querySelector("li")!
    expect(Array.from(entry.children, (node) => node.tagName)).toEqual(["A", "CODE"])
    expect(container.querySelectorAll(".assembly-answer-prose a")).toHaveLength(1)
    expect(entry.firstElementChild?.textContent).toBe(source.title)
    const sidebarHref = container.querySelector(".ag-source-row a")?.getAttribute("href")
    expect(sidebarHref).toBe(url)
    expect(entry.firstElementChild?.getAttribute("href")).toBe(sidebarHref)
    const excerpt = entry.querySelector("code")!
    expect(excerpt.childElementCount).toBe(0)
    expect(excerpt.textContent).toBe(source.snippet.split(/\s+/).join(" "))
  })

  it.each([
    { confidence: "High" as const, expectedClass: "bg-success/20" },
    { confidence: "Moderate" as const, expectedClass: "bg-warning/20" },
    { confidence: "Low" as const, expectedClass: "bg-danger/20" },
  ])("renders an explicitly assessed $confidence confidence", ({ confidence, expectedClass }) => {
    render(<FinalAnswer state={makeState(confidence)} />)

    const label = screen.getByTestId("confidence-label")
    expect(label.textContent).toContain(`Confidence: ${confidence}`)
    expect(label.getAttribute("data-confidence")).toBe(confidence)
    expect(label.className).toContain(expectedClass)
    expect(label.getAttribute("aria-label")).toContain(`Confidence assessment: ${confidence}`)
  })

  it("renders persisted metrics for completed investigations", () => {
    const state = makeState("Moderate")
    state.team = []
    state.round = 0
    state.disagreements = []
    state.summary = {
      agentCount: 3,
      providers: ["groq", "openrouter"],
      debateRounds: 2,
      tokens: 1200,
      elapsedSeconds: 42,
      modelFamilies: null,
      familyCount: 2,
      resolvedDisagreementCount: 4,
      verification: {
        agents: 3,
        families: 2,
        rounds: 2,
        disagreements_resolved: 4,
        sources_verified: 3,
      },
    }

    render(<FinalAnswer state={state} />)
    fireEvent.click(screen.getByTestId("confidence-label"))

    expect(screen.getByText("3 Agents")).toBeDefined()
    expect(screen.getByText("2 Model Families")).toBeDefined()
    expect(screen.getByText("2 Debate Rounds")).toBeDefined()
    expect(screen.getByText("4 resolved")).toBeDefined()
  })

  it("shows unavailable rather than fabricated zeroes for legacy completed runs", () => {
    const state = makeState(null)
    state.team = []
    state.round = 0
    state.summary = {
      agentCount: null,
      providers: null,
      debateRounds: null,
      tokens: null,
      elapsedSeconds: null,
      modelFamilies: null,
      familyCount: null,
      resolvedDisagreementCount: null,
      verification: null,
    }

    render(<FinalAnswer state={state} />)
    fireEvent.click(screen.getByTestId("confidence-label"))

    expect(screen.getAllByText("Unavailable").length).toBeGreaterThanOrEqual(4)
    expect(screen.queryByText("0 Agents")).toBeNull()
    expect(screen.queryByText("0 Debate Rounds")).toBeNull()
  })

  it("renders missing confidence as a neutral, accessible Not assessed state", () => {
    render(<FinalAnswer state={makeState(null)} />)

    const label = screen.getByTestId("confidence-label")
    expect(label.textContent).toContain("Confidence: Not assessed")
    expect(label.getAttribute("data-confidence")).toBe("unknown")
    expect(label.className).toContain("text-muted-foreground")
    expect(label.className).toContain("border-border")
    expect(label.className).not.toContain("bg-success/20")
    expect(label.getAttribute("aria-label")).toContain("Confidence assessment: Not assessed")
    expect(label.getAttribute("aria-expanded")).toBe("false")

    fireEvent.click(label)
    expect(label.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText("Team Size")).toBeDefined()
  })
})


describe("FinalAnswer Markdown sanitization", () => {
  it("renders ordinary Markdown, GFM tables/lists, syntax highlighting, and math", () => {
    const state = makeState("Moderate")
    state.finalAnswer = [
      "# Safe heading",
      "",
      "- first item",
      "- second item",
      "",
      "| Name | Value |",
      "| --- | ---: |",
      "| item | 2 |",
      "",
      "```js",
      "const answer = 42",
      "```",
      "",
      "Inline math: $x^2 + y^2 = z^2$",
      "Power: $x^2$",
      "Fraction: $\\frac{1}{2}$",
      "Cancellation: $\\cancel{x}$",
    ].join("\n")

    const { container } = render(<FinalAnswer state={state} />)
    expect(screen.getByRole("heading", { name: "Safe heading" })).toBeDefined()
    expect(container.querySelector("table")).not.toBeNull()
    expect(container.querySelector("ul li")).not.toBeNull()
    expect(container.querySelector("code.hljs.language-js")).not.toBeNull()
    expect(container.querySelector("code .hljs-keyword")).not.toBeNull()
    expect(container.querySelector(".katex")).not.toBeNull()
    expect(container.querySelector(".katex span")).not.toBeNull()
    expect(container.querySelector(".katex .frac-line")?.classList.contains("frac-line")).toBe(true)
    expect(container.querySelector(".katex .katex-sizing")).not.toBeNull()
    expect(container.querySelector(".katex .katex-base")).not.toBeNull()
    expect(container.querySelector(".katex .katex-strut")).not.toBeNull()
    expect(container.querySelector(".katex-html")?.getAttribute("aria-hidden")).toBe("true")

    const cancellationLine = container.querySelector(".katex svg line")
    expect(cancellationLine).not.toBeNull()
    expect(cancellationLine?.getAttribute("x1")).toBe("0")
    expect(cancellationLine?.getAttribute("y1")).toBe("100%")
    expect(cancellationLine?.getAttribute("x2")).toBe("100%")
    expect(cancellationLine?.getAttribute("y2")).toBe("0")
    expect(cancellationLine?.getAttribute("stroke-width")).toBe("0.046em")
  })

  it("does not create active HTML or preserve dangerous links and handler attributes", () => {
    const state = makeState("Moderate")
    state.finalAnswer = [
      '<img src=x onerror="window.__markdownXss = true">',
      '<svg onload="window.__markdownXss = true"><script>alert(1)</script></svg>',
      '<iframe src="javascript:alert(1)"></iframe>',
      "",
      '[run](javascript:alert%281%29)',
      '[data](data:text/html,boom)',
      '[uppercase](HTTPS://example.com/upper)',
      '[mixed-case](MaIlTo:reader@example.com)',
      "",
      "Use <button> to submit.",
      '<a href="https://safe.example" onclick="window.__markdownXss = true">raw html link</a>',
      '<span style="background:url(javascript:alert(1))" onmouseover="alert(1)">styled raw html</span>',
      "",
      '[safe](https://example.com)',
    ].join("\n")

    const { container } = render(<FinalAnswer state={state} />)
    const answer = container.querySelector(".assembly-answer-prose")
    expect(answer).not.toBeNull()
    expect(answer?.querySelector("img, svg, iframe, script")).toBeNull()
    expect(answer?.querySelector("[onerror], [onload], [onclick], [onmouseover]")).toBeNull()
    expect(Array.from(answer?.querySelectorAll("a") ?? []).some((link) =>
      /^(javascript|data):/i.test(link.getAttribute("href") ?? ""),
    )).toBe(false)
    expect(answer?.querySelector('a[href="https://example.com"]')).not.toBeNull()
    expect(answer?.querySelector('a[href="https://example.com/upper"]')).not.toBeNull()
    expect(answer?.querySelector('a[href="mailto:reader@example.com"]')).not.toBeNull()
    expect(answer?.textContent).toContain("Use <button> to submit.")
    expect(answer?.querySelector("button")).toBeNull()
    expect(screen.getByText(/raw html link/).tagName).not.toBe("A")
    expect(answer?.querySelector('[style*="javascript"]')).toBeNull()
  })

  it("renders malformed Markdown as text without introducing executable nodes", () => {
    const state = makeState("Moderate")
    state.finalAnswer = '<script>window.__markdownXss = true</script>\n\n[broken](javascript:alert(1)'
    const { container } = render(<FinalAnswer state={state} />)
    expect(container.querySelector("script")).toBeNull()
    expect(container.querySelector("[onerror], [onload], [onclick]")).toBeNull()
  })

  it("keeps GFM footnote references and backlinks connected after sanitization", () => {
    const state = makeState("Moderate")
    state.finalAnswer = [
      "A statement with a footnote[^detail].",
      "",
      "[^detail]: The footnote definition remains available.",
    ].join("\n")

    const { container } = render(<FinalAnswer state={state} />)
    const answer = container.querySelector(".assembly-answer-prose")
    const reference = answer?.querySelector<HTMLAnchorElement>("a[data-footnote-ref]")
    const backref = answer?.querySelector<HTMLAnchorElement>("a[data-footnote-backref]")
    const ids = Array.from(answer?.querySelectorAll<HTMLElement>("[id]") ?? []).map((element) => element.id)

    expect(reference).not.toBeNull()
    expect(backref).not.toBeNull()

    const referenceTarget = reference?.getAttribute("href")?.slice(1)
    const backrefTarget = backref?.getAttribute("href")?.slice(1)
    expect(referenceTarget).toBeTruthy()
    expect(backrefTarget).toBeTruthy()
    expect(ids).toContain(referenceTarget)
    expect(ids).toContain(backrefTarget)
    expect(ids.every((id) => id.startsWith("user-content-"))).toBe(true)
  })

  it("hides the empty 'No external sources were used.' block while keeping real cited sources", () => {
    const emptyState = makeState("Moderate")
    emptyState.finalAnswer = [
      "The sum is 462.",
      "",
      "### Sources",
      "No external sources were used.",
      "",
      "---",
      "*This answer was assembled by 2 AI agents.*",
    ].join("\n")

    const { rerender, container } = render(<FinalAnswer state={emptyState} />)
    expect(screen.queryByText(/No external sources were used/i)).toBeNull()
    expect(screen.queryByText(/No external sources were cited/i)).toBeNull()
    expect(screen.getByText(/The sum is 462\./)).toBeDefined()
    expect(container.querySelector(".cin-answer-attribution")?.textContent).toBe(
      "This answer was assembled by 2 AI agents.",
    )

    const citedState = makeState("High")
    citedState.finalAnswer = "Answer.\n\n### Sources\n[1] Example (https://example.com)"
    rerender(<FinalAnswer state={citedState} />)
    expect(screen.getByRole("heading", { name: "Sources" })).toBeDefined()
  })

  it("keeps an icon-only copy button while omitting Final synthesis, Export, and Ask another", () => {
    render(<FinalAnswer state={makeState("High")} />)
    expect(screen.getByRole("button", { name: /Copy answer/i })).toBeDefined()
    expect(screen.queryByText("Copy answer")).toBeNull()
    expect(screen.queryByText(/Final synthesis/i)).toBeNull()
    expect(screen.queryByRole("button", { name: /Export/i })).toBeNull()
    expect(screen.queryByRole("link", { name: /Ask another/i })).toBeNull()
  })

  it("preserves empty-Sources examples inside code fences while stripping the trailing generated block", () => {
    const state = makeState("High")
    state.finalAnswer = [
      "Example markdown:",
      "",
      "```markdown",
      "### Sources",
      "No external sources were used.",
      "```",
      "",
      "### Sources",
      "No external sources were used.",
      "",
      "---",
      "*This answer was assembled by 2 AI agents.*",
    ].join("\n")

    const { container } = render(<FinalAnswer state={state} />)
    expect(container.querySelector("pre code")?.textContent).toContain("No external sources were used.")
  })

  it("scopes source citation targets by runId and triggers onCitationClick", () => {
    const state = makeState("High")
    state.finalAnswer = "Claim backed by [1](#source-1)."
    state.sources = [{ id: "s1", url: "https://example.com/a", title: "Alpha Source", verified: true }]
    const clicks: number[] = []

    const { container } = render(
      <FinalAnswer
        state={state}
        runId="local-turn-2"
        onCitationClick={(num) => clicks.push(num)}
      />,
    )

    const inlineLink = container.querySelector(".assembly-answer-prose a")
    expect(inlineLink?.getAttribute("href")).toBe("#source-local-turn-2-1")
    inlineLink?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(clicks).toEqual([1])
  })

  it("displays contradiction warning chip and per-claim verification drawer details", () => {
    const state = makeState("Moderate")
    state.sources = [
      { id: "s1", url: "https://alpha.example/a", title: "Alpha Source" },
      { id: "s2", url: "https://beta.example/b", title: "Beta Source" },
    ]
    state.summary = {
      agentCount: 3,
      providers: ["groq"],
      debateRounds: 1,
      tokens: 150,
      elapsedSeconds: 8,
      modelFamilies: ["llama", "gemini"],
      familyCount: 2,
      resolvedDisagreementCount: 1,
      verification: {
        agents: 3,
        families: 2,
        rounds: 1,
        disagreements_resolved: 1,
        sources_cited: 2,
        sources_verified: 1,
        sources_contradicted: 1,
        claims_supported: 1,
        claims_contradicted: 1,
        claims_corroborated: 0,
      },
    }
    state.claimAssessments = [
      {
        claim_id: "claim-1",
        claim: "Supported claim",
        source_id: "pool-1",
        citation_number: 1,
        status: "supported",
        reason: "Alpha confirms.",
        corroborated: false,
      },
      {
        claim_id: "claim-2",
        claim: "Contested claim",
        source_id: "pool-2",
        citation_number: 2,
        status: "contradicted",
        reason: "Beta directly contradicts.",
        corroborated: false,
      },
    ]

    render(<FinalAnswer state={state} />)
    expect(screen.getByTestId("evidence-contradiction-chip").textContent).toContain("Contradicted (1)")

    fireEvent.click(screen.getByTestId("confidence-label"))
    expect(screen.getByTestId("evidence-verification-summary").textContent).toContain("Contradicted (1)")
    expect(screen.getByTestId("evidence-verification-summary").textContent).toContain("1/2 cited supported")
    const list = screen.getByTestId("claim-assessments-list")
    expect(list.textContent).toContain("Supported claim")
    expect(list.textContent).toContain("Contested claim")
    expect(list.textContent).toContain("Beta directly contradicts.")
  })

  it("shows Not assessed in verification drawer for legacy cited runs without assessments", () => {
    const state = makeState("High")
    state.sources = [{ id: "s1", url: "https://old.example/a", title: "Legacy Source", verified: true }]
    state.summary = {
      agentCount: 2,
      providers: null,
      debateRounds: 1,
      tokens: null,
      elapsedSeconds: 5,
      modelFamilies: null,
      familyCount: 2,
      resolvedDisagreementCount: 0,
      verification: { agents: 2, sources_verified: 0 },
    }

    render(<FinalAnswer state={state} />)
    expect(screen.queryByTestId("evidence-contradiction-chip")).toBeNull()
    fireEvent.click(screen.getByTestId("confidence-label"))
    expect(screen.getByTestId("evidence-verification-summary").textContent).toContain("Not assessed")
    expect(screen.queryByTestId("claim-assessments-list")).toBeNull()
  })

  it("discloses omitted claim assessments when aggregate total exceeds displayed rows", () => {
    const state = makeState("Moderate")
    state.sources = [{ id: "s1", url: "https://alpha.example/a", title: "Alpha Source" }]
    state.summary = {
      agentCount: 2,
      providers: null,
      debateRounds: 1,
      tokens: null,
      elapsedSeconds: 5,
      modelFamilies: null,
      familyCount: 2,
      resolvedDisagreementCount: 0,
      verification: {
        sources_cited: 1,
        sources_verified: 1,
        sources_contradicted: 1,
        claims_supported: 1,
        claims_contradicted: 1,
        claims_not_assessed: 1,
      },
    }
    state.claimAssessments = [
      {
        claim_id: "claim-1",
        claim: "Visible supported claim",
        source_id: "pool-1",
        citation_number: 1,
        status: "supported",
        reason: "Confirmed by source.",
        corroborated: false,
      },
    ]

    render(<FinalAnswer state={state} />)
    expect(screen.getByTestId("evidence-contradiction-chip").textContent).toContain("Contradicted (1)")
    fireEvent.click(screen.getByTestId("confidence-label"))
    expect(screen.getByTestId("claim-assessments-list").textContent).toContain(
      "Claim Checks (showing 1 of 3)",
    )
  })

})
