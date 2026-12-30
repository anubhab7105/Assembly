/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  installFrames,
  installIntersectionObserver,
  installMotionPreference,
  observerOf,
  openObservers,
  restoreBrowser,
  setTabHidden,
} from "@/test-utils/browser-fakes"
import { AssemblyControlDraggableList } from "./assembly-control-draggable-list"

let frames: ReturnType<typeof installFrames>

beforeEach(() => {
  installIntersectionObserver()
  frames = installFrames()
})

afterEach(() => {
  cleanup()
  restoreBrowser()
})

function showList(reduced = false) {
  const motion = installMotionPreference(reduced)
  const { unmount } = render(<AssemblyControlDraggableList />)
  const list = screen.getByRole("region", { name: /control items/i })
  // jsdom has no layout. The list holds its four items three times.
  Object.defineProperty(list, "scrollHeight", { value: 900 })
  return { list, motion, unmount }
}

describe("AssemblyControlDraggableList", () => {
  it("scrolls only while it can be seen and goes on from the same place", () => {
    const { list } = showList()
    frames.run()
    expect(list.scrollTop).toBe(0)

    observerOf(list).send(true)
    frames.run()
    frames.run(50)
    const place = list.scrollTop
    expect(place).toBeCloseTo(1.6)

    observerOf(list).send(false)
    frames.run(10_000)
    observerOf(list).send(true)
    setTabHidden(true)
    frames.run(10_000)
    setTabHidden(false)
    frames.run()
    expect(list.scrollTop).toBe(place)

    frames.run(50)
    expect(list.scrollTop).toBeCloseTo(3.2)
  })

  it("starts over after one set and never jumps by more than 64 ms", () => {
    const { list } = showList()
    observerOf(list).send(true)
    frames.run()
    frames.run(5000)
    expect(list.scrollTop).toBeCloseTo(0.032 * 64)

    list.scrollTop = 299.5
    frames.run(50)
    frames.run(50)
    expect(list.scrollTop).toBeCloseTo(1.1)
  })

  it.each([60, 90, 120, 240])("moves at the same speed on a %i Hz screen", (hertz) => {
    const { list } = showList()
    // Browsers round the position to whole pixels.
    let position = 0
    Object.defineProperty(list, "scrollTop", {
      get: () => position,
      set: (value: number) => (position = Math.round(value)),
    })
    observerOf(list).send(true)
    frames.run()
    for (let count = 0; count < hertz * 2; count += 1) frames.run(1000 / hertz)
    expect(position).toBe(64)
  })

  it("doesn't save up steps while there is nothing to scroll", () => {
    const { list } = showList()
    let position = 0
    let end = 0
    Object.defineProperty(list, "scrollTop", {
      get: () => position,
      set: (value: number) => (position = Math.min(value, end)),
    })
    observerOf(list).send(true)
    for (let count = 0; count < 200; count += 1) frames.run(50)
    end = 600
    frames.run(50)
    expect(position).toBeLessThan(5)
  })

  it("doesn't get in the way of a swipe or the wheel", () => {
    const { list } = showList()
    observerOf(list).send(true)
    frames.run()
    for (const place of [40, 90, 120]) {
      list.scrollTop = place
      frames.run(50)
      expect(list.scrollTop).toBe(place)
    }
    frames.run(50)
    expect(list.scrollTop).toBeCloseTo(121.6)
  })

  it("goes on after an iPhone has bounced it past its top", () => {
    const { list } = showList()
    // Safari reports a negative position while it bounces, and doesn't let a script set one.
    let position = 0
    Object.defineProperty(list, "scrollTop", {
      get: () => position,
      set: (value: number) => (position = Math.max(0, Math.round(value))),
    })
    observerOf(list).send(true)
    frames.run()
    for (let count = 0; count < 30; count += 1) {
      position = -20
      frames.run()
    }
    position = 0
    for (let count = 0; count < 65; count += 1) frames.run()
    expect(position).toBeGreaterThan(30)
  })

  it("waits while the user drags it", () => {
    const { list } = showList()
    observerOf(list).send(true)
    frames.run()
    fireEvent.pointerDown(list, { button: 0 })
    frames.run(50)
    expect(list.scrollTop).toBe(0)

    fireEvent.pointerUp(list)
    frames.run(50)
    expect(list.scrollTop).toBeCloseTo(1.6)
  })

  it("stands still with reduced motion and follows a change of the setting", () => {
    const { list, motion } = showList(true)
    expect(openObservers()).toHaveLength(0)

    motion.set(false)
    observerOf(list).send(true)
    frames.run()
    frames.run(50)
    const place = list.scrollTop
    expect(place).toBeGreaterThan(0)

    motion.set(true)
    frames.run(50)
    expect(list.scrollTop).toBe(place)
    expect(openObservers()).toHaveLength(0)
  })

  it("leaves nothing running after unmount", () => {
    const { list, motion, unmount } = showList()
    observerOf(list).send(true)
    unmount()
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)
    expect(motion.listeners).toBe(0)
  })
})
