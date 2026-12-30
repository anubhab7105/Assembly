/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  FakeIntersectionObserver,
  installFrames,
  installIntersectionObserver,
  observerOf,
  openObservers,
  restoreBrowser,
  setTabHidden,
} from "@/test-utils/browser-fakes"
import { startVisibleLoop, watchVisible } from "./visible-loop"

const element = document.createElement("div")
let frames: ReturnType<typeof installFrames>
let stops: (() => void)[] = []

/** Keeps what a test has started, so that nothing runs on into the next one. */
const keep = (stop: () => void) => {
  stops.push(stop)
  return stop
}

beforeEach(() => {
  installIntersectionObserver()
  frames = installFrames()
})

afterEach(() => {
  for (const stop of stops) stop()
  stops = []
  restoreBrowser()
})

describe("watchVisible", () => {
  it("says nothing until the element is on screen", () => {
    const onChange = vi.fn()
    keep(watchVisible(element, onChange))
    observerOf(element).send(false)
    expect(onChange).not.toHaveBeenCalled()

    observerOf(element).send(true)
    observerOf(element).send(true)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it("counts a hidden tab as out of sight", () => {
    const onChange = vi.fn()
    keep(watchVisible(element, onChange))
    setTabHidden(true)
    observerOf(element).send(true)
    expect(onChange).not.toHaveBeenCalled()

    setTabHidden(false)
    setTabHidden(true)
    expect(onChange.mock.calls).toEqual([[true], [false]])
  })

  it("uses the last entry when several arrive together", () => {
    const onChange = vi.fn()
    keep(watchVisible(element, onChange))
    observerOf(element).send(true, false)
    expect(onChange).not.toHaveBeenCalled()

    observerOf(element).send(false, true)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it("stays quiet once it is stopped, even when an entry arrives late", () => {
    const onChange = vi.fn()
    const stop = keep(watchVisible(element, onChange))
    const observer = observerOf(element)
    stop()
    stop()

    observer.send(true)
    setTabHidden(true)
    setTabHidden(false)
    expect(onChange).not.toHaveBeenCalled()
    expect(openObservers()).toHaveLength(0)
  })

  it("lets the tab decide in a browser without IntersectionObserver", () => {
    vi.stubGlobal("IntersectionObserver", undefined)
    const onChange = vi.fn()
    keep(watchVisible(element, onChange))
    setTabHidden(true)
    expect(onChange.mock.calls).toEqual([[true], [false]])
    expect(FakeIntersectionObserver.all).toHaveLength(0)
  })
})

describe("startVisibleLoop", () => {
  it("runs once per frame and passes the time since the last one", () => {
    const onFrame = vi.fn()
    keep(startVisibleLoop(element, onFrame))
    expect(frames.waiting).toBe(0)

    observerOf(element).send(true)
    frames.run(16)
    frames.run(20)
    frames.run(300)
    expect(onFrame.mock.calls.map(([elapsedMs]) => elapsedMs)).toEqual([0, 20, 300])
    expect(onFrame.mock.calls.at(-1)?.[1]).toBe(frames.now)
  })

  it.each([
    ["off screen", (away: boolean) => observerOf(element).send(!away)],
    ["in a hidden tab", (away: boolean) => setTabHidden(away)],
  ])("stops %s and doesn't count the time away", (_where, setAway) => {
    const onFrame = vi.fn()
    keep(startVisibleLoop(element, onFrame))
    observerOf(element).send(true)
    frames.run()
    frames.run()

    setAway(true)
    expect(frames.waiting).toBe(0)
    frames.run(10_000)
    expect(onFrame).toHaveBeenCalledTimes(2)

    setAway(false)
    frames.run()
    frames.run()
    expect(onFrame.mock.calls.map(([elapsedMs]) => elapsedMs)).toEqual([0, 16, 0, 16])
  })

  it("has exactly one frame waiting while it can be seen, in whatever order things happen", () => {
    const steps = ["in", "out", "hide", "show", "frame"] as const
    for (let order = 0; order < steps.length ** 5; order += 1) {
      const stop = keep(startVisibleLoop(element, () => {}))
      const observer = observerOf(element)
      let onScreen = false
      let hidden = false
      const done: string[] = []
      for (
        let rest = order, count = 0;
        count < 5;
        rest = Math.floor(rest / steps.length), count += 1
      ) {
        const step = steps[rest % steps.length]
        done.push(step)
        if (step === "in" || step === "out") observer.send((onScreen = step === "in"))
        else if (step === "frame") frames.run()
        else setTabHidden((hidden = step === "hide"))
        expect(frames.waiting, done.join(", ")).toBe(onScreen && !hidden ? 1 : 0)
      }
      stop()
      expect(frames.waiting).toBe(0)
      setTabHidden(false)
    }
  })

  it("leaves no frame, observer or listener behind when it is stopped", () => {
    const added = vi.spyOn(document, "addEventListener")
    const removed = vi.spyOn(document, "removeEventListener")
    const onFrame = vi.fn()
    const stop = keep(startVisibleLoop(element, onFrame))
    const observer = observerOf(element)
    observer.send(true)
    frames.run()

    stop()
    stop()
    observer.send(false)
    observer.send(true)
    frames.run()
    expect(onFrame).toHaveBeenCalledTimes(1)
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)
    expect(removed.mock.calls[0]).toEqual(added.mock.calls[0])
    added.mockRestore()
    removed.mockRestore()
  })

  it("can be stopped from inside its own frame", () => {
    const onFrame = vi.fn(() => stop())
    const stop = keep(startVisibleLoop(element, onFrame))
    observerOf(element).send(true)
    frames.run()
    frames.run()
    expect(onFrame).toHaveBeenCalledTimes(1)
    expect(frames.waiting).toBe(0)
  })
})
