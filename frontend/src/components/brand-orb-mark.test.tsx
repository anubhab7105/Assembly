/** @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  installCanvas,
  installFrames,
  installIntersectionObserver,
  installMotionPreference,
  observerOf,
  openObservers,
  restoreBrowser,
  setTabHidden,
} from "@/test-utils/browser-fakes"
import { BrandDottedAMark } from "./brand-orb-mark"

let frames: ReturnType<typeof installFrames>
let drawing: ReturnType<typeof installCanvas>

beforeEach(() => {
  installIntersectionObserver()
  frames = installFrames()
  drawing = installCanvas()
})

afterEach(() => {
  cleanup()
  drawing.restore()
  restoreBrowser()
  document.documentElement.classList.remove("dark")
})

function showMark(reduced = false) {
  const motion = installMotionPreference(reduced)
  const { container, unmount } = render(<BrandDottedAMark />)
  const canvas = container.querySelector("canvas") as HTMLCanvasElement
  return {
    canvas,
    motion,
    unmount,
    paints: () => drawing.paints(canvas),
    /** Black dots belong to the light theme, light ones to the dark theme. */
    isBlack: () => {
      const last = drawing.calls(canvas).findLast((call) => call.name === "fillStyle")
      return String(last?.args[0]).startsWith("rgba(0,0,0,")
    },
  }
}

describe("BrandDottedAMark", () => {
  it("paints the mark at once and animates it only while it can be seen", () => {
    const mark = showMark()
    expect(mark.paints()).toBe(1)
    expect(frames.waiting).toBe(0)

    observerOf(mark.canvas).send(true)
    frames.run()
    frames.run()
    expect(mark.paints()).toBe(3)

    observerOf(mark.canvas).send(false)
    frames.run()
    observerOf(mark.canvas).send(true)
    setTabHidden(true)
    frames.run()
    expect(mark.paints()).toBe(3)
  })

  it("moves its ripple on a little with every frame", () => {
    const mark = showMark()
    observerOf(mark.canvas).send(true)
    frames.run()
    frames.run()
    const before = drawing.strengths(mark.canvas)
    frames.run()
    const steps = drawing.strengths(mark.canvas).map((now, dot) => Math.abs(now - before[dot]))
    expect(Math.max(...steps)).toBeGreaterThan(0)
    expect(Math.max(...steps)).toBeLessThan(0.02)
  })

  it("gets the new theme colour while it is out of view", async () => {
    const mark = showMark()
    expect(mark.isBlack()).toBe(true)
    document.documentElement.classList.add("dark")
    await vi.waitFor(() => expect(mark.isBlack()).toBe(false))
    expect(frames.waiting).toBe(0)
  })

  it("stands still with reduced motion, but still follows the theme", async () => {
    const mark = showMark(true)
    expect(openObservers()).toHaveLength(0)
    document.documentElement.classList.add("dark")
    await vi.waitFor(() => expect(mark.isBlack()).toBe(false))
    expect(mark.paints()).toBe(2)
    expect(frames.waiting).toBe(0)
  })

  it("no longer follows the theme after unmount", async () => {
    const mark = showMark(true)
    mark.unmount()
    document.documentElement.classList.add("dark")
    await new Promise((done) => setTimeout(done))
    expect(mark.paints()).toBe(1)
  })

  it("follows a change of the motion setting", () => {
    const mark = showMark()
    observerOf(mark.canvas).send(true)
    frames.run()
    const before = mark.paints()
    mark.motion.set(true)
    // One still picture instead of the ripple halfway through.
    expect(mark.paints()).toBe(before + 1)
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)

    mark.motion.set(false)
    observerOf(mark.canvas).send(true)
    expect(frames.waiting).toBe(1)
  })

  it("leaves nothing running after unmount", () => {
    const mark = showMark()
    const observer = observerOf(mark.canvas)
    observer.send(true)
    mark.unmount()
    observer.send(true)
    frames.run()
    expect(mark.paints()).toBe(1)
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)
    expect(mark.motion.listeners).toBe(0)
  })
})
