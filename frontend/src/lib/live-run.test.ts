import { afterEach, describe, expect, it, vi } from "vitest"
import { liveRun } from "./live-run"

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

  it("does not recreate a stream after reload when no in-memory run exists", () => {
    expect(liveRun.get("local-test")).toBeNull()
    expect(liveRun.isActive("local-test")).toBe(false)
  })
})
