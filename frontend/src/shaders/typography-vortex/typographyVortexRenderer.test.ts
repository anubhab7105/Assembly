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
import { TYPOGRAPHY_VORTEX_DEFAULTS } from "./TypographyVortexCanvas"
import { createTypographyVortexRenderer } from "./typographyVortexRenderer"

let frames: ReturnType<typeof installFrames>
let drawing: ReturnType<typeof installCanvas>
let reportSize = () => {}
let stop = () => {}

beforeEach(() => {
  installIntersectionObserver()
  installMotionPreference()
  frames = installFrames()
  drawing = installCanvas()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        reportSize = callback
      }
      observe() {}
      disconnect() {}
    }
  )
})

afterEach(() => {
  stop()
  drawing.restore()
  restoreBrowser()
})

function startVortex(width = 412, height = 500) {
  const host = document.createElement("div")
  const canvas = document.createElement("canvas")
  const size = { left: 0, top: 0, width, height }
  host.getBoundingClientRect = () => size as DOMRect
  stop = createTypographyVortexRenderer(host, canvas, () => TYPOGRAPHY_VORTEX_DEFAULTS)
  return {
    host,
    canvas,
    size,
    pictures: () => drawing.paints(canvas),
    /** The page's canvas, the layer and one canvas per ring. */
    canvases: () => drawing.canvases().length,
  }
}

describe("typography vortex", () => {
  it("draws its rings once at the start, and again only for a new size", () => {
    const vortex = startVortex()
    frames.run()
    const built = vortex.canvases()
    expect(built).toBeGreaterThan(5)

    reportSize()
    frames.run()
    expect(vortex.canvases()).toBe(built)

    vortex.size.width = 800
    reportSize()
    frames.run()
    const wider = vortex.canvases()
    expect(wider).toBeGreaterThan(built)

    // The bars of a phone's browser only change the height.
    vortex.size.height = 600
    reportSize()
    frames.run()
    expect(vortex.canvases()).toBeGreaterThan(wider)
    expect([vortex.canvas.width, vortex.canvas.height]).toEqual([800, 600])
  })

  it.each([
    ["once when their font is there", true, 0],
    ["again when their font arrives later", false, 1],
  ])("draws its rings %s", async (_when, isLoaded, more) => {
    const load = vi.fn(() => Promise.resolve([]))
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { check: () => isLoaded, load },
    })
    const vortex = startVortex()
    frames.run()
    const rings = vortex.canvases() - 2
    await Promise.resolve()
    frames.run()
    expect(vortex.canvases()).toBe(2 + rings * (1 + more))
    expect(load).toHaveBeenCalledTimes(more)
  })

  it("stops off screen, in a hidden tab and after the clean-up", () => {
    const observer = observerOf(startVortex().host)
    frames.run()
    expect(frames.waiting).toBe(1)
    setTabHidden(true)
    frames.run()
    expect(frames.waiting).toBe(0)
    setTabHidden(false)
    expect(frames.waiting).toBe(1)

    observer.send(false)
    expect(frames.waiting).toBe(0)
    stop()
    observer.send(true)
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)
  })

  it("has at least one pixel in a box without a size", () => {
    const { canvas } = startVortex(0, 0)
    expect([canvas.width, canvas.height]).toEqual([1, 1])
  })

  it("keeps moving when the reader arrives during a slow frame", () => {
    const vortex = startVortex()
    frames.run()
    // The first report, from before the reader arrived, is delivered together with the second.
    observerOf(vortex.host).send(false, true)
    const before = vortex.pictures()
    frames.run()
    expect(vortex.pictures()).toBe(before + 1)

    observerOf(vortex.host).send(true, false)
    frames.run()
    expect(vortex.pictures()).toBe(before + 1)
  })
})
