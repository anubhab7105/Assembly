import { afterEach, describe, expect, it, vi } from "vitest"
import { liveRun, MAX_LIVE_RUN_EVENTS, STOP_GRACE_MS } from "./live-run"

describe("liveRun browser lifecycle", () => {
  afterEach(() => {
    liveRun.clear("local-test")
  })

  it("keeps one stream signal and exposes intermediate events to subscribers", () => {
    const signal = liveRun.begin("local-test", "Question", 5, [])
    const listener = vi.fn()
    liveRun.subscribe("local-test", listener)
    liveRun.append("local-test", { event_type: "run.started", run_id: "server-id" })
    liveRun.append("local-test", { event_type: "team.ready", data: { agents: [] } })
    expect(liveRun.signal("local-test")).toBe(signal)
    expect(liveRun.get("local-test")?.events.map((event) => event.event_type)).toEqual([
      "run.started", "team.ready",
    ])
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("ignores duplicate events and freezes the stream at the terminal event", () => {
    liveRun.begin("local-test", "Question", 5, [])
    const event = { event_type: "team.ready", data: { agents: [] } }
    liveRun.append("local-test", event)
    liveRun.append("local-test", event)
    liveRun.append("local-test", { event_type: "run.finished", status: "completed" })
    liveRun.append("local-test", { event_type: "team.ready", data: { agents: [] } })
    expect(liveRun.get("local-test")?.events).toHaveLength(2)
    expect(liveRun.get("local-test")?.status).toBe("completed")
  })

  it("aborts exactly the owned request and exposes a cancelled terminal state", () => {
    const signal = liveRun.begin("local-test", "Question", 5, [])
    expect(liveRun.cancel("local-test")).toBe(true)
    expect(signal.aborted).toBe(true)
    expect(liveRun.get("local-test")?.status).toBe("cancelled")
    expect(liveRun.cancel("local-test")).toBe(false)
  })

  describe("stop", () => {
    const begin = () => {
      const signal = liveRun.begin("local-test", "Question", 5, [])
      liveRun.append("local-test", { event_type: "run.started", run_id: "run-1" })
      return signal
    }

    it("keeps the stream open for the last events, then ends as cancelled", () => {
      const signal = begin()
      const requestCancel = vi.fn(() => Promise.resolve())
      expect(liveRun.stop("local-test", requestCancel)).toBe(true)
      expect(requestCancel).toHaveBeenCalledWith("run-1")
      expect(signal.aborted).toBe(false)

      liveRun.append("local-test", { event_type: "critique.activity", data: { completed: 1 } })
      liveRun.append("local-test", { event_type: "run.finished", status: "cancelled" })
      expect(signal.aborted).toBe(false)
      expect(liveRun.get("local-test")?.status).toBe("cancelled")
      expect(liveRun.get("local-test")?.events.map((event) => event.event_type)).toContain("critique.activity")
    })

    it("closes the stream when the server takes too long", () => {
      vi.useFakeTimers()
      const signal = begin()
      liveRun.stop("local-test", () => new Promise(() => {}))
      liveRun.append("local-test", { event_type: "execution.cancelled", data: {} })
      vi.advanceTimersByTime(STOP_GRACE_MS - 1)
      expect(signal.aborted).toBe(false)
      vi.advanceTimersByTime(1)
      expect(signal.aborted).toBe(true)
      expect(liveRun.get("local-test")?.status).toBe("cancelled")
      expect(liveRun.get("local-test")?.events.map((event) => event.event_type)).toEqual([
        "run.started", "execution.cancelled",
      ])
      vi.useRealTimers()
    })

    it.each(["the deadline", "a second press"])(
      "closes a stream that hangs after the final event on %s and keeps the outcome",
      (closedBy) => {
        vi.useFakeTimers()
        const signal = begin()
        const requestCancel = () => new Promise<void>(() => {})
        liveRun.stop("local-test", requestCancel)
        // The run completed before the cancel request arrived.
        liveRun.append("local-test", { event_type: "execution.completed", data: { answer: "42" } })
        liveRun.append("local-test", { event_type: "run.finished", status: "completed" })
        const finished = liveRun.get("local-test")

        vi.advanceTimersByTime(STOP_GRACE_MS - 1)
        expect(signal.aborted).toBe(false)
        if (closedBy === "the deadline") vi.advanceTimersByTime(1)
        else liveRun.stop("local-test", requestCancel)
        expect(signal.aborted).toBe(true)
        expect(finished?.status).toBe("completed")
        expect(liveRun.get("local-test")).toEqual(finished)
        vi.useRealTimers()
      },
    )

    it("closes the stream at once when the server cannot be asked", async () => {
      const signal = begin()
      liveRun.stop("local-test", () => Promise.reject(new Error("offline")))
      await vi.waitFor(() => expect(signal.aborted).toBe(true))
    })

    it("closes the stream at once on a second press, or before the run has an ID", () => {
      const pressedTwice = begin()
      liveRun.stop("local-test", () => new Promise(() => {}))
      liveRun.stop("local-test", () => new Promise(() => {}))
      expect(pressedTwice.aborted).toBe(true)

      const notStarted = liveRun.begin("local-test", "Question", 5, [])
      const requestCancel = vi.fn(() => Promise.resolve())
      liveRun.stop("local-test", requestCancel)
      expect(notStarted.aborted).toBe(true)
      expect(requestCancel).not.toHaveBeenCalled()
    })
  })

  it("retains canonical completion data after ordinary progress reaches its cap", () => {
    liveRun.begin("local-test", "Question", 5, [])
    for (let index = 0; index < MAX_LIVE_RUN_EVENTS; index += 1) {
      liveRun.append("local-test", { event_type: "progress.tick", index })
    }

    const completion = {
      event_type: "execution.completed",
      data: {
        answer: "Canonical final answer",
        consensus_score: 0.87,
        sources: [{ url: "https://example.com/citation", title: "Cited source" }],
        agent_count: 3,
        debate_rounds: 2,
      },
    }
    liveRun.append("local-test", completion)

    const snapshot = liveRun.get("local-test")
    expect(snapshot?.events).toHaveLength(MAX_LIVE_RUN_EVENTS + 1)
    expect(snapshot?.events.at(-1)).toEqual(completion)
    expect(snapshot?.events.at(-1)?.data).toMatchObject({
      answer: "Canonical final answer",
      consensus_score: 0.87,
      sources: [{ url: "https://example.com/citation", title: "Cited source" }],
      agent_count: 3,
      debate_rounds: 2,
    })
  })

  it("does not recreate a stream after reload when no in-memory run exists", () => {
    expect(liveRun.get("local-test")).toBeNull()
    expect(liveRun.isActive("local-test")).toBe(false)
  })

  it("records elapsedSeconds when a stream fails or finishes", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"))
    liveRun.begin("local-test", "Question", 5, [])
    vi.advanceTimersByTime(12_000)
    liveRun.failOutcome("local-test", "Run timed out")
    const snap = liveRun.get("local-test")
    expect(snap?.status).toBe("failed")
    expect(snap?.elapsedSeconds).toBe(12)
    vi.useRealTimers()
  })

  it("preserves already recorded elapsedSeconds when failOutcome reclassifies a finished run", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"))
    liveRun.begin("local-test", "Question", 5, [])
    vi.advanceTimersByTime(12_000)
    liveRun.append("local-test", { event_type: "run.finished", status: "completed" })
    vi.advanceTimersByTime(28_000)
    liveRun.failOutcome("local-test", "No answer produced")
    const snap = liveRun.get("local-test")
    expect(snap?.status).toBe("failed")
    expect(snap?.error).toBe("No answer produced")
    expect(snap?.elapsedSeconds).toBe(12)
    vi.useRealTimers()
  })
})
