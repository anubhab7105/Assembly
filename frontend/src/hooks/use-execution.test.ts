import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"
import { useExecution, buildLiveRunExecutionState, executionStateFromHistory } from "./use-execution"
import { env } from "@/lib/env"
import { liveRun } from "@/lib/live-run"
import {
  normalizeClaimAssessments,
  summarizeEvidenceState,
  type ActivityFeedEntry,
  type ProgressEvent,
} from "@/lib/events"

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
  env: { apiUrl: "http://localhost:8000", NEXT_PUBLIC_APP_MODE: "dev" },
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

  it("does not reconnect after the hook unmounts", () => {
    const { unmount } = renderHook(() => useExecution("exec_unmount"))
    const firstSocket = mockSocket()
    const close = vi.spyOn(firstSocket, "close")

    unmount()
    firstSocket.onclose?.()
    act(() => {
      vi.advanceTimersByTime(2000 * 6)
    })

    expect(close).toHaveBeenCalledOnce()
    expect((globalThis as GlobalWithMockSocket).mockWs).toBe(firstSocket)
  })

  it("cancels a pending reconnect when the execution ID changes", () => {
    const { rerender } = renderHook(
      ({ id }: { id: string }) => useExecution(id),
      { initialProps: { id: "exec_old" } },
    )
    const oldSocket = mockSocket()

    act(() => oldSocket.onclose?.())
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    rerender({ id: "exec_new" })
    const newSocket = mockSocket()
    expect(newSocket.url).toContain("/exec_new")

    act(() => {
      vi.advanceTimersByTime(2000 * 6)
    })
    expect((globalThis as GlobalWithMockSocket).mockWs).toBe(newSocket)
  })

  it("ignores messages and close callbacks from a stale socket", () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useExecution(id),
      { initialProps: { id: "exec_first" } },
    )
    const firstSocket = mockSocket()

    rerender({ id: "exec_second" })
    const secondSocket = mockSocket()
    act(() => {
      firstSocket.mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_first",
        seq: 1,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: { answer: "Stale answer" },
      })
      firstSocket.onclose?.()
    })

    expect(result.current.finalAnswer).toBeNull()
    expect(result.current.connectionState).toBe("connected")
    expect(secondSocket.url).toContain("/exec_second")
  })

  it("retries unexpected disconnects, marks disconnected after the maximum, and supports Retry", () => {
    const { result } = renderHook(() => useExecution("exec_retries"))
    let socket = mockSocket()

    for (let attempt = 1; attempt <= 5; attempt++) {
      act(() => socket.onclose?.())
      act(() => {
        vi.advanceTimersByTime(2000 * attempt)
      })
      socket = mockSocket()
    }

    act(() => socket.onclose?.())
    expect(result.current.connectionState).toBe("disconnected")

    // Clicking Retry resets the reconnect budget and opens a fresh WebSocket.
    act(() => {
      result.current.retryConnection()
    })
    const retried = mockSocket()
    expect(retried).not.toBe(socket)
    act(() => retried.onopen?.())
    expect(result.current.connectionState).toBe("connected")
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
      { url: "https://example.com/source" },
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
      feed: [{ id: "old", timestamp: "2026-01-01T00:00:00Z", message: "Working", type: "info" }],
      question: "Interrupted question",
      answer: "",
      status: "running",
      created_at: new Date().toISOString(),
      minutes: 5,
    })

    const { result } = renderHook(() => useExecution("local-reload"))
    await waitFor(() => expect(result.current.status).toBe("interrupted"))
    expect(result.current.feed).toEqual([expect.objectContaining({
      id: "reload-unavailable",
      type: "warning",
      message: "This web run was interrupted by a page reload. Stateless streams cannot resume.",
    })])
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
    })
    const feedBeforeLegacyEvent = result.current.feed
    act(() => {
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
    expect(result.current.sources[0].verified).toBeUndefined()
    expect(result.current.sources[1].verified).toBeUndefined()
    expect(result.current.feed).toEqual(feedBeforeLegacyEvent)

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
      },
    ])
    expect(result.current.retrievedSources?.every((source) => !source.verified)).toBe(true)
    expect(result.current.sources.some((source) => source.title === "Retrieved but unused")).toBe(false)
  })

  describe("legacy activity feed hydration", () => {
    const record = {
      id: "local-legacy-feed",
      question: "Q?",
      answer: "A [1].",
      status: "completed",
      created_at: "2026-01-01T00:00:00Z",
      minutes: 5,
    }
    function entry(id: number, message: string, type: ActivityFeedEntry["type"]): ActivityFeedEntry {
      return { id: String(id), timestamp: `2026-01-01T00:00:0${id}Z`, message, type }
    }
    const url = "https://example.test/article"
    const legacy = entry(2, `Verified source: ${url}`, "success")
    const completed = entry(6, "Execution completed", "success")

    it("restores a cited answer and only the unrelated activity from device history", async () => {
      vi.useRealTimers()
      const { storage } = await import("@/lib/storage")
      const started = entry(0, "Investigation started", "info")
      const searching = entry(1, `Searching: ${url}`, "info")
      const resolved = entry(4, "A disagreement was resolved", "success")
      const synthesis = entry(5, "Synthesis started", "info")
      const feed = [
        started, searching, legacy, entry(3, "Verified source: https://example.test/another", "success"),
        resolved, synthesis, completed,
      ]
      const original = structuredClone(feed)
      const source = { id: "source-1", url, title: "Article", snippet: "Evidence" }
      vi.mocked(storage.getHistory).mockResolvedValue({
        ...record, feed, sources: [{ ...source, verified: true }],
      })

      const { result } = renderHook(() => useExecution(record.id))
      await waitFor(() => expect(result.current.status).toBe("completed"))
      expect(result.current.feed).toEqual([started, searching, resolved, synthesis, completed])
      expect(result.current.finalAnswer).toBe("A [1].")
      expect(result.current.sources).toEqual([source])
      expect(result.current.retrievedSources).toEqual([source])
      expect(feed).toEqual(original)
      expect(storage.saveHistory).not.toHaveBeenCalled()
    })

    it.each([{ feed: undefined }, { feed: [] }])("filters the fallback when the saved feed is $feed", ({ feed }) => {
      const keep = [
        entry(0, legacy.message, "warning"),
        entry(1, legacy.message, "error"),
        entry(3, legacy.message, "info"),
        entry(4, "Log: Verified source: example", "success"),
        entry(5, "Verified source:missing space", "success"),
        completed,
      ]
      const fallback = [legacy, ...keep]
      const original = structuredClone(fallback)
      expect(executionStateFromHistory({ ...record, feed }, fallback).feed).toEqual(keep)
      expect(fallback).toEqual(original)
    })

    it("keeps an empty result when every saved entry was a verification message", () => {
      expect(executionStateFromHistory({ ...record, feed: [legacy] }, [completed]).feed).toEqual([])
    })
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
    expect(result.current.sources[0].verified).toBeUndefined()
    expect(result.current.summary).toMatchObject({ agentCount: 3, tokens: 7000 })
    expect(result.current.sources).toMatchObject([{
      url: "https://example.com/article",
      title: "Stored citation",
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
    expect(result.current.degradedMode).toBe(false)
    expect(result.current.missingRoles).toEqual([])
    expect(result.current.warnings).toEqual([])
  })

  it("shows which outdated quota limits a run uses, live and from history", async () => {
    vi.useRealTimers()
    const staleQuota = [{ provider_id: "groq", quota_last_verified: "2026-12-06" }]
    liveRun.begin("local-stale-live", "Q?", 3, [])
    liveRun.append("local-stale-live", { event_type: "run.started", run_id: "r", stale_quota: [...staleQuota, { provider_id: "x" }] })
    const live = renderHook(() => useExecution("local-stale-live"))
    expect(live.result.current.staleQuota).toEqual(staleQuota)
    live.unmount()
    liveRun.clear("local-stale-live")

    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-stale-history", question: "Q?", answer: "A.", status: "completed", created_at: new Date().toISOString(), minutes: 3, staleQuota,
    })
    const saved = renderHook(() => useExecution("local-stale-history"))
    await waitFor(() => expect(saved.result.current.staleQuota).toEqual(staleQuota))
  })

  it("restores degraded metadata, missingRoles, and warnings from history", async () => {
    vi.useRealTimers()
    const { storage } = await import("@/lib/storage")
    vi.mocked(storage.getHistory).mockResolvedValue({
      id: "local-degraded-history",
      question: "Q?",
      answer: "Best-effort answer.",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 3,
      degraded: true,
      missingRoles: ["critic"],
      warnings: ["Unavailable planned roles: critic."],
    })

    const { result } = renderHook(() => useExecution("local-degraded-history"))

    await waitFor(() => {
      expect(result.current.status).toBe("completed")
    })
    expect(result.current.degradedMode).toBe(true)
    expect(result.current.missingRoles).toEqual(["critic"])
    expect(result.current.warnings).toEqual(["Unavailable planned roles: critic."])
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
          ? "Execution ended with partial failures — Some agents failed."
          : "Execution failed before producing an answer.",
      )
    }
  })

  it("surfaces missing_roles in execution.failed_partial feed entry", () => {
    const { result } = renderHook(() => useExecution("exec_failed_roles"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "execution.failed_partial",
        execution_id: "exec_failed_roles",
        seq: 1,
        timestamp: new Date().toISOString(),
        state: "failed_partial",
        data: {
          status: "failed_partial",
          missing_roles: ["solver", "critic"],
          reason: "No valid solver contribution",
        },
      })
    })

    expect(result.current.status).toBe("failed_partial")
    expect(result.current.missingRoles).toEqual(["solver", "critic"])
    expect(result.current.feed[0]?.message).toBe(
      "Execution ended with partial failures (unavailable role(s): solver, critic) — No valid solver contribution.",
    )
  })

  it("appends execution.completed warnings to the process trace feed", () => {
    const { result } = renderHook(() => useExecution("exec_completed_warnings"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_completed_warnings",
        seq: 1,
        timestamp: new Date().toISOString(),
        state: "completed",
        data: {
          answer: "4",
          degraded: false,
          warnings: ["Solver-family reuse: reduced model independence."],
        },
      })
    })

    expect(result.current.warnings).toEqual([
      "Solver-family reuse: reduced model independence.",
    ])
    expect(result.current.feed.some((entry) =>
      entry.message === "Solver-family reuse: reduced model independence." && entry.type === "warning"
    )).toBe(true)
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

  it("retains retrievedSources per run without bleeding across execution IDs", () => {
    const firstId = "local-run-alpha"
    const secondId = "local-run-beta"

    liveRun.begin(firstId, "Question A", 5, [])
    liveRun.append(firstId, {
      event_type: "source.found",
      data: { url: "https://arxiv.org/abs/2601.00001", title: "Alpha retrieved paper" },
    })
    liveRun.append(firstId, {
      event_type: "execution.completed",
      data: { answer: "Alpha answer", sources: [], agent_count: 2 },
    })

    liveRun.begin(secondId, "Question B", 3, [])
    liveRun.append(secondId, {
      event_type: "execution.completed",
      data: { answer: "Beta answer", sources: [], agent_count: 2 },
    })

    const { result, rerender, unmount } = renderHook(
      ({ id }: { id: string | null }) => useExecution(id),
      { initialProps: { id: firstId as string | null } },
    )

    expect(result.current.sources).toEqual([])
    expect(result.current.retrievedSources).toMatchObject([
      { url: "https://arxiv.org/abs/2601.00001", title: "Alpha retrieved paper" },
    ])

    rerender({ id: secondId })
    expect(result.current.question).toBe("Question B")
    expect(result.current.retrievedSources).toEqual([])

    rerender({ id: null })
    expect(result.current.status).toBe("idle")
    expect(result.current.retrievedSources).toEqual([])

    unmount()
    liveRun.clear(firstId)
    liveRun.clear(secondId)
  })

  it("uses the frozen elapsedSeconds when replaying a cancelled local run later", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"))
    const id = "local-frozen-cancel"
    liveRun.begin(id, "Cancel test", 5, [])
    vi.advanceTimersByTime(12_000)
    liveRun.cancel(id)
    vi.advanceTimersByTime(28_000)

    const snap = liveRun.get(id)!
    const built = buildLiveRunExecutionState(snap)
    expect(built.status).toBe("cancelled")
    expect(built.summary?.elapsedSeconds).toBe(12)

    const { result, unmount } = renderHook(() => useExecution(id))
    expect(result.current.status).toBe("cancelled")
    expect(result.current.summary?.elapsedSeconds).toBe(12)

    unmount()
    liveRun.clear(id)
    vi.useRealTimers()
  })

  it("refuses to open a WebSocket when env.apiUrl is not in the trusted allowlist", () => {
    const wsSpy = vi.fn()
    globalThis.WebSocket = wsSpy as unknown as typeof WebSocket
    const previousApiUrl = env.apiUrl
    ;(env as { apiUrl: string }).apiUrl = "https://attacker.example"

    try {
      const { result, unmount } = renderHook(() => useExecution("exec_blocked"))
      expect(wsSpy).not.toHaveBeenCalled()
      expect(result.current.connectionState).toBe("blocked")
      unmount()
    } finally {
      ;(env as { apiUrl: string }).apiUrl = previousApiUrl
    }
  })

  it("authenticates desktop WebSocket with a single-use execution-scoped ticket and no URL token", async () => {
    vi.useRealTimers()
    const sendSpy = vi.spyOn(MockWebSocket.prototype, "send")
    const previousMode = env.NEXT_PUBLIC_APP_MODE
    ;(env as { NEXT_PUBLIC_APP_MODE: string }).NEXT_PUBLIC_APP_MODE = "desktop"

    const singleUseWsTicket = "ws-single-use-ticket-000000000000"
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mint_desktop_ws_ticket") {
        expect(args).toEqual({ executionId: "exec_desktop_1" })
        return {
          ticket: singleUseWsTicket,
          expires_in: 30,
          scope: "execution_ws",
          api_url: "http://127.0.0.1:47777",
        }
      }
      throw new Error(`Unexpected IPC command: ${cmd}`)
    })
    ;(window as unknown as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__ = {
      core: { invoke: invokeMock },
    }

    try {
      const { unmount } = renderHook(() => useExecution("exec_desktop_1"))
      await waitFor(() => {
        expect((globalThis as GlobalWithMockSocket).mockWs).toBeDefined()
      })
      const ws = mockSocket()
      expect(ws.url).toBe("ws://127.0.0.1:47777/api/executions/ws/exec_desktop_1")
      expect(ws.url).not.toContain("token=")
      expect(ws.url).not.toContain(singleUseWsTicket)

      act(() => {
        ws.onopen?.()
      })

      await waitFor(() => {
        expect(sendSpy).toHaveBeenCalledWith(
          JSON.stringify({ type: "auth", token: singleUseWsTicket }),
        )
        expect(sendSpy).toHaveBeenCalledWith("ping")
      })
      expect("ASSEMBLY_TOKEN" in window).toBe(false)
      unmount()
    } finally {
      ;(env as { NEXT_PUBLIC_APP_MODE: string }).NEXT_PUBLIC_APP_MODE = previousMode
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__
    }
  })

  it("counts failed desktop WS auth attempts against the reconnect limit and transitions to disconnected", async () => {
    vi.useFakeTimers()
    const previousMode = env.NEXT_PUBLIC_APP_MODE
    ;(env as { NEXT_PUBLIC_APP_MODE: string }).NEXT_PUBLIC_APP_MODE = "desktop"

    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "mint_desktop_ws_ticket") {
        return {
          ticket: "ws-rejected-ticket-00000000",
          expires_in: 30,
          scope: "execution_ws",
          api_url: "http://127.0.0.1:47778",
        }
      }
      throw new Error(`Unexpected IPC command: ${cmd}`)
    })
    ;(window as unknown as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__ = {
      core: { invoke: invokeMock },
    }

    try {
      const { result, unmount } = renderHook(() => useExecution("exec_desktop_fail"))

      // Flush initial + 5 reconnect attempts where the server rejects auth by closing the socket.
      for (let attempt = 0; attempt < 6; attempt++) {
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        const ws = mockSocket()
        act(() => {
          ws.onopen?.()
          ws.onclose?.()
        })
        await act(async () => {
          vi.advanceTimersByTime(15_000)
          await Promise.resolve()
        })
      }

      expect(result.current.connectionState).toBe("disconnected")
      unmount()
    } finally {
      ;(env as { NEXT_PUBLIC_APP_MODE: string }).NEXT_PUBLIC_APP_MODE = previousMode
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__
      vi.useRealTimers()
    }
  })

  it("retries desktop ticket/destination pair failures and refreshes the destination on Retry", async () => {
    vi.useFakeTimers()
    const previousMode = env.NEXT_PUBLIC_APP_MODE
    ;(env as { NEXT_PUBLIC_APP_MODE: string }).NEXT_PUBLIC_APP_MODE = "desktop"

    let backendReady = false
    let port = 47779
    let ticketNum = 1
    const sendSpy = vi.spyOn(MockWebSocket.prototype, "send")
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "mint_desktop_ws_ticket") {
        if (!backendReady) {
          throw new Error("Desktop backend is starting")
        }
        return {
          ticket: `ws-recovery-ticket-${ticketNum}`,
          expires_in: 30,
          scope: "execution_ws",
          api_url: `http://127.0.0.1:${port}`,
        }
      }
      throw new Error(`Unexpected IPC command: ${cmd}`)
    })
    ;(window as unknown as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__ = {
      core: { invoke: invokeMock },
    }

    try {
      const { result, unmount } = renderHook(() => useExecution("exec_desktop_lookup_fail"))

      // Exhaust initial + 5 bounded reconnect attempts while acquireExecutionWsTicket() rejects.
      for (let attempt = 0; attempt < 6; attempt++) {
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        await act(async () => {
          vi.advanceTimersByTime(15_000)
          await Promise.resolve()
        })
      }

      expect(result.current.connectionState).toBe("disconnected")
      expect(invokeMock).toHaveBeenCalledTimes(6)

      // Once backend recovers on port 47779, Retry opens socket to 47779 with ticket 1.
      backendReady = true
      act(() => {
        result.current.retryConnection()
      })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      const ws1 = mockSocket()
      expect(ws1.url).toBe("ws://127.0.0.1:47779/api/executions/ws/exec_desktop_lookup_fail")
      act(() => {
        ws1.onopen?.()
        ws1.onmessage?.({ data: "pong" } as MessageEvent)
      })
      expect(result.current.connectionState).toBe("connected")
      expect(sendSpy).toHaveBeenCalledWith(JSON.stringify({ type: "auth", token: "ws-recovery-ticket-1" }))

      // Simulate a sidecar replacement moving to a new port (48880) and closing the old socket.
      port = 48880
      ticketNum = 2
      act(() => {
        ws1.onclose?.()
      })
      await act(async () => {
        vi.advanceTimersByTime(2_000)
        await Promise.resolve()
        await Promise.resolve()
      })
      const ws2 = mockSocket()
      expect(ws2.url).toBe("ws://127.0.0.1:48880/api/executions/ws/exec_desktop_lookup_fail")
      act(() => {
        ws2.onopen?.()
        ws2.onmessage?.({ data: "pong" } as MessageEvent)
      })
      expect(sendSpy).toHaveBeenCalledWith(JSON.stringify({ type: "auth", token: "ws-recovery-ticket-2" }))
      unmount()
    } finally {
      ;(env as { NEXT_PUBLIC_APP_MODE: string }).NEXT_PUBLIC_APP_MODE = previousMode
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__
      vi.useRealTimers()
    }
  })

  it("marks degradedMode and missingRoles on degraded execution.completed", () => {
    const { result } = renderHook(() => useExecution("exec_degraded"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_degraded",
        seq: 1,
        state: null,
        timestamp: new Date().toISOString(),
        data: {
          status: "completed",
          answer: "Best-effort answer",
          confidence_label: "Moderate",
          degraded: true,
          missing_roles: ["critic"],
          warnings: ["Degraded execution: unavailable role(s): critic."],
        },
      })
    })

    expect(result.current.status).toBe("completed")
    expect(result.current.degradedMode).toBe(true)
    expect(result.current.missingRoles).toEqual(["critic"])
    expect(result.current.warnings).toEqual(["Degraded execution: unavailable role(s): critic."])
    expect(result.current.confidence).toBe("Moderate")
    expect(result.current.feed[0]?.type).toBe("warning")
  })

  it("propagates claim_assessments and verification counts from execution.completed and history", () => {
    const { result } = renderHook(() => useExecution("exec_verified"))

    act(() => {
      mockSocket().mockMessage({
        event_type: "execution.completed",
        execution_id: "exec_verified",
        seq: 1,
        state: "completed",
        timestamp: new Date().toISOString(),
        data: {
          status: "completed",
          answer: "Claim A [1] and Claim B [2].",
          sources: [
            { title: "Doc 1", url: "https://alpha.example/doc1" },
            { title: "Doc 2", url: "https://beta.example/doc2" },
          ],
          confidence_label: "High",
          verification: {
            agents: 3,
            families: 3,
            rounds: 2,
            disagreements_resolved: 1,
            sources_verified: 1,
            sources_cited: 2,
            sources_contradicted: 1,
            claims_supported: 1,
            claims_contradicted: 1,
            claims_insufficient: 0,
            claims_not_assessed: 0,
            claims_corroborated: 0,
          },
          claim_assessments: [
            {
              claim_id: "claim-1",
              claim: "Claim A",
              source_id: "pool-1",
              citation_number: 1,
              status: "supported",
              reason: "Doc 1 confirms Claim A.",
              corroborated: false,
            },
            {
              claim_id: "claim-2",
              claim: "Claim B",
              source_id: "pool-2",
              citation_number: 2,
              status: "contradicted",
              reason: "Doc 2 contradicts Claim B.",
              corroborated: false,
            },
          ],
        },
      })
    })

    expect(result.current.claimAssessments).toHaveLength(2)
    expect(result.current.claimAssessments?.[1]?.status).toBe("contradicted")
    expect(result.current.summary?.verification?.sources_cited).toBe(2)
    expect(result.current.summary?.verification?.claims_contradicted).toBe(1)

    const summary = summarizeEvidenceState(
      result.current.summary?.verification,
      result.current.claimAssessments,
      result.current.sources.length,
    )
    expect(summary.tone).toBe("contradicted")
    expect(summary.shortLabel).toBe("Contradicted (1)")

    const restored = executionStateFromHistory({
      id: "hist_verified",
      question: "Q",
      answer: "Claim A [1]",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
      sources: [{ title: "Doc 1", url: "https://alpha.example/doc1" }],
      verification: {
        sources_cited: 1,
        sources_verified: 1,
        claims_supported: 1,
        claims_corroborated: 0,
      },
      claimAssessments: [
        {
          claim_id: "claim-1",
          claim: "Claim A",
          source_id: "pool-1",
          citation_number: 1,
          status: "supported",
          reason: "Confirmed.",
          corroborated: false,
        },
      ],
    })
    expect(restored.claimAssessments).toHaveLength(1)
    const singleSourceSummary = summarizeEvidenceState(
      restored.summary?.verification,
      restored.claimAssessments,
      restored.sources.length,
    )
    expect(singleSourceSummary.tone).toBe("supported")
    expect(singleSourceSummary.shortLabel).toBe("1/1 cited supported")
    expect(singleSourceSummary.detail).toContain("single source")
    expect(singleSourceSummary.detail).not.toContain("100%")

    // Legacy history without Phase 3 fields resolves cleanly to Not assessed,
    // even when a pre-Phase-1 record had a non-zero sources_verified count.
    const legacy = executionStateFromHistory({
      id: "hist_legacy",
      question: "Legacy Q",
      answer: "Answer [1]",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
      sources: [{ title: "Old Doc", url: "https://old.example/doc" }],
      verification: { agents: 3, sources_verified: 1 },
    })
    expect(legacy.claimAssessments).toEqual([])
    const legacySummary = summarizeEvidenceState(
      legacy.summary?.verification,
      legacy.claimAssessments,
      legacy.sources.length,
    )
    expect(legacySummary.tone).toBe("not_assessed")
    expect(legacySummary.shortLabel).toBe("Not assessed")
  })

  it("retains evaluated outcomes ahead of unassessed rows when bounding claim assessments", () => {
    const raw = [
      {
        claim_id: "claim-1",
        claim: "Supported claim",
        source_id: "pool-1",
        citation_number: 1,
        status: "supported",
        reason: "Confirmed.",
      },
      ...Array.from({ length: 10 }, (_, idx) => ({
        claim_id: `claim-unassessed-${idx + 1}`,
        claim: `Unassessed ${idx + 1}`,
        source_id: "pool-1",
        citation_number: 1,
        status: "not_assessed",
        reason: "Not assessed.",
      })),
      {
        claim_id: "claim-99",
        claim: "Contradicted claim",
        source_id: "pool-1",
        citation_number: 1,
        status: "contradicted",
        reason: "Directly contradicts.",
      },
    ]

    const bounded = normalizeClaimAssessments(raw, 5)
    expect(bounded).toHaveLength(5)
    expect(bounded?.some((item) => item.claim_id === "claim-1" && item.status === "supported")).toBe(true)
    expect(bounded?.some((item) => item.claim_id === "claim-99" && item.status === "contradicted")).toBe(true)
  })

  it("truncates assessment claim and reason by Unicode code point without splitting surrogate pairs", () => {
    const exactClaim = `${"x".repeat(499)}😀`
    const overClaim = `${"x".repeat(500)}😀`
    const exactReason = `${"r".repeat(199)}😀`
    const overReason = `${"r".repeat(200)}😀`

    const normalized = normalizeClaimAssessments([
      {
        claim_id: "claim-exact",
        claim: exactClaim,
        source_id: "pool-1",
        citation_number: 1,
        status: "supported",
        reason: exactReason,
      },
      {
        claim_id: "claim-over",
        claim: overClaim,
        source_id: "pool-2",
        citation_number: 2,
        status: "supported",
        reason: overReason,
      },
    ])

    expect(normalized?.[0]?.claim).toBe(exactClaim)
    expect(normalized?.[0]?.reason).toBe(exactReason)
    expect(normalized?.[1]?.claim).toBe("x".repeat(500))
    expect(normalized?.[1]?.reason).toBe("r".repeat(200))
  })

  it("keeps legacy records with missing source metadata as Not assessed and reserves No external sources for explicit zero", () => {
    const legacyNoSourcesField = executionStateFromHistory({
      id: "hist_legacy_no_sources",
      question: "Legacy Q",
      answer: "Answer citing [1].\n\n### Sources\n1. [Doc](https://old.example/doc)",
      status: "completed",
      created_at: new Date().toISOString(),
      minutes: 5,
    })
    const legacySummary = summarizeEvidenceState(
      legacyNoSourcesField.summary?.verification,
      legacyNoSourcesField.claimAssessments,
      legacyNoSourcesField.sources.length,
    )
    expect(legacySummary.tone).toBe("not_assessed")
    expect(legacySummary.shortLabel).toBe("Not assessed")

    const explicitZero = summarizeEvidenceState(
      { sources_cited: 0, external_sources_used: false },
      [],
      0,
    )
    expect(explicitZero.tone).toBe("none")
    expect(explicitZero.shortLabel).toBe("No external sources")

    // A retained contradicted assessment is never hidden by stale zero counters.
    const contradictoryOverride = summarizeEvidenceState(
      {
        sources_cited: 1,
        sources_verified: 1,
        sources_contradicted: 0,
        claims_supported: 1,
        claims_contradicted: 0,
      },
      [
        {
          claim_id: "claim-1",
          claim: "Contested claim",
          source_id: "pool-1",
          citation_number: 1,
          status: "contradicted",
          reason: "Source contradicts the claim.",
          corroborated: false,
        },
      ],
      1,
    )
    expect(contradictoryOverride.tone).toBe("contradicted")
    expect(contradictoryOverride.shortLabel).toBe("Contradicted (1)")
    expect(contradictoryOverride.sourcesContradicted).toBe(1)

    // Non-zero contradiction counters must not be hidden by sources_cited: 0.
    const zeroCitedWithContradiction = summarizeEvidenceState(
      { sources_cited: 0, sources_contradicted: 1 },
      [],
      0,
    )
    expect(zeroCitedWithContradiction.tone).toBe("contradicted")
    expect(zeroCitedWithContradiction.shortLabel).toBe("Contradicted (1)")

    // When a supported assessment exists without recorded sources or sources_cited,
    // do not invent a 1/1 denominator or "single source" claim.
    const unknownTotalSupported = summarizeEvidenceState(
      undefined,
      [
        {
          claim_id: "claim-1",
          claim: "Supported claim",
          source_id: "pool-1",
          citation_number: 1,
          status: "supported",
          reason: "Confirmed.",
          corroborated: false,
        },
      ],
      0,
    )
    expect(unknownTotalSupported.tone).toBe("supported")
    expect(unknownTotalSupported.shortLabel).toBe("1 source supported")
    expect(unknownTotalSupported.shortLabel).not.toContain("1/1")
    expect(unknownTotalSupported.detail).toContain("total cited sources not recorded")
    expect(unknownTotalSupported.detail).not.toContain("single source")

    // When sources_verified and claimAssessments are both omitted, do not invent
    // a 0/N supported-source numerator.
    const unknownNumeratorSupported = summarizeEvidenceState(
      { sources_cited: 3, claims_supported: 2 },
      [],
      3,
    )
    expect(unknownNumeratorSupported.tone).toBe("supported")
    expect(unknownNumeratorSupported.shortLabel).toBe("2 claims supported")
    expect(unknownNumeratorSupported.shortLabel).not.toContain("0/3")
    expect(unknownNumeratorSupported.detail).toContain("2 supported claim checks recorded across 3 cited sources")

    const unknownNumeratorContradicted = summarizeEvidenceState(
      { sources_cited: 2, claims_contradicted: 1 },
      [],
      2,
    )
    expect(unknownNumeratorContradicted.tone).toBe("contradicted")
    expect(unknownNumeratorContradicted.shortLabel).toBe("Contradicted (1)")
    expect(unknownNumeratorContradicted.detail).not.toContain("0/2")
    expect(unknownNumeratorContradicted.detail).not.toContain("0 contradicting")

    // Source-only Phase 3 summaries (e.g. { sources_cited: 3, sources_verified: 2 })
    // are recognized as Phase 3 outcomes rather than legacy records.
    const sourceOnlyPhase3 = summarizeEvidenceState(
      { sources_cited: 3, sources_verified: 2 },
      [],
      3,
    )
    expect(sourceOnlyPhase3.tone).toBe("supported")
    expect(sourceOnlyPhase3.shortLabel).toBe("2/3 cited supported")
  })

})
