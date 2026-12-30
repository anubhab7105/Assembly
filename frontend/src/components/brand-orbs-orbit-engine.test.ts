/** @vitest-environment jsdom */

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
import { initBrandOrbsOrbit } from "./brand-orbs-orbit-engine"

const LOGOS = 12
const DESKTOP = { width: 640, height: 580 }
const PHONE = { width: 320, height: 290 }

let frames: ReturnType<typeof installFrames>
let drawing: ReturnType<typeof installCanvas>
let stops: (() => void)[] = []

beforeEach(() => {
  installIntersectionObserver()
  frames = installFrames()
  drawing = installCanvas()
  vi.stubGlobal("Path2D", class {})
  // jsdom can't measure paths. The logos only need some points.
  Object.assign(SVGElement.prototype, {
    getTotalLength: () => 10,
    getPointAtLength: (length: number) => ({ x: length, y: 1 }),
  })
})

afterEach(() => {
  for (const stop of stops) stop()
  stops = []
  drawing.restore()
  restoreBrowser()
  document.body.replaceChildren()
})

function startRing(size: { width: number; height: number }, reduced = false) {
  const motion = installMotionPreference(reduced)
  const box = document.createElement("div")
  const canvas = document.createElement("canvas")
  let shown = size
  box.getBoundingClientRect = () => shown as DOMRect
  box.append(canvas)
  document.body.append(box)

  const others = new Set(drawing.canvases())
  const stop = initBrandOrbsOrbit(canvas)
  stops.push(stop)
  // The engine also uses canvases of 200 px to sample the logo shapes.
  const logos = drawing
    .canvases()
    .filter((one) => !others.has(one) && one !== canvas && one.width !== 200)

  return {
    canvas,
    logos,
    motion,
    stop,
    appear: () => observerOf(canvas).send(true),
    leave: () => observerOf(canvas).send(false),
    pictures: () => drawing.paints(canvas),
    /** How often each logo was painted since the last call. */
    repaints: (() => {
      const before = logos.map(() => 0)
      return () =>
        logos.map((logo, index) => {
          const paints = drawing.paints(logo)
          const fresh = paints - before[index]
          before[index] = paints
          return fresh
        })
    })(),
    /** Where the first logo is in the last picture. */
    position: () => {
      const calls = drawing.calls(canvas)
      const last = calls.findLastIndex(
        (call) => call.name === "drawImage" && call.args[0] === logos[0]
      )
      const placed = calls.slice(0, last).findLast((call) => call.name === "setTransform")
      return placed?.args.slice(4) as [number, number]
    },
    resize: (next: { width: number; height: number }) => {
      shown = next
      window.dispatchEvent(new Event("resize"))
    },
  }
}

const distance = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1])

describe("orbit ring", () => {
  it("shows a complete picture before the first frame", () => {
    const ring = startRing(DESKTOP)
    expect(ring.logos).toHaveLength(LOGOS)
    expect(ring.pictures()).toBe(1)
    expect(ring.repaints()).toEqual(Array(LOGOS).fill(1))
    expect(frames.waiting).toBe(0)
  })

  it("draws only while it can be seen", () => {
    const ring = startRing(DESKTOP)
    ring.appear()
    frames.run()
    frames.run()
    expect(ring.pictures()).toBe(3)

    ring.leave()
    frames.run()
    expect(ring.pictures()).toBe(3)

    ring.appear()
    setTabHidden(true)
    frames.run()
    expect(ring.pictures()).toBe(3)

    setTabHidden(false)
    frames.run()
    expect(ring.pictures()).toBe(4)
  })

  it("goes on from the same place after ten seconds in another tab", () => {
    const ring = startRing(DESKTOP)
    ring.appear()
    for (let count = 0; count < 30; count += 1) frames.run()
    const before = ring.position()

    setTabHidden(true)
    frames.run(10_000)
    setTabHidden(false)
    frames.run()
    expect(ring.position()).toEqual(before)

    frames.run()
    const step = distance(ring.position(), before)
    expect(step).toBeGreaterThan(0)
    expect(step).toBeLessThan(3)
  })

  it("moves by a quarter of a second at most after a long hitch", () => {
    const placeAfter = (hitch: number) => {
      const ring = startRing(DESKTOP)
      ring.appear()
      frames.run()
      frames.run(hitch)
      ring.stop()
      return ring.position()
    }
    expect(placeAfter(5000)).toEqual(placeAfter(250))
    expect(placeAfter(5000)).not.toEqual(placeAfter(249))
  })

  it("draws one picture for a new size while it is paused", () => {
    const ring = startRing(DESKTOP)
    ring.appear()
    frames.run()
    ring.leave()
    const before = ring.pictures()

    ring.resize({ width: 500, height: 580 })
    expect(ring.canvas.width).toBe(500)
    expect(ring.pictures()).toBe(before + 1)
    expect(frames.waiting).toBe(0)
  })

  it("is one still picture with reduced motion, and follows a change of the setting", () => {
    const ring = startRing(DESKTOP, true)
    frames.run()
    expect(ring.pictures()).toBe(1)
    expect(openObservers()).toHaveLength(0)

    ring.motion.set(false)
    ring.appear()
    frames.run()
    frames.run()
    expect(ring.pictures()).toBe(3)

    ring.motion.set(true)
    frames.run()
    expect(ring.pictures()).toBe(3)
    expect(openObservers()).toHaveLength(0)
  })

  it("leaves nothing running after the clean-up", () => {
    const added = vi.spyOn(window, "addEventListener")
    const removed = vi.spyOn(window, "removeEventListener")
    const ring = startRing(DESKTOP)
    ring.appear()
    const observer = observerOf(ring.canvas)
    ring.stop()
    observer.send(true)
    ring.resize(PHONE)
    frames.run()

    expect(ring.pictures()).toBe(1)
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)
    expect(ring.motion.listeners).toBe(0)
    expect(added.mock.calls.map(([type]) => type).sort()).toEqual(["message", "resize"])
    expect(removed.mock.calls).toEqual(expect.arrayContaining(added.mock.calls))
    added.mockRestore()
    removed.mockRestore()
  })

  it("also turns in a browser without matchMedia", () => {
    vi.stubGlobal("matchMedia", undefined)
    const canvas = document.createElement("canvas")
    stops.push(initBrandOrbsOrbit(canvas))
    observerOf(canvas).send(true)
    frames.run()
    expect(drawing.paints(canvas)).toBe(2)
  })
})

describe("logos of the orbit ring", () => {
  it("are all repainted on every frame on a large ring", () => {
    const ring = startRing({ width: 361, height: 580 })
    ring.appear()
    ring.repaints()
    frames.run()
    expect(ring.repaints()).toEqual(Array(LOGOS).fill(1))
    expect(ring.logos.map((logo) => logo.width)).toEqual(Array(LOGOS).fill(512))
  })

  it("take turns on a small ring, which still moves on every frame", () => {
    const ring = startRing({ width: 360, height: 580 })
    expect(ring.repaints()).toEqual(Array(LOGOS).fill(1))
    ring.appear()
    frames.run()

    const total = Array(LOGOS).fill(0)
    for (let count = 0; count < 6; count += 1) {
      const before = ring.position()
      frames.run()
      const fresh = ring.repaints()
      expect(fresh.filter(Boolean)).toHaveLength(4)
      fresh.forEach((paints, index) => (total[index] += paints))
      expect(ring.position()).not.toEqual(before)
    }
    expect(total).toEqual(Array(LOGOS).fill(2))
  })

  it.each([
    [120, 8, [0, 4, 0, 4, 0, 4]],
    [111, 9, [0, 4, 0, 4, 0, 4]],
    [90, 11, [4, 4, 4, 4, 4, 4]],
  ])("wait 10 ms between two turns on a %i Hz screen", (_hertz, frameMs, expected) => {
    const ring = startRing(PHONE)
    ring.appear()
    frames.run()
    ring.repaints()

    const painted: number[] = []
    for (let count = 0; count < 6; count += 1) {
      frames.run(frameMs)
      painted.push(ring.repaints().filter(Boolean).length)
    }
    expect(painted).toEqual(expected)
  })

  it("go by the size on the page, not by the pixels of the screen", () => {
    vi.stubGlobal("devicePixelRatio", 2)
    const ring = startRing(PHONE)
    expect(ring.canvas.width).toBe(640)
    expect(ring.logos[0].width).toBe(256)
  })

  it("keep their picture when a small ring gets a new size", () => {
    const ring = startRing(PHONE)
    ring.repaints()
    ring.resize({ width: 300, height: 290 })
    expect(ring.repaints()).toEqual(Array(LOGOS).fill(0))
  })

  it("use smaller buffers on a small ring, with the same layout", () => {
    const ring = startRing(PHONE)
    ring.appear()
    for (let count = 0; count < 4; count += 1) frames.run()
    for (const logo of ring.logos) {
      expect([logo.width, logo.height]).toEqual([256, 256])
      // The scale is set for every picture, because losing the graphics memory resets it.
      const calls = drawing.calls(logo)
      const starts = calls.flatMap((call, index) => (call.name === "clearRect" ? [index] : []))
      expect(starts).toHaveLength(2)
      for (const start of starts) {
        expect(calls[start - 1]).toEqual({ name: "setTransform", args: [0.5, 0, 0, 0.5, 0, 0] })
        expect(calls[start].args).toEqual([0, 0, 512, 512])
      }
    }
  })

  it("are all repainted when the ring changes between small and large", () => {
    const ring = startRing(DESKTOP)
    ring.repaints()

    ring.resize(PHONE)
    expect(ring.repaints()).toEqual(Array(LOGOS).fill(1))
    expect(ring.logos[0].width).toBe(256)

    ring.resize(DESKTOP)
    expect(ring.repaints()).toEqual(Array(LOGOS).fill(1))
    expect(ring.logos[0].width).toBe(512)
    expect(
      drawing.calls(ring.logos[0]).findLast((call) => call.name === "setTransform")?.args
    ).toEqual([1, 0, 0, 1, 0, 0])
  })
})
