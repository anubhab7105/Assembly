import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"
import { useExecution } from "./use-execution"
import { liveRun } from "@/lib/live-run"
import type { ProgressEvent } from "@/lib/events"

// Mock WebSocket
class MockWebSocket {
  url: string
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onopen: (() => void) | null = null
  readyState: number = WebSocket.OPEN

  constructor(url: string) {
    this.url = url
    // Expose the mock instance globally for tests to emit messages
    ;(globalThis as unknown as Record<string, MockWebSocket>).mockWs = this
  }

  close() {}
  send(data: string) { void data }

  // Test helper to simulate server sending a message
  mockMessage(event: ProgressEvent) {
    if (this.onmessage) {
      this.onmessage({ data: JSON.stringify(event) })
    }
  }
}

type GlobalWithMockSocket = typeof globalThis & { mockWs?: MockWebSocket }

/** Latest mock socket without `any` casts. */
function mockSocket(): MockWebSocket {
  const socket = (globalThis as GlobalWithMockSocket).mockWs
  if (!socket) throw new Error("Expected mock WebSocket to be created")
  return socket
}

vi.mock("@/lib/env", () => ({
  env: { apiUrl: "http://localhost:8000", NEXT_PUBLIC_APP_MODE: "dev", desktopToken: "" },
}))

vi.mock("@/lib/storage", () => ({
  storage: {
    getHistory: vi.fn().mockResolvedValue(null),
    saveHistory: vi.fn().mockResolvedValue(undefined),
    listHistory: vi.fn().mockResolvedValue([]),
  },
}))

describe("useExecution hook", () => {
  let originalWebSocket: typeof WebSocket

  beforeEach(() => {
    originalWebSocket = globalThis.WebSocket
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
    vi.useFakeTimers()
  })

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket
    delete (globalThis as GlobalWithMockSocket).mockWs
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it("initializes with idle state", () => {
    const { result } = renderHook(() => useExecution(null))
    expect(result.current.status).toBe("idle")
    expect(result.current.team).toEqual([])
  })

  it("connects to websocket and updates state on team.ready", () => {
    const { result } = renderHook(() => useExecution("exec_123"))

    const mockWs = mockSocket()
    expect(mockWs).toBeDefined()
    expect(mockWs.url).toContain("ws://localhost:8000/api/executions/ws/exec_123")

    act(() => {
      mockWs.mockMessage({
        event_type: "team.ready",
        execution_id: "exec_123",
        seq: 1,
        state: "running",
        timestamp: new Date().toISOString(),
        data: {
          agents: [{ id: "a1", role: "Critic", model_family: "gemini" }]
        }
      })
    })

    expect(result.current.status).toBe("running")
    expect(result.current.team).toHaveLength(1)
    expect(result.current.team[0].model_family).toBe("gemini")
  })

  it("handles out-of-order/duplicate events (seq filtering)", () => {
    const { result } = renderHook(() => useExecution("exec_123"))
    const mockWs = mockSocket()

    act(() => {
      mockWs.mockMessage({
        event_type: "team.ready",
        execution_id: "exec_123",
        seq: 2, // sequence 2
        state: "running",
        timestamp: new Date().toISOString(),
        data: { agents: [] }
      })
    })

    expect(result.current.status).toBe("running")

    act(() => {
      // Re-send seq 1 (older than current lastSeq of 2)
      mockWs.mockMessage({
        event_type: "execution.started",
        execution_id: "exec_123",
        seq: 1,
        state: "starting",
        timestamp: new Date().toISOString(),
        data: {}
      })
    })

    // Status should NOT revert to starting
    expect(result.current.status).toBe("running")
  })

  it("subscribes to the active web SSE run without opening a second transport", () => {
    const signal = liveRun.begin("local-live-1", "Live question", 5, [])
    liveRun.append("local-live-1", { event_type: "run.started", run_id: "server-run" })
    const { result, unmount } = renderHook(() => useExecution("local-live-1"))

    expect(result.current.question).toBe("Live question")
    expect(result.current.status).toBe("running")
    expect(result.current.feed.some((entry) => entry.message.includes("Investigation started"))).toBe(true)
    expect((globalThis as GlobalWithMockSocket).mockWs).toBeUndefined()

    act(() => {
      liveRun.append("local-live-1", {
        event_type: "team.ready",
        data: { agents: [{ id: "agent-1", role: "Researcher", model_family: "gemini" }] },
      })
    })
    expect(result.current.team).toHaveLength(1)

    act(() => {
      liveRun.cancel("local-live-1")
    })
    expect(signal.aborted).toBe(true)
    expect(result.current.status).toBe("cancelled")
    unmount()
    liveRun.clear("local-live-1")
  })

  it("renders streamed web events into the final execution state", () => {
    const id = "local-live-complete"
    liveRun.begin(id, "Question about evidence", 5, [])
    liveRun.append(id, { event_type: "run.started" })
    liveRun.append(id, { event_type: "plan.ready" })
    liveRun.append(id, {
      event_type: "team.ready",
      data: { agents: [{ id: "a1", role: "Researcher", model_family: "gemini" }] },
    })
    liveRun.append(id, {
      event_type: "source.found",
      data: { url: "https://example.com/source", title: "Primary source" },
    })
    liveRun.append(id, {
      event_type: "source.verified",
      data: { url: "https://example.com/source" },
    })
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: { id: "d1", agent_id: "a1", issue: "Conflicting evidence" },
    })
    liveRun.append(id, {
      event_type: "disagreement.resolved",
      data: { id: "d1", agent_id: "a1", issue: "Conflicting evidence" },
    })
    liveRun.append(id, { event_type: "synthesis.started" })
    liveRun.append(id, {
      event_type: "execution.completed",
      data: {
        answer: "The evidence supports option A.",
        confidence_label: "Moderate",
        consensus_score: 0.82,
        agent_count: 1,
        debate_rounds: 1,
        tokens_used: 900,
        elapsed_seconds: 42,
        sources: [{ url: "https://example.com/source", title: "Primary source" }],
        verification: { agents: 1, families: 1, rounds: 1, disagreements_resolved: 1, sources_verified: 1 },
      },
    })
    liveRun.append(id, { event_type: "run.finished", status: "completed" })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.status).toBe("completed")
    expect(result.current.finalAnswer).toBe("The evidence supports option A.")
    expect(result.current.team).toHaveLength(1)
    expect(result.current.sources).toMatchObject([
      { url: "https://example.com/source", verified: true },
    ])
    expect(result.current.disagreements).toMatchObject([{ id: "d1", resolved: true }])
    expect(result.current.summary).toMatchObject({
      agentCount: 1,
      debateRounds: 1,
      tokens: 900,
      elapsedSeconds: 42,
    })
    unmount()
    liveRun.clear(id)
  })

  it("surfaces a terminal SSE failure in the live execution feed", () => {
    const id = "local-live-failed"
    liveRun.begin(id, "Question that fails", 5, [])
    liveRun.append(id, { event_type: "run.started" })
    liveRun.append(id, {
      event_type: "run.finished",
      status: "failed",
      stage: "synthesis",
      message: "Provider unavailable. Check your key and quota.",
    })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.status).toBe("failed")
    expect(result.current.feed[0]?.message).toContain("Provider unavailable")
    unmount()
    liveRun.clear(id)
  })

  it("converts a persisted active web marker into an interrupted historical run after reload", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-reload",
      question: "Interrupted question",
      answer: "",
      status: "running",
      created_at: new Date().toISOString(),
      minutes: 5,
    })

    const { result } = renderHook(() => useExecution("local-reload"))
    await waitFor(() => expect(result.current.status).toBe("interrupted"))
    expect(result.current.feed[0]?.message).toContain("cannot resume")
    expect(storage.saveHistory).toHaveBeenCalledWith(expect.objectContaining({
      id: "local-reload",
      status: "interrupted",
    }))
  })

  it("loads local stateless runs from device storage without a socket", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-1",
      question: "What is stored?",
      answer: "Stored answer",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 3,
      consensus: 0.9,
    })

    const { result } = renderHook(() => useExecution("local-1"))

    await waitFor(() => {
      expect(result.current.question).toBe("What is stored?")
    })
    expect(result.current.finalAnswer).toBe("Stored answer")
    // Older local history records without a confidence field stay unknown;
    // they must not be promoted to a high-confidence result by the UI.
    expect(result.current.confidence).toBeNull()
    // No websocket for local runs.
    expect((globalThis as GlobalWithMockSocket).mockWs).toBeUndefined()
  })

  it("maps backend wire names on execution.completed (answer/confidence_label)", () => {
    const { result } = renderHook(() => useExecution("exec_123"))
    const mockWs = mockSocket()

    act(() => {
      mockWs.mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_123",
        seq: 1,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: {
          answer: "The team concludes 42.",
          confidence_label: "Moderate",
          consensus_score: 0.64,
          agent_count: 3,
          providers_used: ["groq", "openrouter"],
          debate_rounds: 1,
          tokens_used: 7000,
          elapsed_seconds: 35.7,
          verification: {
            agents: 3,
            families: 2,
            rounds: 1,
            disagreements_resolved: 3,
            sources_verified: 2,
          },
        },
      })
    })

    // Chip label comes from the capped server label, matching the
    // "Confidence:" line the composer writes into the answer.
    expect(result.current.finalAnswer).toBe("The team concludes 42.")
    expect(result.current.confidence).toBe("Moderate")
    expect(result.current.consensusScore).toBe(0.64)
    expect(result.current.summary).toMatchObject({
      agentCount: 3,
      providers: ["groq", "openrouter"],
      debateRounds: 1,
      tokens: 7000,
      elapsedSeconds: 35.7,
      familyCount: 2,
      resolvedDisagreementCount: 3,
      verification: {
        agents: 3,
        families: 2,
        rounds: 1,
        disagreements_resolved: 3,
        sources_verified: 2,
      },
    })
  })

  it("preserves a previously received consensus score when completion omits it", () => {
    const { result } = renderHook(() => useExecution("exec_consensus_fallback"))
    const socket = mockSocket()

    act(() => {
      socket.mockMessage({
        event_type: "consensus.updated",
        execution_id: "exec_consensus_fallback",
        seq: 1,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { score: 0.91, threshold: 0.8, agreed: true },
      })
      socket.mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_consensus_fallback",
        seq: 2,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: { answer: "The team completed without a final score field." },
      })
    })

    expect(result.current.consensusScore).toBe(0.91)
  })

  it("shows only final cited sources after completion, not every retrieved hit", () => {
    const { result } = renderHook(() => useExecution("exec_citations"))
    const mockWs = mockSocket()

    act(() => {
      mockWs.mockMessage({
        event_type: "source.found",
        execution_id: "exec_citations",
        seq: 1,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { title: "Cited source", url: "https://cited.test/article" },
      })
      mockWs.mockMessage({
        event_type: "source.found",
        execution_id: "exec_citations",
        seq: 2,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { title: "Retrieved but unused", url: "https://unused.test/article" },
      })
      // The backend verification event identifies the source by URL, not ID.
      mockWs.mockMessage({
        event_type: "source.verified",
        execution_id: "exec_citations",
        seq: 3,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { title: "Cited source", url: "https://cited.test/article" },
      })
    })

    expect(result.current.sources).toHaveLength(2)
    expect(result.current.sources[0].verified).toBe(true)
    expect(result.current.sources[1].verified).toBeUndefined()

    act(() => {
      mockWs.mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_citations",
        seq: 4,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: {
          answer: "A grounded answer [1].",
          confidence_label: "Moderate",
          sources: [
            {
              title: "Cited source",
              url: "https://cited.test/article",
              snippet: "The source excerpt.",
            },
          ],
        },
      })
    })

    expect(result.current.sources).toEqual([
      {
        id: "search-1",
        title: "Cited source",
        url: "https://cited.test/article",
        snippet: "The source excerpt.",
        verified: true,
      },
    ])
    expect(result.current.sources.some((source) => source.title === "Retrieved but unused")).toBe(false)
  })

  it("hydrates confidence and summary from device history", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-2",
      question: "Q?",
      answer: "A.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
      consensus: 0.64,
      confidence: "Moderate",
      agentCount: 3,
      providers: ["groq"],
      debateRounds: 1,
      tokens: 7000,
      elapsedSeconds: 35.7,
      sources: [{
        id: "source-1",
        url: "https://example.com/article",
        title: "Stored citation",
        verified: true,
      }],
    })

    const { result } = renderHook(() => useExecution("local-2"))

    await waitFor(() => {
      expect(result.current.confidence).toBe("Moderate")
    })
    expect(result.current.summary).toMatchObject({ agentCount: 3, tokens: 7000 })
    expect(result.current.sources).toMatchObject([{
      url: "https://example.com/article",
      title: "Stored citation",
      verified: true,
    }])
  })

  it("preserves completed verification metrics when reopening local history", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-metrics",
      question: "Q?",
      answer: "A.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
      agentCount: 3,
      debateRounds: 2,
      providers: ["groq", "openrouter"],
      verification: {
        agents: 3,
        families: 2,
        rounds: 2,
        disagreements_resolved: 4,
        sources_verified: 3,
      },
      disagreements: [
        { id: "d1", agent_id: "a1", issue: "Conflicting premise", resolved: true },
        { id: "d2", agent_id: "a2", issue: "Missing citation", resolved: true },
      ],
    })

    const { result } = renderHook(() => useExecution("local-metrics"))

    await waitFor(() => {
      expect(result.current.status).toBe("completed")
    })
    expect(result.current.summary).toMatchObject({
      agentCount: 3,
      familyCount: 2,
      debateRounds: 2,
      resolvedDisagreementCount: 4,
      verification: { disagreements_resolved: 4, sources_verified: 3 },
    })
    expect(result.current.disagreements).toHaveLength(2)
  })

  it("keeps legacy history metrics unavailable when they were never persisted", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-legacy",
      question: "Q?",
      answer: "A.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 3,
    })

    const { result } = renderHook(() => useExecution("local-legacy"))

    await waitFor(() => {
      expect(result.current.status).toBe("completed")
    })
    expect(result.current.summary?.agentCount).toBeNull()
    expect(result.current.summary?.familyCount).toBeNull()
    expect(result.current.summary?.debateRounds).toBeNull()
    expect(result.current.summary?.resolvedDisagreementCount).toBeNull()
  })
  it.each([
    {
      event_type: "execution.completed" as const,
      expected: "completed",
      data: { answer: "Finished." },
    },
    {
      event_type: "execution.cancelled" as const,
      expected: "cancelled",
      data: {},
    },
    {
      event_type: "execution.failed_partial" as const,
      expected: "failed_partial",
      data: { status: "failed_partial" as const, reason: "Some agents failed." },
    },
    {
      event_type: "execution.failed_partial" as const,
      expected: "failed",
      data: { status: "failed" as const, reason: "Execution failed." },
    },
  ])("sets terminal status from the $event_type payload when envelope state is missing", ({ event_type, expected, data }) => {
    const { result } = renderHook(() => useExecution("exec_terminal"))

    act(() => {
      mockSocket().mockMessage({
        event_type,
        execution_id: "exec_terminal",
        seq: 1,
        state: null,
        timestamp: new Date().toISOString(),
        data,
      })
    })

    expect(result.current.status).toBe(expected)
    if (event_type === "execution.failed_partial") {
      expect(result.current.feed[0]?.message).toBe(
        expected === "failed_partial"
          ? "Execution ended with partial failures."
          : "Execution failed before producing an answer.",
      )
    }
  })

  it("recognizes an active countdown when timer events omit lifecycle state", () => {
    const { result } = renderHook(() => useExecution("exec_timer"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "timer.tick",
        execution_id: "exec_timer",
        seq: 1,
        state: null,
        timestamp: new Date().toISOString(),
        data: { seconds_remaining: 45 },
      })
    })

    expect(result.current.status).toBe("running")
    expect(result.current.timerSeconds).toBe(45)
  })

  it("does not replace a known terminal state with an active timer state", () => {
    const { result } = renderHook(() => useExecution("exec_terminal_timer"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "execution.cancelled",
        execution_id: "exec_terminal_timer",
        seq: 1,
        state: null,
        timestamp: new Date().toISOString(),
        data: {},
      })
      mockSocket().mockMessage({
        event_type: "timer.tick",
        execution_id: "exec_terminal_timer",
        seq: 2,
        state: null,
        timestamp: new Date().toISOString(),
        data: { seconds_remaining: 30 },
      })
    })

    expect(result.current.status).toBe("cancelled")
    expect(result.current.timerSeconds).toBe(30)
  })

  it("normalizes backend wire payloads for team.ready roles, agent.status, disagreements, and confidence", () => {
    const id = "local-wire-roles"
    liveRun.begin(id, "Wire payload question", 5, [])
    liveRun.append(id, { event_type: "run.started" })
    liveRun.append(id, {
      event_type: "team.ready",
      data: {
        roles: [
          {
            agent_id: "solver-1",
            agent_type: "solver",
            model: "gpt-oss-120b",
            provider_name: "groq",
            role_description: "Primary Solver",
            family: "gpt-oss",
          },
          {
            agent_id: "researcher-1",
            agent_type: "researcher",
            model: "gemma-4-26b-a4b-it:free",
            provider_name: "openrouter",
            role_description: "Web Researcher",
            family: "gemma",
          },
        ],
      },
    })
    liveRun.append(id, {
      event_type: "agent.status",
      data: {
        role: "researcher",
        activity: "Searching for evidence...",
        state: "team_ready",
      },
    })
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: {
        description: "Models disagree on latency figures",
        agents: ["solver-1", "critic-1"],
        round: 1,
      },
    })
    liveRun.append(id, {
      event_type: "disagreement.resolved",
      data: {
        description: "Resolved: Models disagree on latency figures",
        agents: ["solver-1", "critic-1"],
        round: 2,
      },
    })
    liveRun.append(id, {
      event_type: "execution.completed",
      data: {
        answer: "Synthesized answer.",
        confidence_label: "high",
        consensus_score: 0.9,
      },
    })
    liveRun.append(id, { event_type: "run.finished", status: "completed" })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.team).toEqual([
      {
        id: "solver-1",
        role: "solver",
        model_family: "gpt-oss",
        state: "idle",
        activity: "Awaiting instructions",
      },
      {
        id: "researcher-1",
        role: "researcher",
        model_family: "gemma",
        state: "working",
        activity: "Searching for evidence...",
      },
    ])
    expect(result.current.disagreements).toEqual([
      {
        id: "disagreement:solver-1, critic-1:Models disagree on latency figures",
        agent_id: "solver-1, critic-1",
        issue: "Models disagree on latency figures",
        resolved: true,
      },
    ])
    expect(result.current.confidence).toBe("High")

    unmount()
    liveRun.clear(id)
  })

  it("matches disagreement.resolved strictly by explicit id when a stable id is present", () => {
    const id = "local-disagreement-id-scope"
    liveRun.begin(id, "ID matching question", 5, [])
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: { id: "d1", agent_id: "a1", issue: "Shared issue text" },
    })
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: { id: "d2", agent_id: "a2", issue: "Shared issue text" },
    })
    liveRun.append(id, {
      event_type: "disagreement.resolved",
      data: { id: "d2", agent_id: "a2", issue: "Shared issue text" },
    })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.disagreements).toEqual([
      { id: "d1", agent_id: "a1", issue: "Shared issue text" },
      { id: "d2", agent_id: "a2", issue: "Shared issue text", resolved: true },
    ])

    unmount()
    liveRun.clear(id)
  })

  it("handles team.ready events missing agents/roles arrays without throwing", () => {
    const id = "local-empty-team-ready"
    liveRun.begin(id, "Empty team payload", 5, [])
    liveRun.append(id, { event_type: "team.ready", data: {} })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.team).toEqual([])
    unmount()
    liveRun.clear(id)
  })

})  it("subscribes to the active web SSE run without opening a second transport", () => {
    const signal = liveRun.begin("local-live-1", "Live question", 5, [])
    liveRun.append("local-live-1", { event_type: "run.started", run_id: "server-run" })
    const { result, unmount } = renderHook(() => useExecution("local-live-1"))

    expect(result.current.question).toBe("Live question")
    expect(result.current.status).toBe("running")
    expect(result.current.feed.some((entry) => entry.message.includes("Investigation started"))).toBe(true)
    expect((globalThis as GlobalWithMockSocket).mockWs).toBeUndefined()

    act(() => {
      liveRun.append("local-live-1", {
        event_type: "team.ready",
        data: { agents: [{ id: "agent-1", role: "Researcher", model_family: "gemini" }] },
      })
    })
    expect(result.current.team).toHaveLength(1)

    act(() => {
      liveRun.cancel("local-live-1")
    })
    expect(signal.aborted).toBe(true)
    expect(result.current.status).toBe("cancelled")
    unmount()
    liveRun.clear("local-live-1")
  })

  it("renders streamed web events into the final execution state", () => {
    const id = "local-live-complete"
    liveRun.begin(id, "Question about evidence", 5, [])
    liveRun.append(id, { event_type: "run.started" })
    liveRun.append(id, { event_type: "plan.ready" })
    liveRun.append(id, {
      event_type: "team.ready",
      data: { agents: [{ id: "a1", role: "Researcher", model_family: "gemini" }] },
    })
    liveRun.append(id, {
      event_type: "source.found",
      data: { url: "https://example.com/source", title: "Primary source" },
    })
    liveRun.append(id, {
      event_type: "source.verified",
      data: { url: "https://example.com/source" },
    })
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: { id: "d1", agent_id: "a1", issue: "Conflicting evidence" },
    })
    liveRun.append(id, {
      event_type: "disagreement.resolved",
      data: { id: "d1", agent_id: "a1", issue: "Conflicting evidence" },
    })
    liveRun.append(id, { event_type: "synthesis.started" })
    liveRun.append(id, {
      event_type: "execution.completed",
      data: {
        answer: "The evidence supports option A.",
        confidence_label: "Moderate",
        consensus_score: 0.82,
        agent_count: 1,
        debate_rounds: 1,
        tokens_used: 900,
        elapsed_seconds: 42,
        sources: [{ url: "https://example.com/source", title: "Primary source" }],
        verification: { agents: 1, families: 1, rounds: 1, disagreements_resolved: 1, sources_verified: 1 },
      },
    })
    liveRun.append(id, { event_type: "run.finished", status: "completed" })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.status).toBe("completed")
    expect(result.current.finalAnswer).toBe("The evidence supports option A.")
    expect(result.current.team).toHaveLength(1)
    expect(result.current.sources).toMatchObject([
      { url: "https://example.com/source", verified: true },
    ])
    expect(result.current.disagreements).toMatchObject([{ id: "d1", resolved: true }])
    expect(result.current.summary).toMatchObject({
      agentCount: 1,
      debateRounds: 1,
      tokens: 900,
      elapsedSeconds: 42,
    })
    unmount()
    liveRun.clear(id)
  })

  it("surfaces a terminal SSE failure in the live execution feed", () => {
    const id = "local-live-failed"
    liveRun.begin(id, "Question that fails", 5, [])
    liveRun.append(id, { event_type: "run.started" })
    liveRun.append(id, {
      event_type: "run.finished",
      status: "failed",
      stage: "synthesis",
      message: "Provider unavailable. Check your key and quota.",
    })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.status).toBe("failed")
    expect(result.current.feed[0]?.message).toContain("Provider unavailable")
    unmount()
    liveRun.clear(id)
  })

  it("converts a persisted active web marker into an interrupted historical run after reload", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-reload",
      question: "Interrupted question",
      answer: "",
      status: "running",
      created_at: new Date().toISOString(),
      minutes: 5,
    })

    const { result } = renderHook(() => useExecution("local-reload"))
    await waitFor(() => expect(result.current.status).toBe("interrupted"))
    expect(result.current.feed[0]?.message).toContain("cannot resume")
    expect(storage.saveHistory).toHaveBeenCalledWith(expect.objectContaining({
      id: "local-reload",
      status: "interrupted",
    }))
  })

  it("loads local stateless runs from device storage without a socket", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-1",
      question: "What is stored?",
      answer: "Stored answer",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 3,
      consensus: 0.9,
    })

    const { result } = renderHook(() => useExecution("local-1"))

    await waitFor(() => {
      expect(result.current.question).toBe("What is stored?")
    })
    expect(result.current.finalAnswer).toBe("Stored answer")
    // Older local history records without a confidence field stay unknown;
    // they must not be promoted to a high-confidence result by the UI.
    expect(result.current.confidence).toBeNull()
    // No websocket for local runs.
    expect((globalThis as GlobalWithMockSocket).mockWs).toBeUndefined()
  })

  it("maps backend wire names on execution.completed (answer/confidence_label)", () => {
    const { result } = renderHook(() => useExecution("exec_123"))
    const mockWs = mockSocket()

    act(() => {
      mockWs.mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_123",
        seq: 1,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: {
          answer: "The team concludes 42.",
          confidence_label: "Moderate",
          consensus_score: 0.64,
          agent_count: 3,
          providers_used: ["groq", "openrouter"],
          debate_rounds: 1,
          tokens_used: 7000,
          elapsed_seconds: 35.7,
          verification: {
            agents: 3,
            families: 2,
            rounds: 1,
            disagreements_resolved: 3,
            sources_verified: 2,
          },
        },
      })
    })

    // Chip label comes from the capped server label, matching the
    // "Confidence:" line the composer writes into the answer.
    expect(result.current.finalAnswer).toBe("The team concludes 42.")
    expect(result.current.confidence).toBe("Moderate")
    expect(result.current.consensusScore).toBe(0.64)
    expect(result.current.summary).toMatchObject({
      agentCount: 3,
      providers: ["groq", "openrouter"],
      debateRounds: 1,
      tokens: 7000,
      elapsedSeconds: 35.7,
      familyCount: 2,
      resolvedDisagreementCount: 3,
      verification: {
        agents: 3,
        families: 2,
        rounds: 1,
        disagreements_resolved: 3,
        sources_verified: 2,
      },
    })
  })

  it("preserves a previously received consensus score when completion omits it", () => {
    const { result } = renderHook(() => useExecution("exec_consensus_fallback"))
    const socket = mockSocket()

    act(() => {
      socket.mockMessage({
        event_type: "consensus.updated",
        execution_id: "exec_consensus_fallback",
        seq: 1,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { score: 0.91, threshold: 0.8, agreed: true },
      })
      socket.mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_consensus_fallback",
        seq: 2,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: { answer: "The team completed without a final score field." },
      })
    })

    expect(result.current.consensusScore).toBe(0.91)
  })

  it("shows only final cited sources after completion, not every retrieved hit", () => {
    const { result } = renderHook(() => useExecution("exec_citations"))
    const mockWs = mockSocket()

    act(() => {
      mockWs.mockMessage({
        event_type: "source.found",
        execution_id: "exec_citations",
        seq: 1,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { title: "Cited source", url: "https://cited.test/article" },
      })
      mockWs.mockMessage({
        event_type: "source.found",
        execution_id: "exec_citations",
        seq: 2,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { title: "Retrieved but unused", url: "https://unused.test/article" },
      })
      // The backend verification event identifies the source by URL, not ID.
      mockWs.mockMessage({
        event_type: "source.verified",
        execution_id: "exec_citations",
        seq: 3,
        state: "running",
        timestamp: new Date().toISOString(),
        data: { title: "Cited source", url: "https://cited.test/article" },
      })
    })

    expect(result.current.sources).toHaveLength(2)
    expect(result.current.sources[0].verified).toBe(true)
    expect(result.current.sources[1].verified).toBeUndefined()

    act(() => {
      mockWs.mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_citations",
        seq: 4,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: {
          answer: "A grounded answer [1].",
          confidence_label: "Moderate",
          sources: [
            {
              title: "Cited source",
              url: "https://cited.test/article",
              snippet: "The source excerpt.",
            },
          ],
        },
      })
    })

    expect(result.current.sources).toEqual([
      {
        id: "search-1",
        title: "Cited source",
        url: "https://cited.test/article",
        snippet: "The source excerpt.",
        verified: true,
      },
    ])
    expect(result.current.sources.some((source) => source.title === "Retrieved but unused")).toBe(false)
  })

  it("hydrates confidence and summary from device history", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-2",
      question: "Q?",
      answer: "A.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
      consensus: 0.64,
      confidence: "Moderate",
      agentCount: 3,
      providers: ["groq"],
      debateRounds: 1,
      tokens: 7000,
      elapsedSeconds: 35.7,
      sources: [{
        id: "source-1",
        url: "https://example.com/article",
        title: "Stored citation",
        verified: true,
      }],
    })

    const { result } = renderHook(() => useExecution("local-2"))

    await waitFor(() => {
      expect(result.current.confidence).toBe("Moderate")
    })
    expect(result.current.summary).toMatchObject({ agentCount: 3, tokens: 7000 })
    expect(result.current.sources).toMatchObject([{
      url: "https://example.com/article",
      title: "Stored citation",
      verified: true,
    }])
  })

  it("preserves completed verification metrics when reopening local history", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-metrics",
      question: "Q?",
      answer: "A.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
      agentCount: 3,
      debateRounds: 2,
      providers: ["groq", "openrouter"],
      verification: {
        agents: 3,
        families: 2,
        rounds: 2,
        disagreements_resolved: 4,
        sources_verified: 3,
      },
      disagreements: [
        { id: "d1", agent_id: "a1", issue: "Conflicting premise", resolved: true },
        { id: "d2", agent_id: "a2", issue: "Missing citation", resolved: true },
      ],
    })

    const { result } = renderHook(() => useExecution("local-metrics"))

    await waitFor(() => {
      expect(result.current.status).toBe("completed")
    })
    expect(result.current.summary).toMatchObject({
      agentCount: 3,
      familyCount: 2,
      debateRounds: 2,
      resolvedDisagreementCount: 4,
      verification: { disagreements_resolved: 4, sources_verified: 3 },
    })
    expect(result.current.disagreements).toHaveLength(2)
  })

  it("keeps legacy history metrics unavailable when they were never persisted", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-legacy",
      question: "Q?",
      answer: "A.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 3,
    })

    const { result } = renderHook(() => useExecution("local-legacy"))

    await waitFor(() => {
      expect(result.current.status).toBe("completed")
    })
    expect(result.current.summary?.agentCount).toBeNull()
    expect(result.current.summary?.familyCount).toBeNull()
    expect(result.current.summary?.debateRounds).toBeNull()
    expect(result.current.summary?.resolvedDisagreementCount).toBeNull()
  })
  it.each([
    {
      event_type: "execution.completed" as const,
      expected: "completed",
      data: { answer: "Finished." },
    },
    {
      event_type: "execution.cancelled" as const,
      expected: "cancelled",
      data: {},
    },
    {
      event_type: "execution.failed_partial" as const,
      expected: "failed_partial",
      data: { status: "failed_partial" as const, reason: "Some agents failed." },
    },
    {
      event_type: "execution.failed_partial" as const,
      expected: "failed",
      data: { status: "failed" as const, reason: "Execution failed." },
    },
  ])("sets terminal status from the $event_type payload when envelope state is missing", ({ event_type, expected, data }) => {
    const { result } = renderHook(() => useExecution("exec_terminal"))

    act(() => {
      mockSocket().mockMessage({
        event_type,
        execution_id: "exec_terminal",
        seq: 1,
        state: null,
        timestamp: new Date().toISOString(),
        data,
      })
    })

    expect(result.current.status).toBe(expected)
    if (event_type === "execution.failed_partial") {
      expect(result.current.feed[0]?.message).toBe(
        expected === "failed_partial"
          ? "Execution ended with partial failures."
          : "Execution failed before producing an answer.",
      )
    }
  })

  it("recognizes an active countdown when timer events omit lifecycle state", () => {
    const { result } = renderHook(() => useExecution("exec_timer"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "timer.tick",
        execution_id: "exec_timer",
        seq: 1,
        state: null,
        timestamp: new Date().toISOString(),
        data: { seconds_remaining: 45 },
      })
    })

    expect(result.current.status).toBe("running")
    expect(result.current.timerSeconds).toBe(45)
  })

  it("does not replace a known terminal state with an active timer state", () => {
    const { result } = renderHook(() => useExecution("exec_terminal_timer"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "execution.cancelled",
        execution_id: "exec_terminal_timer",
        seq: 1,
        state: null,
        timestamp: new Date().toISOString(),
        data: {},
      })
      mockSocket().mockMessage({
        event_type: "timer.tick",
        execution_id: "exec_terminal_timer",
        seq: 2,
        state: null,
        timestamp: new Date().toISOString(),
        data: { seconds_remaining: 30 },
      })
    })

    expect(result.current.status).toBe("cancelled")
    expect(result.current.timerSeconds).toBe(30)
  })

  it("normalizes backend wire payloads for team.ready roles, agent.status, disagreements, and confidence", () => {
    const id = "local-wire-roles"
    liveRun.begin(id, "Wire payload question", 5, [])
    liveRun.append(id, { event_type: "run.started" })
    liveRun.append(id, {
      event_type: "team.ready",
      data: {
        roles: [
          {
            agent_id: "solver-1",
            agent_type: "solver",
            model: "gpt-oss-120b",
            provider_name: "groq",
            role_description: "Primary Solver",
            family: "gpt-oss",
          },
          {
            agent_id: "researcher-1",
            agent_type: "researcher",
            model: "gemma-4-26b-a4b-it:free",
            provider_name: "openrouter",
            role_description: "Web Researcher",
            family: "gemma",
          },
        ],
      },
    })
    liveRun.append(id, {
      event_type: "agent.status",
      data: {
        role: "researcher",
        activity: "Searching for evidence...",
        state: "team_ready",
      },
    })
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: {
        description: "Models disagree on latency figures",
        agents: ["solver-1", "critic-1"],
        round: 1,
      },
    })
    liveRun.append(id, {
      event_type: "disagreement.resolved",
      data: {
        description: "Resolved: Models disagree on latency figures",
        agents: ["solver-1", "critic-1"],
        round: 2,
      },
    })
    liveRun.append(id, {
      event_type: "execution.completed",
      data: {
        answer: "Synthesized answer.",
        confidence_label: "high",
        consensus_score: 0.9,
      },
    })
    liveRun.append(id, { event_type: "run.finished", status: "completed" })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.team).toEqual([
      {
        id: "solver-1",
        role: "solver",
        model_family: "gpt-oss",
        state: "idle",
        activity: "Awaiting instructions",
      },
      {
        id: "researcher-1",
        role: "researcher",
        model_family: "gemma",
        state: "working",
        activity: "Searching for evidence...",
      },
    ])
    expect(result.current.disagreements).toEqual([
      {
        id: "disagreement:solver-1, critic-1:Models disagree on latency figures",
        agent_id: "solver-1, critic-1",
        issue: "Models disagree on latency figures",
        resolved: true,
      },
    ])
    expect(result.current.confidence).toBe("High")

    unmount()
    liveRun.clear(id)
  })

  it("matches disagreement.resolved strictly by explicit id when a stable id is present", () => {
    const id = "local-disagreement-id-scope"
    liveRun.begin(id, "ID matching question", 5, [])
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: { id: "d1", agent_id: "a1", issue: "Shared issue text" },
    })
    liveRun.append(id, {
      event_type: "disagreement.opened",
      data: { id: "d2", agent_id: "a2", issue: "Shared issue text" },
    })
    liveRun.append(id, {
      event_type: "disagreement.resolved",
      data: { id: "d2", agent_id: "a2", issue: "Shared issue text" },
    })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.disagreements).toEqual([
      { id: "d1", agent_id: "a1", issue: "Shared issue text" },
      { id: "d2", agent_id: "a2", issue: "Shared issue text", resolved: true },
    ])

    unmount()
    liveRun.clear(id)
  })

  it("handles team.ready events missing agents/roles arrays without throwing", () => {
    const id = "local-empty-team-ready"
    liveRun.begin(id, "Empty team payload", 5, [])
    liveRun.append(id, { event_type: "team.ready", data: {} })

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.team).toEqual([])
    unmount()
    liveRun.clear(id)
  })

})
